/**
 * Multi-dialect SQL Ephemeral Delta Pub/Sub Store (`EphemeralDeltaStorePort`).
 *
 * Uses PostgreSQL `UNLOGGED TABLE` (skips WAL for high-throughput ephemeral token
 * deltas while remaining compatible with Hyperdrive / PgBouncer transaction pooling)
 * and standard indexed short-TTL tables on MySQL and SQLite/D1.
 */

import {
  coalesceTransientFrames,
  type AppendEphemeralDeltaBatchInput,
  type EphemeralDeltaStorePort,
  type ReadEphemeralDeltasAfterInput,
  type StoredEphemeralDelta,
} from "@open-managed-agents/session-runtime-contract/ephemeral-delta";
import type { TransientDeltaFrame } from "@open-managed-agents/session-runtime-contract/runtime-kernel";
import type { SqlClient } from "@open-managed-agents/sql-client";

export const EPHEMERAL_DELTA_TABLE = "session_ephemeral_deltas";
export type EphemeralDeltaSqlDialect = "sqlite" | "postgres" | "mysql";

/**
 * Build dialect-compatible DDL for `session_ephemeral_deltas`.
 * PostgreSQL uses `CREATE UNLOGGED TABLE` so token deltas bypass WAL overhead.
 */
export function ephemeralDeltaSchemaSql(
  dialect: EphemeralDeltaSqlDialect = "sqlite",
): readonly string[] {
  const createTable =
    dialect === "postgres"
      ? [
          `CREATE UNLOGGED TABLE IF NOT EXISTS ${EPHEMERAL_DELTA_TABLE} (`,
          `  seq BIGSERIAL PRIMARY KEY,`,
          `  workspace_id TEXT NOT NULL,`,
          `  session_id TEXT NOT NULL,`,
          `  thread_id TEXT,`,
          `  frames_json TEXT NOT NULL,`,
          `  created_at_ms BIGINT NOT NULL`,
          `)`,
        ].join("\n")
      : dialect === "mysql"
        ? [
            `CREATE TABLE IF NOT EXISTS ${EPHEMERAL_DELTA_TABLE} (`,
            `  seq BIGINT AUTO_INCREMENT PRIMARY KEY,`,
            `  workspace_id VARCHAR(191) NOT NULL,`,
            `  session_id VARCHAR(191) NOT NULL,`,
            `  thread_id VARCHAR(191),`,
            `  frames_json LONGTEXT NOT NULL,`,
            `  created_at_ms BIGINT NOT NULL`,
            `)`,
          ].join("\n")
        : [
            `CREATE TABLE IF NOT EXISTS ${EPHEMERAL_DELTA_TABLE} (`,
            `  seq INTEGER PRIMARY KEY AUTOINCREMENT,`,
            `  workspace_id TEXT NOT NULL,`,
            `  session_id TEXT NOT NULL,`,
            `  thread_id TEXT,`,
            `  frames_json TEXT NOT NULL,`,
            `  created_at_ms INTEGER NOT NULL`,
            `)`,
          ].join("\n");

  const idxPrefix = dialect === "mysql" ? "CREATE INDEX" : "CREATE INDEX IF NOT EXISTS";
  return [
    createTable,
    `${idxPrefix} idx_session_ephemeral_deltas_scope_seq ON ${EPHEMERAL_DELTA_TABLE}(workspace_id, session_id, seq)`,
    `${idxPrefix} idx_session_ephemeral_deltas_created ON ${EPHEMERAL_DELTA_TABLE}(created_at_ms)`,
  ];
}

function isMysqlDuplicateIndexError(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const candidate = error as { errno?: unknown; code?: unknown; message?: unknown };
  if (candidate.errno === 1061 || candidate.code === "ER_DUP_KEYNAME") return true;
  return typeof candidate.message === "string" && candidate.message.includes("Duplicate key name");
}

/** Idempotently install `session_ephemeral_deltas` table and indexes on PostgreSQL, MySQL, or SQLite. */
export async function ensureEphemeralDeltaSchema(
  sql: SqlClient,
  dialect: EphemeralDeltaSqlDialect = "sqlite",
): Promise<void> {
  const [createTable, ...indexes] = ephemeralDeltaSchemaSql(dialect);
  await sql.prepare(createTable).run();
  for (const statement of indexes) {
    try {
      await sql.prepare(statement).run();
    } catch (error) {
      if (dialect === "mysql" && isMysqlDuplicateIndexError(error)) continue;
      throw error;
    }
  }
}

interface SqlEphemeralDeltaRow {
  seq: number | string;
  workspace_id: string;
  session_id: string;
  thread_id: string | null;
  frames_json: string;
  created_at_ms: number | string;
}

function parseFrames(raw: string): TransientDeltaFrame[] {
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as TransientDeltaFrame[]) : [];
  } catch {
    return [];
  }
}

/**
 * Multi-dialect SQL Pub/Sub store for ephemeral streaming deltas.
 */
export class SqlEphemeralDeltaStore implements EphemeralDeltaStorePort {
  private schemaReady: Promise<void> | null = null;

  constructor(
    private readonly sql: SqlClient,
    private readonly dialect: EphemeralDeltaSqlDialect = "sqlite",
  ) {}

  private ensureReady(): Promise<void> {
    if (!this.schemaReady) {
      this.schemaReady = (async () => {
        try {
          await this.sql
            .prepare(`SELECT 1 FROM ${EPHEMERAL_DELTA_TABLE} LIMIT 0`)
            .all();
          return;
        } catch {
          await ensureEphemeralDeltaSchema(this.sql, this.dialect);
        }
      })().catch((error) => {
        this.schemaReady = null;
        throw error;
      });
    }
    return this.schemaReady;
  }

  async appendBatch(input: AppendEphemeralDeltaBatchInput): Promise<{ lastSeq: number }> {
    await this.ensureReady();
    const coalesced = coalesceTransientFrames(input.frames);
    if (coalesced.length === 0) {
      return {
        lastSeq: await this.latestSeq({
          workspaceId: input.workspaceId,
          sessionId: input.sessionId,
        }),
      };
    }

    const framesJson = JSON.stringify(coalesced);
    const threadId = input.threadId ?? null;
    if (this.dialect === "mysql") {
      const result = await this.sql
        .prepare(
          `INSERT INTO ${EPHEMERAL_DELTA_TABLE}
            (workspace_id, session_id, thread_id, frames_json, created_at_ms)
           VALUES (?, ?, ?, ?, ?)`,
        )
        .bind(input.workspaceId, input.sessionId, threadId, framesJson, input.createdAtMs)
        .run();
      return { lastSeq: Number(result.meta?.last_row_id ?? 0) };
    }

    const row = await this.sql
      .prepare(
        `INSERT INTO ${EPHEMERAL_DELTA_TABLE}
          (workspace_id, session_id, thread_id, frames_json, created_at_ms)
         VALUES (?, ?, ?, ?, ?)
         RETURNING seq`,
      )
      .bind(input.workspaceId, input.sessionId, threadId, framesJson, input.createdAtMs)
      .first<{ seq: number | string }>();
    return { lastSeq: Number(row?.seq ?? 0) };
  }

  async readAfter(input: ReadEphemeralDeltasAfterInput): Promise<StoredEphemeralDelta[]> {
    await this.ensureReady();
    const limit = Math.max(1, Math.floor(input.limit ?? 100));
    const hasThreadFilter = input.threadId !== undefined;
    const rows = await this.sql
      .prepare(
        `SELECT seq, workspace_id, session_id, thread_id, frames_json, created_at_ms
         FROM ${EPHEMERAL_DELTA_TABLE}
         WHERE workspace_id = ? AND session_id = ? AND seq > ?
           ${hasThreadFilter ? "AND (thread_id IS NULL OR thread_id = ?)" : ""}
         ORDER BY seq ASC
         LIMIT ?`,
      )
      .bind(
        input.workspaceId,
        input.sessionId,
        input.afterSeq,
        ...(hasThreadFilter ? [input.threadId] : []),
        limit,
      )
      .all<SqlEphemeralDeltaRow>();

    return (rows.results ?? []).map((row) => ({
      seq: Number(row.seq),
      workspaceId: row.workspace_id,
      sessionId: row.session_id,
      threadId: row.thread_id,
      frames: parseFrames(row.frames_json),
      createdAtMs: Number(row.created_at_ms),
    }));
  }

  async latestSeq(input: { workspaceId: string; sessionId: string }): Promise<number> {
    await this.ensureReady();
    const row = await this.sql
      .prepare(
        `SELECT MAX(seq) AS max_seq
         FROM ${EPHEMERAL_DELTA_TABLE}
         WHERE workspace_id = ? AND session_id = ?`,
      )
      .bind(input.workspaceId, input.sessionId)
      .first<{ max_seq: number | string | null }>();
    const parsed = Number(row?.max_seq ?? 0);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
  }

  async pruneOlderThan(input: { beforeMs: number }): Promise<number> {
    await this.ensureReady();
    const result = await this.sql
      .prepare(`DELETE FROM ${EPHEMERAL_DELTA_TABLE} WHERE created_at_ms < ?`)
      .bind(input.beforeMs)
      .run();
    return Number(result.meta?.changes ?? 0);
  }
}
