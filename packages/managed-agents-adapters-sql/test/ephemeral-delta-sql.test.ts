import { describe, expect, it } from "vitest";
import { createBetterSqlite3SqlClient } from "@open-managed-agents/sql-client/adapters/better-sqlite3";
import {
  SQL_CLIENT_BRAND,
  type SqlClient,
  type SqlStatement,
} from "@open-managed-agents/sql-client";
import { createStoreBackedEphemeralFanout } from "@open-managed-agents/session-runtime-contract/ephemeral-delta";
import {
  EPHEMERAL_DELTA_TABLE,
  ensureEphemeralDeltaSchema,
  ephemeralDeltaSchemaSql,
  SqlEphemeralDeltaStore,
} from "../src/ephemeral-delta-sql";

function makeDialectSpySqlClient(options: {
  onInsert?: (sqlText: string, params: unknown[]) => { lastRowId?: number; firstRow?: Record<string, unknown> | null };
  failDuplicateMysqlIndex?: boolean;
  failSchemaProbe?: boolean;
}): { sql: SqlClient; executed: Array<{ sqlText: string; params: unknown[] }> } {
  const executed: Array<{ sqlText: string; params: unknown[] }> = [];
  let indexAttempts = 0;

  const bindStmt = (sqlText: string, params: unknown[] = []): SqlStatement => ({
    bind: (...next: unknown[]) => bindStmt(sqlText, next),
    run: async <T = unknown>() => {
      executed.push({ sqlText, params });
      if (
        options.failDuplicateMysqlIndex
        && sqlText.startsWith("CREATE INDEX")
      ) {
        indexAttempts += 1;
        if (indexAttempts === 1) {
          throw Object.assign(new Error("Duplicate key name 'idx'"), {
            code: "ER_DUP_KEYNAME",
            errno: 1061,
          });
        }
      }
      if (sqlText.startsWith(`INSERT INTO ${EPHEMERAL_DELTA_TABLE}`)) {
        const res = options.onInsert?.(sqlText, params) ?? {};
        return {
          results: [] as T[],
          meta: { changes: 1, last_row_id: res.lastRowId },
          success: true,
        };
      }
      return { results: [] as T[], meta: { changes: 1 }, success: true };
    },
    first: async <T = unknown>() => {
      executed.push({ sqlText, params });
      if (sqlText.startsWith(`INSERT INTO ${EPHEMERAL_DELTA_TABLE}`)) {
        const res = options.onInsert?.(sqlText, params) ?? {};
        return (res.firstRow ?? null) as T | null;
      }
      return null;
    },
    all: async <T = unknown>() => {
      executed.push({ sqlText, params });
      if (options.failSchemaProbe && sqlText.includes("LIMIT 0")) {
        throw new Error(`no such table: ${EPHEMERAL_DELTA_TABLE}`);
      }
      return { results: [] as T[], meta: { changes: 0 } };
    },
  });

  const sql: SqlClient = {
    [SQL_CLIENT_BRAND]: true,
    prepare: (sqlText) => bindStmt(sqlText),
    batch: async () => [],
    exec: async () => undefined,
  };
  return { sql, executed };
}

describe("SqlEphemeralDeltaStore & UNLOGGED DDL", () => {
  it("generates dialect-specific DDL including PG UNLOGGED TABLE, MySQL AUTO_INCREMENT, and SQLite AUTOINCREMENT", () => {
    const pgDdl = ephemeralDeltaSchemaSql("postgres").join("\n");
    expect(pgDdl).toContain(`CREATE UNLOGGED TABLE IF NOT EXISTS ${EPHEMERAL_DELTA_TABLE}`);
    expect(pgDdl).toContain("seq BIGSERIAL PRIMARY KEY");
    expect(pgDdl).toContain("CREATE INDEX IF NOT EXISTS");

    const mysqlDdl = ephemeralDeltaSchemaSql("mysql").join("\n");
    expect(mysqlDdl).not.toContain("UNLOGGED");
    expect(mysqlDdl).toContain(`CREATE TABLE IF NOT EXISTS ${EPHEMERAL_DELTA_TABLE}`);
    expect(mysqlDdl).toContain("seq BIGINT AUTO_INCREMENT PRIMARY KEY");
    expect(mysqlDdl).toContain("workspace_id VARCHAR(191) NOT NULL");
    expect(mysqlDdl).toContain("CREATE INDEX idx_session_ephemeral_deltas_scope_seq");

    const sqliteDdl = ephemeralDeltaSchemaSql("sqlite").join("\n");
    expect(sqliteDdl).not.toContain("UNLOGGED");
    expect(sqliteDdl).toContain("seq INTEGER PRIMARY KEY AUTOINCREMENT");
  });

  it("supports coalesced appendBatch, ordered tailing, thread filtering, and pruning on SQLite", async () => {
    const sql = await createBetterSqlite3SqlClient(":memory:");
    try {
      const store = new SqlEphemeralDeltaStore(sql, "sqlite");
      expect(await store.latestSeq({ workspaceId: "ws_1", sessionId: "sess_1" })).toBe(0);

      // Coalesce consecutive chunks inside one fanout batch before storing.
      const fanout = createStoreBackedEphemeralFanout(store, {
        nowMs: () => 1_000,
      });
      await fanout.publish({
        workspaceId: "ws_1",
        sessionId: "sess_1",
        frames: [
          { type: "message_start", messageId: "msg_1", threadId: "sthr_primary" },
          { type: "message_delta", messageId: "msg_1", threadId: "sthr_primary", delta: "Hel" },
          { type: "message_delta", messageId: "msg_1", threadId: "sthr_primary", delta: "lo" },
          { type: "message_end", messageId: "msg_1", threadId: "sthr_primary", status: "completed" },
        ],
      });

      const subRes = await store.appendBatch({
        workspaceId: "ws_1",
        sessionId: "sess_1",
        threadId: "sthr_sub",
        frames: [
          { type: "thinking_start", thinkingId: "thk_1", threadId: "sthr_sub" },
          { type: "thinking_delta", thinkingId: "thk_1", threadId: "sthr_sub", delta: "A" },
          { type: "thinking_delta", thinkingId: "thk_1", threadId: "sthr_sub", delta: "B" },
        ],
        createdAtMs: 2_500,
      });
      expect(subRes.lastSeq).toBe(2);
      expect(await store.latestSeq({ workspaceId: "ws_1", sessionId: "sess_1" })).toBe(2);

      const allRows = await store.readAfter({
        workspaceId: "ws_1",
        sessionId: "sess_1",
        afterSeq: 0,
      });
      expect(allRows).toHaveLength(2);
      expect(allRows[0]!.frames).toEqual([
        { type: "message_start", messageId: "msg_1", threadId: "sthr_primary" },
        { type: "message_delta", messageId: "msg_1", threadId: "sthr_primary", delta: "Hello" },
        { type: "message_end", messageId: "msg_1", threadId: "sthr_primary", status: "completed" },
      ]);

      const primaryOnly = await store.readAfter({
        workspaceId: "ws_1",
        sessionId: "sess_1",
        afterSeq: 0,
        threadId: "sthr_primary",
      });
      expect(primaryOnly.map((r) => r.seq)).toEqual([1]);

      const pruned = await store.pruneOlderThan({ beforeMs: 2_000 });
      expect(pruned).toBe(1);
      const remaining = await store.readAfter({
        workspaceId: "ws_1",
        sessionId: "sess_1",
        afterSeq: 0,
      });
      expect(remaining.map((r) => r.seq)).toEqual([2]);
    } finally {
      const closeable = sql as { close?: () => Promise<void> };
      await closeable.close?.();
    }
  });

  it("handles MySQL duplicate indexes & last_row_id inserts, and PostgreSQL RETURNING seq", async () => {
    const mysqlSpy = makeDialectSpySqlClient({
      failDuplicateMysqlIndex: true,
      onInsert: () => ({ lastRowId: 42 }),
    });
    await expect(ensureEphemeralDeltaSchema(mysqlSpy.sql, "mysql")).resolves.toBeUndefined();
    const mysqlStore = new SqlEphemeralDeltaStore(mysqlSpy.sql, "mysql");
    const mysqlRes = await mysqlStore.appendBatch({
      workspaceId: "ws_m",
      sessionId: "sess_m",
      frames: [{ type: "message_delta", messageId: "m1", threadId: "sthr_primary", delta: "hi" }],
      createdAtMs: 123,
    });
    expect(mysqlRes.lastSeq).toBe(42);
    expect(
      mysqlSpy.executed.some((entry) => entry.sqlText.includes("RETURNING seq")),
    ).toBe(false);

    const pgSpy = makeDialectSpySqlClient({
      failSchemaProbe: true,
      onInsert: () => ({ firstRow: { seq: "77" } }),
    });
    const pgStore = new SqlEphemeralDeltaStore(pgSpy.sql, "postgres");
    const pgRes = await pgStore.appendBatch({
      workspaceId: "ws_p",
      sessionId: "sess_p",
      frames: [{ type: "message_delta", messageId: "p1", threadId: "sthr_primary", delta: "yo" }],
      createdAtMs: 456,
    });
    expect(pgRes.lastSeq).toBe(77);
    expect(
      pgSpy.executed.some((entry) => entry.sqlText.includes(`CREATE UNLOGGED TABLE IF NOT EXISTS ${EPHEMERAL_DELTA_TABLE}`)),
    ).toBe(true);
    expect(
      pgSpy.executed.some((entry) => entry.sqlText.includes("RETURNING seq")),
    ).toBe(true);
  });

  it("skips CREATE TABLE / CREATE UNLOGGED TABLE / CREATE INDEX DDL when read-only probe succeeds", async () => {
    const migratedSpy = makeDialectSpySqlClient({
      onInsert: () => ({ firstRow: { seq: "5" } }),
    });
    const store = new SqlEphemeralDeltaStore(migratedSpy.sql, "postgres");
    const res = await store.appendBatch({
      workspaceId: "ws_migrated",
      sessionId: "sess_migrated",
      frames: [{ type: "message_delta", messageId: "m1", threadId: "sthr_primary", delta: "ok" }],
      createdAtMs: 789,
    });
    expect(res.lastSeq).toBe(5);
    expect(
      migratedSpy.executed.some((entry) => entry.sqlText.includes(`SELECT 1 FROM ${EPHEMERAL_DELTA_TABLE} LIMIT 0`)),
    ).toBe(true);
    expect(
      migratedSpy.executed.some(
        (entry) =>
          entry.sqlText.startsWith("CREATE TABLE")
          || entry.sqlText.startsWith("CREATE UNLOGGED TABLE")
          || entry.sqlText.startsWith("CREATE INDEX"),
      ),
    ).toBe(false);
  });
});
