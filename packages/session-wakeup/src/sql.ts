/**
 * Multi-dialect SQL persistence adapter for `SessionWakeupStore`
 * (`@open-managed-agents/session-wakeup`).
 *
 * Uses a minimal structural `SessionWakeupSqlClient` contract satisfied by any
 * `@open-managed-agents/sql-client` (`PostgresSqlClient`, `Mysql2SqlClient`,
 * `CfD1SqlClient`, `BetterSqlite3SqlClient`) without coupling `session-wakeup`
 * to concrete drivers or adapters.
 */

import type {
  CancelSessionWakeup,
  SessionWakeup,
  SessionWakeupScope,
} from "./index";
import type { SessionWakeupStore, StoredSessionWakeup } from "./store-scheduler";

export interface SessionWakeupSqlStatement {
  bind(...params: unknown[]): SessionWakeupSqlStatement;
  run<T = unknown>(): Promise<{ meta?: { changes?: number } }>;
  first<T = unknown>(): Promise<T | null>;
  all<T = unknown>(): Promise<{ results?: T[] }>;
}

export interface SessionWakeupSqlClient {
  prepare(sql: string): SessionWakeupSqlStatement;
  rowLockTransactions?: {
    run<T>(
      body: (tx: { prepare(sql: string): SessionWakeupSqlStatement }) => Promise<T>,
      options?: { lockKey?: string },
    ): Promise<T>;
  };
}

function wakeupScopeLockKey(workspaceId: string, sessionId: string): string {
  const input = `${workspaceId}\0${sessionId}`;
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < input.length; i += 1) {
    const ch = input.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ ch, 0x85ebca6b) >>> 0;
  }
  return `oma_wkup_${h1.toString(16).padStart(8, "0")}_${h2.toString(16).padStart(8, "0")}`;
}

export type SessionWakeupSqlDialect = "sqlite" | "postgres" | "mysql";
export const SESSION_WAKEUP_TABLE = "session_scheduled_wakeups";

/** Build dialect-compatible DDL for `session_scheduled_wakeups` across SQLite, Postgres, and MySQL. */
export function sessionWakeupSchemaSql(
  dialect: SessionWakeupSqlDialect = "sqlite",
): readonly string[] {
  const keyType = dialect === "mysql" ? "VARCHAR(255)" : "TEXT";
  const shortType = dialect === "mysql" ? "VARCHAR(64)" : "TEXT";
  const createTable = [
    `CREATE TABLE IF NOT EXISTS ${SESSION_WAKEUP_TABLE} (`,
    `  id ${keyType} PRIMARY KEY,`,
    `  workspace_id ${keyType} NOT NULL,`,
    `  session_id ${keyType} NOT NULL,`,
    `  kind VARCHAR(32) NOT NULL,`,
    `  prompt TEXT NOT NULL,`,
    `  scheduled_at ${shortType} NOT NULL,`,
    `  causal_event_id ${keyType} NOT NULL,`,
    `  fire_at ${shortType},`,
    `  cron_expr ${keyType},`,
    `  next_fire_at_ms BIGINT NOT NULL,`,
    `  created_at_ms BIGINT NOT NULL,`,
    `  claim_expires_at_ms BIGINT`,
    `)`,
  ].join("\n");
  const idxPrefix = dialect === "mysql" ? "CREATE INDEX" : "CREATE INDEX IF NOT EXISTS";
  return [
    createTable,
    `${idxPrefix} idx_session_scheduled_wakeups_scope ON ${SESSION_WAKEUP_TABLE}(workspace_id, session_id)`,
    `${idxPrefix} idx_session_scheduled_wakeups_due ON ${SESSION_WAKEUP_TABLE}(next_fire_at_ms, claim_expires_at_ms)`,
  ];
}

function isMysqlDuplicateIndexError(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const candidate = error as { errno?: unknown; code?: unknown; message?: unknown };
  if (candidate.errno === 1061 || candidate.code === "ER_DUP_KEYNAME") return true;
  return typeof candidate.message === "string" && candidate.message.includes("Duplicate key name");
}

/** Idempotently apply `session_scheduled_wakeups` schema and indexes on SQLite, PostgreSQL, or MySQL. */
export async function ensureSessionWakeupSchema(
  sql: SessionWakeupSqlClient,
  dialect: SessionWakeupSqlDialect = "sqlite",
): Promise<void> {
  const [createTable, ...indexes] = sessionWakeupSchemaSql(dialect);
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

interface SqlWakeupRow {
  id: string;
  workspace_id: string;
  session_id: string;
  kind: string;
  prompt: string;
  scheduled_at: string;
  causal_event_id: string;
  fire_at: string | null;
  cron_expr: string | null;
  next_fire_at_ms: number | string;
  created_at_ms: number | string;
  claim_expires_at_ms: number | string | null;
}

function decodeSqlWakeupRow(row: SqlWakeupRow): StoredSessionWakeup {
  const base = {
    id: row.id,
    workspaceId: row.workspace_id,
    sessionId: row.session_id,
    prompt: row.prompt,
    scheduledAt: row.scheduled_at,
    causalEventId: row.causal_event_id,
  };
  const wakeup: SessionWakeup =
    row.kind === "cron"
      ? { ...base, kind: "cron", cron: row.cron_expr ?? "" }
      : { ...base, kind: "one_shot", fireAt: row.fire_at ?? "" };
  return {
    wakeup,
    nextFireAtMs: Number(row.next_fire_at_ms),
    createdAtMs: Number(row.created_at_ms),
    claimExpiresAtMs: row.claim_expires_at_ms === null ? null : Number(row.claim_expires_at_ms),
  };
}

/** Durable SQL-backed wakeup store for serverless/PostgreSQL/MySQL/SQLite deployments. */
export class SqlSessionWakeupStore implements SessionWakeupStore {
  private schemaReady: Promise<void> | null = null;

  constructor(
    private readonly sql: SessionWakeupSqlClient,
    private readonly dialect: SessionWakeupSqlDialect = "sqlite",
  ) {}

  private ensureReady(): Promise<void> {
    if (!this.schemaReady) {
      this.schemaReady = (async () => {
        try {
          await this.sql
            .prepare(`SELECT claim_expires_at_ms FROM ${SESSION_WAKEUP_TABLE} LIMIT 0`)
            .all();
          return;
        } catch {
          await ensureSessionWakeupSchema(this.sql, this.dialect);
        }
      })().catch((error) => {
        this.schemaReady = null;
        throw error;
      });
    }
    return this.schemaReady;
  }

  private async insertIfUnderCapacityOn(
    db: { prepare(sql: string): SessionWakeupSqlStatement },
    input: {
      wakeup: SessionWakeup;
      nextFireAtMs: number;
      createdAtMs: number;
      maxPending: number;
    },
  ): Promise<{ inserted: true } | { inserted: false; pending: number }> {
    const result = await db
      .prepare(
        `INSERT INTO ${SESSION_WAKEUP_TABLE}
          (id, workspace_id, session_id, kind, prompt, scheduled_at, causal_event_id, fire_at, cron_expr, next_fire_at_ms, created_at_ms, claim_expires_at_ms)
         SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL
         FROM (SELECT 1 AS _dual) AS _dual_row
         WHERE (
           SELECT COUNT(*) FROM (
             SELECT id FROM ${SESSION_WAKEUP_TABLE} WHERE workspace_id = ? AND session_id = ?
           ) AS existing_wakeups
         ) < ?`,
      )
      .bind(
        input.wakeup.id,
        input.wakeup.workspaceId,
        input.wakeup.sessionId,
        input.wakeup.kind,
        input.wakeup.prompt,
        input.wakeup.scheduledAt,
        input.wakeup.causalEventId,
        input.wakeup.kind === "one_shot" ? input.wakeup.fireAt : null,
        input.wakeup.kind === "cron" ? input.wakeup.cron : null,
        input.nextFireAtMs,
        input.createdAtMs,
        input.wakeup.workspaceId,
        input.wakeup.sessionId,
        input.maxPending,
      )
      .run();
    if ((result.meta?.changes ?? 0) > 0) {
      return { inserted: true };
    }
    const countRow = await db
      .prepare(
        `SELECT COUNT(*) AS count FROM ${SESSION_WAKEUP_TABLE} WHERE workspace_id = ? AND session_id = ?`,
      )
      .bind(input.wakeup.workspaceId, input.wakeup.sessionId)
      .first<{ count: number | string }>();
    return { inserted: false, pending: Number(countRow?.count ?? 0) };
  }

  async insertIfUnderCapacity(input: {
    wakeup: SessionWakeup;
    nextFireAtMs: number;
    createdAtMs: number;
    maxPending: number;
  }): Promise<{ inserted: true } | { inserted: false; pending: number }> {
    await this.ensureReady();
    if ((this.dialect === "postgres" || this.dialect === "mysql") && this.sql.rowLockTransactions) {
      const lockKey = wakeupScopeLockKey(input.wakeup.workspaceId, input.wakeup.sessionId);
      return this.sql.rowLockTransactions.run(
        (tx) => this.insertIfUnderCapacityOn(tx, input),
        { lockKey },
      );
    }
    return this.insertIfUnderCapacityOn(this.sql, input);
  }

  async cancel(input: CancelSessionWakeup): Promise<boolean> {
    await this.ensureReady();
    const result = await this.sql
      .prepare(
        `DELETE FROM ${SESSION_WAKEUP_TABLE} WHERE id = ? AND workspace_id = ? AND session_id = ?`,
      )
      .bind(input.wakeupId, input.workspaceId, input.sessionId)
      .run();
    return (result.meta?.changes ?? 0) > 0;
  }

  async list(input: SessionWakeupScope): Promise<SessionWakeup[]> {
    await this.ensureReady();
    const result = await this.sql
      .prepare(
        `SELECT id, workspace_id, session_id, kind, prompt, scheduled_at, causal_event_id, fire_at, cron_expr, next_fire_at_ms, created_at_ms, claim_expires_at_ms
         FROM ${SESSION_WAKEUP_TABLE}
         WHERE workspace_id = ? AND session_id = ?
         ORDER BY next_fire_at_ms ASC, created_at_ms ASC`,
      )
      .bind(input.workspaceId, input.sessionId)
      .all<SqlWakeupRow>();
    return (result.results ?? []).map((row) => decodeSqlWakeupRow(row).wakeup);
  }

  async listDue(input: { nowMs: number; limit: number }): Promise<StoredSessionWakeup[]> {
    await this.ensureReady();
    const limit = Math.max(1, Math.floor(input.limit));
    const result = await this.sql
      .prepare(
        `SELECT id, workspace_id, session_id, kind, prompt, scheduled_at, causal_event_id, fire_at, cron_expr, next_fire_at_ms, created_at_ms, claim_expires_at_ms
         FROM ${SESSION_WAKEUP_TABLE}
         WHERE next_fire_at_ms <= ?
           AND (claim_expires_at_ms IS NULL OR claim_expires_at_ms <= ?)
         ORDER BY next_fire_at_ms ASC, created_at_ms ASC
         LIMIT ?`,
      )
      .bind(input.nowMs, input.nowMs, limit)
      .all<SqlWakeupRow>();
    return (result.results ?? []).map(decodeSqlWakeupRow);
  }

  async countDue(nowMs: number): Promise<number> {
    await this.ensureReady();
    const row = await this.sql
      .prepare(
        `SELECT COUNT(*) AS count
         FROM ${SESSION_WAKEUP_TABLE}
         WHERE next_fire_at_ms <= ?
           AND (claim_expires_at_ms IS NULL OR claim_expires_at_ms <= ?)`,
      )
      .bind(nowMs, nowMs)
      .first<{ count: number | string }>();
    return Number(row?.count ?? 0);
  }

  async tryClaim(input: {
    id: string;
    expectedNextFireAtMs: number;
    nowMs: number;
    claimExpiresAtMs: number;
  }): Promise<boolean> {
    await this.ensureReady();
    const result = await this.sql
      .prepare(
        `UPDATE ${SESSION_WAKEUP_TABLE}
         SET claim_expires_at_ms = ?
         WHERE id = ?
           AND next_fire_at_ms = ?
           AND (claim_expires_at_ms IS NULL OR claim_expires_at_ms <= ?)`,
      )
      .bind(input.claimExpiresAtMs, input.id, input.expectedNextFireAtMs, input.nowMs)
      .run();
    return (result.meta?.changes ?? 0) > 0;
  }

  async deleteIfMatch(input: { id: string; expectedNextFireAtMs: number }): Promise<boolean> {
    await this.ensureReady();
    const result = await this.sql
      .prepare(
        `DELETE FROM ${SESSION_WAKEUP_TABLE} WHERE id = ? AND next_fire_at_ms = ?`,
      )
      .bind(input.id, input.expectedNextFireAtMs)
      .run();
    return (result.meta?.changes ?? 0) > 0;
  }

  async advanceCronIfMatch(input: {
    id: string;
    expectedNextFireAtMs: number;
    nextFireAtMs: number;
  }): Promise<boolean> {
    await this.ensureReady();
    const result = await this.sql
      .prepare(
        `UPDATE ${SESSION_WAKEUP_TABLE}
         SET next_fire_at_ms = ?, claim_expires_at_ms = NULL
         WHERE id = ? AND kind = 'cron' AND next_fire_at_ms = ?`,
      )
      .bind(input.nextFireAtMs, input.id, input.expectedNextFireAtMs)
      .run();
    return (result.meta?.changes ?? 0) > 0;
  }
}
