import { decideExpiredExecution, decideRecoveryFromCanonicalStream, type CoordinationAction, type ExecutionLeaseRecord } from "../../session-runtime/src/coordination-policy";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  AdmitSessionExecution,
  SessionExecutionCoordinatorPort,
  SessionExecutionFence,
} from "@open-managed-agents/session-runtime-contract/coordination";
import {
  createBetterSqlite3SqlClient,
  Deadlock,
  Mysql2SqlClient,
  type SqlClient,
} from "@open-managed-agents/sql-client";
import { PostgresSqlClient } from "@open-managed-agents/sql-client/adapters/postgres";
import { CfD1SqlClient } from "@open-managed-agents/sql-client/adapters/cf-d1";
import {
  ensureSessionExecutionCoordinatorSchema,
  SqlSessionExecutionCoordinator,
} from "../src/coordination";
import {
  sessionExecutionEventBatches,
  sessionExecutionId,
  takeQueuedSteeringInputs,
} from "@open-managed-agents/session-runtime-contract/coordination";
import { sessionExecutionStoreConformance } from
  "../../session-runtime-contract/test/execution-store-conformance";

const at = (seconds: number) =>
  new Date(Date.UTC(2026, 8, 4, 0, 0, seconds)).toISOString();

it("uses real SQLite CAS when the optional server capability explicitly reports unsupported", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pr545-cas-fallback-"));
  const client = await createBetterSqlite3SqlClient(join(directory, "fallback.db"));
  try {
    await ensureSessionExecutionCoordinatorSchema(client);
    let checks = 0;
    const fallback: SqlClient = {
      prepare: client.prepare.bind(client), batch: client.batch.bind(client), exec: client.exec.bind(client),
      rowLockTransactions: {
        capability: async () => { checks++; return { supported: false, engine: "unknown", version: "unknown", reason: "explicit CAS fallback" }; },
        run: async () => { throw new Error("unsupported transaction attempted"); },
      },
    };
    const coordinator = new SqlSessionExecutionCoordinator(fallback);
    await coordinator.admit(admitted("fallback", "session", at(1)));
    const result = await coordinator.claim({ ownerId: "owner", attemptId: "attempt", claimedAt: at(2), leaseTtlMs: 1000 });
    expect(result.type).toBe("claimed"); expect(checks).toBe(1);
    expect(client.rowLockTransactions).toBeUndefined();
  } finally {
    client.close?.();
    await rm(directory, { recursive: true, force: true });
  }
});

function executionRow(overrides: Record<string, unknown> = {}) {
  return {
    workspace_id: "workspace_01",
    session_id: "session_01",
    lane_id: "sthr_primary",
    id: "execution_row",
    admitted_at_ms: String(Date.parse(at(1))),
    events_json: JSON.stringify(admitted("event", "session_01", at(1)).execution.events),
    events_fingerprint: "fingerprint",
    state: "queued",
    attempt_id: null,
    owner_id: null,
    generation: "0",
    attempt_count: "0",
    max_attempts: "10",
    deadline_at_ms: String(Date.parse(at(30))),
    claimed_at_ms: null,
    lease_expires_at_ms: null,
    interrupt_requested_at_ms: null,
    settled_at_ms: null,
    held_after_exhausted_ms: null,
    failure: null,
    revision: "1",
    ...overrides,
  };
}

function fakeSql(options: {
  row?: Record<string, unknown> | null;
  allResults?: Array<{ name?: string }>;
  omitAllResults?: boolean;
  batchResults?: Array<{ meta: { changes: number } }>;
} = {}): SqlClient {
  const statement = {
    bind: () => statement,
    run: async () => ({ meta: { changes: 1 } }),
    first: async () => options.row ?? null,
    all: async () => options.omitAllResults
      ? {}
      : { results: options.allResults ?? [] },
  };
  return {
    prepare: () => statement,
    batch: async () => options.batchResults ?? [
      { meta: { changes: 0 } },
      { meta: { changes: 0 } },
    ],
    exec: async () => {},
  } as SqlClient;
}

function admitted(
  id: string,
  sessionId: string,
  admittedAt: string,
  text = id,
): AdmitSessionExecution {
  return {
    execution: {
      id,
      workspaceId: "workspace_01",
      sessionId,
      admittedAt,
      events: [{
        id,
        type: "user.message",
        content: [{ type: "text", text }],
        processedAt: admittedAt,
      }],
    },
  };
}

describe("SqlSessionExecutionCoordinator", () => {
  const roots: string[] = [];
  afterEach(async () => {
    await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
  });
  let sql: SqlClient;
  let coordinator: SessionExecutionCoordinatorPort;

  beforeEach(async () => {
    sql = await createBetterSqlite3SqlClient(":memory:");
    await ensureSessionExecutionCoordinatorSchema(sql);
    await sql.exec(`CREATE TABLE IF NOT EXISTS managed_session_events (
      workspace_id TEXT, session_id TEXT, id TEXT, document TEXT, processed_at BIGINT,
      PRIMARY KEY (workspace_id, session_id, id))`);
    coordinator = new SqlSessionExecutionCoordinator(sql);
  });

  it("continuationsOnly lets a tool answer pass a queued user.message and never claims the message", async () => {
    await coordinator.admit(admitted("queued_msg", "session_01", at(1)));
    await coordinator.admit({ execution: {
      id: "tool_answer", workspaceId: "workspace_01", sessionId: "session_01", admittedAt: at(2),
      events: [{ id: "tool_answer", type: "user.custom_tool_result", customToolUseId: "call_1",
        content: [{ type: "text", text: "ok" }], processedAt: at(2) } as never],
    } });
    const parked = { ownerId: "do", claimedAt: at(3), leaseTtlMs: 10_000, continuationsOnly: true };
    const first = await coordinator.claim({ ...parked, attemptId: "a1" });
    expect(first.type === "claimed" && first.execution.id).toBe("tool_answer");
    if (first.type !== "claimed") throw new Error("expected claim");
    await coordinator.settle({ fence: first.fence, settledAt: at(4), outcome: "completed" });
    expect((await coordinator.claim({ ...parked, attemptId: "a2", claimedAt: at(5) })).type).toBe("empty");
    const normal = await coordinator.claim({ ownerId: "do", attemptId: "a3", claimedAt: at(6), leaseTtlMs: 10_000 });
    expect(normal.type === "claimed" && normal.execution.id).toBe("queued_msg");
  });

  it("continuationsOnly claims a worker user.tool_result", async () => {
    await coordinator.admit(admitted("queued_msg", "session_01", at(1)));
    await coordinator.admit({ execution: {
      id: "worker_tool_result", workspaceId: "workspace_01", sessionId: "session_01", admittedAt: at(2),
      events: [{ id: "worker_tool_result", type: "user.tool_result", toolUseId: "call_1",
        content: [{ type: "text", text: "ok" }], processedAt: at(2) } as never],
    } });
    const parked = { ownerId: "do", claimedAt: at(3), leaseTtlMs: 10_000, continuationsOnly: true };
    const result = await coordinator.claim({ ...parked, attemptId: "worker_attempt" });
    expect(result.type === "claimed" && result.execution.id).toBe("worker_tool_result");
  });

  it("retries failed-session projection on later sweeps even after the execution is failed", async () => {
    let failures = 0;
    let succeed = false;
    const recovering = new SqlSessionExecutionCoordinator(sql, {
      onFailedExecution: async () => { failures++; if (!succeed) throw new Error("projection offline"); },
    });
    await sql.exec("CREATE TABLE IF NOT EXISTS managed_sessions (workspace_id TEXT, id TEXT, status TEXT)");
    await sql.prepare("INSERT INTO managed_sessions (workspace_id, id, status) VALUES (?, ?, 'running')").bind("workspace_01", "session_01").run();
    await recovering.admit({ ...admitted("dead", "session_01", at(1)), policy: { maxAttempts: 1, timeoutMs: 60_000 } });
    await recovering.claim({ ownerId: "gone", attemptId: "a", claimedAt: at(2), leaseTtlMs: 1_000 });
    await expect(recovering.sweepExpired(Date.parse(at(5)))).rejects.toThrow("projection offline");
    expect((await recovering.find({ workspaceId: "workspace_01", executionId: "dead" }))?.state).toBe("failed");
    succeed = true;
    await recovering.sweepExpired(Date.parse(at(6)));
    expect(failures).toBe(2);
  });

  it("claims a default-mode Session without preparing the optional checkpoint-only lock table", async () => {
    await sql.exec("DROP TABLE managed_session_claim_locks");
    await coordinator.admit(admitted("no-lock", "session_01", at(1)));
    const result = await coordinator.claim({ ownerId: "ordinary_node", attemptId: "ordinary_attempt",
      claimedAt: at(2), leaseTtlMs: 10_000 });
    expect(result.type).toBe("claimed");
  });

  it("leaves a queued execution in place when the serial claim transaction deadlocks", async () => {
    let attempts = 0;
    const retryingSql: SqlClient = {
      prepare: (statement) => sql.prepare(statement),
      exec: (statement) => sql.exec(statement),
      batch: async () => {
        attempts++;
        throw new Deadlock({ op: "session_execution.claim", sessionId: "session_01" });
      },
    };
    const retrying = new SqlSessionExecutionCoordinator(retryingSql, { serializeSessionClaims: true });
    await retrying.admit(admitted("deadlock", "session_01", at(1)));
    await expect(retrying.claim({
      ownerId: "recovered",
      attemptId: "recovered_attempt",
      claimedAt: at(2),
      leaseTtlMs: 10_000,
    })).rejects.toBeInstanceOf(Deadlock);
    expect(attempts).toBe(1);
    await expect(retrying.find({
      workspaceId: "workspace_01",
      executionId: "deadlock",
    })).resolves.toMatchObject({ state: "queued" });
  });

  it("adds claim-lock version columns onto an older mutex table", async () => {
    await sql.exec("DROP TABLE managed_session_claim_locks");
    await sql.exec(`CREATE TABLE managed_session_claim_locks (
      workspace_id VARCHAR(191) NOT NULL,
      session_id VARCHAR(191) NOT NULL,
      claim_token VARCHAR(191) NOT NULL,
      PRIMARY KEY (workspace_id, session_id)
    )`);
    const { upgradeSessionClaimLockColumns } = await import("../src/coordination");
    await upgradeSessionClaimLockColumns(sql);
    const columns = await sql.prepare(
      "PRAGMA table_info(managed_session_claim_locks)",
    ).all<{ name: string }>();
    expect(columns.results?.map((column) => column.name)).toEqual(
      expect.arrayContaining(["version", "holder_execution_id", "claim_token"]),
    );
  });

  it("serializes opted-in cross-lane claims across owners without changing default lane concurrency", async () => {
    const root = await mkdtemp(join(tmpdir(), "openma-serial-claims-"));
    roots.push(root);
    const dbPath = join(root, "shared.db");
    const firstSql = await createBetterSqlite3SqlClient(dbPath);
    const secondSql = await createBetterSqlite3SqlClient(dbPath);
    await ensureSessionExecutionCoordinatorSchema(firstSql);
    const first = new SqlSessionExecutionCoordinator(firstSql, { serializeSessionClaims: true });
    const second = new SqlSessionExecutionCoordinator(secondSql, { serializeSessionClaims: true });
    await first.admit({ ...admitted("primary", "session_01", at(1)), execution: {
      ...admitted("primary", "session_01", at(1)).execution, laneId: "sthr_primary",
    } });
    await first.admit({ ...admitted("child", "session_01", at(2)), execution: {
      ...admitted("child", "session_01", at(2)).execution, laneId: "sthr_child",
    } });
    const claims = await Promise.all([
      first.claim({ ownerId: "node_a", attemptId: "attempt_a", claimedAt: at(3), leaseTtlMs: 10_000 }),
      second.claim({ ownerId: "node_b", attemptId: "attempt_b", claimedAt: at(3), leaseTtlMs: 10_000 }),
    ]);
    expect(claims.filter((result) => result.type === "claimed")).toHaveLength(1);
    const owned = claims.find((result) => result.type === "claimed");
    if (owned?.type !== "claimed") throw new Error("missing first claim");
    expect(owned.execution.id).toBe("primary");
    expect(await second.claim({ ownerId: "node_b", attemptId: "attempt_c", claimedAt: at(4), leaseTtlMs: 10_000 }))
      .toEqual({ type: "empty" });
    await first.settle({ fence: owned.fence, settledAt: at(5), outcome: "completed" });
    const next = await second.claim({ ownerId: "node_b", attemptId: "attempt_d", claimedAt: at(6), leaseTtlMs: 10_000 });
    expect(next).toMatchObject({ type: "claimed", execution: { id: "child" } });
  });

  it("does not serialize two lanes of one Session unless explicitly opted in", async () => {
    await coordinator.admit(admitted("primary", "session_01", at(1)));
    await coordinator.admit({ ...admitted("child", "session_01", at(2)), execution: {
      ...admitted("child", "session_01", at(2)).execution, laneId: "sthr_child",
    } });
    const first = await coordinator.claim({ ownerId: "node_a", attemptId: "attempt_a", claimedAt: at(3), leaseTtlMs: 10_000 });
    const second = await coordinator.claim({ ownerId: "node_b", attemptId: "attempt_b", claimedAt: at(3), leaseTtlMs: 10_000 });
    expect([first, second].map((result) => result.type)).toEqual(["claimed", "claimed"]);
  });

  it("allows opted-in session claim takeover only after the previous lease expires", async () => {
    const first = new SqlSessionExecutionCoordinator(sql, { serializeSessionClaims: true });
    const second = new SqlSessionExecutionCoordinator(sql, { serializeSessionClaims: true });
    await first.admit(admitted("primary", "session_01", at(1)));
    await first.admit({ ...admitted("child", "session_01", at(2)), execution: {
      ...admitted("child", "session_01", at(2)).execution, laneId: "sthr_child",
    } });
    const initial = await first.claim({ ownerId: "node_a", attemptId: "attempt_a", claimedAt: at(3), leaseTtlMs: 2_000 });
    expect(initial.type).toBe("claimed");
    expect(await second.claim({ ownerId: "node_b", attemptId: "attempt_b", claimedAt: at(4), leaseTtlMs: 2_000 }))
      .toEqual({ type: "empty" });
    const takeover = await second.claim({ ownerId: "node_b", attemptId: "attempt_c", claimedAt: at(5), leaseTtlMs: 2_000 });
    expect(takeover).toMatchObject({ type: "claimed", execution: { id: "primary" }, fence: { generation: 2 } });
    if (initial.type !== "claimed") throw new Error("missing initial claim");
    expect(await first.settle({ fence: initial.fence, settledAt: at(6), outcome: "completed" }))
      .toEqual({ type: "lost" });
    expect(await first.claim({ ownerId: "node_a", attemptId: "attempt_d", claimedAt: at(6), leaseTtlMs: 2_000 }))
      .toEqual({ type: "empty" });
  });

  it("rejects malformed admissions, timestamps, leases, and empty execution ids", async () => {
    await expect(coordinator.admit({
      execution: {
        id: "empty",
        workspaceId: "workspace_01",
        sessionId: "session_01",
        admittedAt: at(1),
        events: [],
      },
    })).rejects.toThrow("at least one event");
    await expect(coordinator.admit(
      admitted("bad_time", "session_01", "not-a-time"),
    )).rejects.toThrow("Invalid admission timestamp");
    await expect(coordinator.claim({
      ownerId: "node_a",
      attemptId: "attempt_a",
      claimedAt: at(1),
      leaseTtlMs: 0,
    })).rejects.toThrow("positive integer");
    await expect(coordinator.claim({
      ownerId: "node_a",
      attemptId: "attempt_fractional",
      claimedAt: at(1),
      leaseTtlMs: 1.5,
    })).rejects.toThrow("positive integer");
    await expect(coordinator.admit({
      ...admitted("bad_attempts", "session_01", at(1)),
      policy: { maxAttempts: 0, timeoutMs: 1_000 },
    })).rejects.toThrow("maxAttempts must be a positive integer");
    await expect(coordinator.admit({
      ...admitted("fractional_attempts", "session_01", at(1)),
      policy: { maxAttempts: 1.5, timeoutMs: 1_000 },
    })).rejects.toThrow("maxAttempts must be a positive integer");
    await expect(coordinator.admit({
      ...admitted("bad_timeout", "session_01", at(1)),
      policy: { maxAttempts: 1, timeoutMs: 0 },
    })).rejects.toThrow("timeoutMs must be a positive integer");
    await expect(coordinator.admit({
      ...admitted("fractional_timeout", "session_01", at(1)),
      policy: { maxAttempts: 1, timeoutMs: 1.5 },
    })).rejects.toThrow("timeoutMs must be a positive integer");
    await expect(coordinator.admit({
      ...admitted(
        "overflow_deadline",
        "session_01",
        new Date(8_640_000_000_000_000).toISOString(),
      ),
      policy: { maxAttempts: 1, timeoutMs: Number.MAX_SAFE_INTEGER },
    })).rejects.toThrow("deadline exceeds safe timestamp range");
    expect(() => sessionExecutionId([])).toThrow("at least one event");
    expect(sessionExecutionId(admitted("one", "session_01", at(1)).execution.events))
      .toBe("one");
    const batches = sessionExecutionEventBatches([
      ...admitted("first", "session_01", at(1)).execution.events,
      ...admitted("second", "session_01", at(2)).execution.events,
    ]);
    expect(batches).toEqual([
      expect.objectContaining({ id: "first", laneId: "sthr_primary", events: expect.arrayContaining([
        expect.objectContaining({ id: "first" }),
        expect.objectContaining({ id: "second" }),
      ]) }),
    ]);
    expect(sessionExecutionEventBatches([{
      ...admitted("null_lane", "session_01", at(1)).execution.events[0],
      sessionThreadId: null,
    }])).toEqual([
      expect.objectContaining({ id: "null_lane", laneId: "sthr_primary" }),
    ]);
  });

  it("handles SQL portability envelopes and rejects corrupt execution rows", async () => {
    await expect(ensureSessionExecutionCoordinatorSchema(fakeSql({
      omitAllResults: true,
    }))).resolves.toBeUndefined();

    const portable = new SqlSessionExecutionCoordinator(fakeSql({
      row: executionRow(),
    }));
    await expect(portable.find({
      workspaceId: "workspace_01",
      executionId: "execution_row",
    })).resolves.toMatchObject({
      attemptCount: 0,
      maxAttempts: 10,
      revision: 1,
    });

    const corrupt = new SqlSessionExecutionCoordinator(fakeSql({
      row: executionRow({ generation: "not-an-integer" }),
    }));
    await expect(corrupt.find({
      workspaceId: "workspace_01",
      executionId: "execution_row",
    })).rejects.toThrow("Invalid execution generation");

    const malformedClaim = new SqlSessionExecutionCoordinator(fakeSql({
      row: executionRow(),
    }));
    await expect(malformedClaim.claim({
      ownerId: "node_a",
      attemptId: "attempt_a",
      claimedAt: at(2),
      leaseTtlMs: 1_000,
    })).rejects.toThrow("Claimed Session Execution has no attempt");
  });

  it("emits MySQL-safe index DDL and probes columns through information_schema", async () => {
    const executed: string[] = [];
    const prepared: Array<{ sql: string; params: unknown[] }> = [];
    const executionColumns = [
      "workspace_id", "session_id", "lane_id", "id", "admitted_at_ms",
      "events_json", "events_fingerprint", "state", "attempt_id", "owner_id",
      "generation", "attempt_count", "max_attempts", "deadline_at_ms",
      "claimed_at_ms", "lease_expires_at_ms", "interrupt_requested_at_ms",
      "settled_at_ms", "failure", "revision",
    ];
    const statement = (query: string) => {
      let params: unknown[] = [];
      const bound = {
        bind: (...values: unknown[]) => {
          params = values;
          return bound;
        },
        run: async () => ({ meta: { changes: 0 } }),
        first: async () => {
          prepared.push({ sql: query, params: [...params] });
          return params[1] === "managed_session_executions_claim_idx"
            ? { present: 1 }
            : null;
        },
        all: async () => {
          prepared.push({ sql: query, params: [...params] });
          const names = query.includes("information_schema.COLUMNS")
            ? query.includes("managed_session_executions")
              ? executionColumns
              : ["workspace_id", "session_id", "claim_token", "version", "holder_execution_id"]
            : [];
          return { results: names.map((name) => ({ name })) };
        },
      };
      return bound;
    };
    const mysqlSql = {
      prepare: statement,
      batch: async () => [],
      exec: async (query: string) => {
        executed.push(query);
      },
    } as unknown as SqlClient;

    await ensureSessionExecutionCoordinatorSchema(mysqlSql, "mysql");

    expect(executed.some((ddl) => /CREATE INDEX IF NOT EXISTS/i.test(ddl))).toBe(false);
    // The existing claim index is skipped instead of recreated.
    expect(executed.some((ddl) => ddl.includes("managed_session_executions_claim_idx"))).toBe(false);
    expect(executed).toEqual(expect.arrayContaining([
      expect.stringContaining("CREATE INDEX managed_session_executions_session_idx"),
      expect.stringContaining(
        "ALTER TABLE managed_session_executions ADD COLUMN held_after_exhausted_ms BIGINT",
      ),
    ]));
    expect(prepared).toEqual(expect.arrayContaining([
      expect.objectContaining({
        sql: expect.stringContaining("information_schema.statistics"),
        params: ["managed_session_executions", "managed_session_executions_claim_idx"],
      }),
    ]));
  });

  it("fails admission if the inserted execution cannot be read back", async () => {
    const store = new SqlSessionExecutionCoordinator(fakeSql());
    store.find = async () => null;

    await expect(store.admit(admitted("vanished", "session_01", at(1))))
      .rejects.toThrow("vanished after admission");
  });

  it("rejects a malformed SQL batch response during session cancellation", async () => {
    const store = new SqlSessionExecutionCoordinator(fakeSql({ batchResults: [] }));

    await expect(store.cancelSession({
      workspaceId: "workspace_01",
      sessionId: "session_01",
      cancelledAt: at(2),
      reason: "cancel",
    })).rejects.toThrow("two results");
  });

  it("upgrades an early preview table before creating the lane index", async () => {
    const legacy = await createBetterSqlite3SqlClient(":memory:");
    await legacy.exec(`
      CREATE TABLE managed_session_executions (
        workspace_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        id TEXT NOT NULL,
        admitted_at_ms BIGINT NOT NULL,
        events_json TEXT NOT NULL,
        state TEXT NOT NULL,
        attempt_id TEXT,
        owner_id TEXT,
        PRIMARY KEY (workspace_id, id)
      )
    `);
    await ensureSessionExecutionCoordinatorSchema(legacy);
    const columns = await legacy
      .prepare("PRAGMA table_info(managed_session_executions)")
      .all<{ name: string }>();
    expect(columns.results?.map((column) => column.name)).toEqual(
      expect.arrayContaining(["lane_id", "events_fingerprint", "deadline_at_ms"]),
    );
    const upgraded = new SqlSessionExecutionCoordinator(legacy);
    await expect(upgraded.admit(admitted("upgraded", "session_01", at(1))))
      .resolves.toMatchObject({ type: "admitted", execution: { laneId: "sthr_primary" } });
  });

  it("admits idempotent replays but exposes an identity collision", async () => {
    const input = admitted("execution_01", "session_01", at(1));
    await expect(coordinator.admit(input)).resolves.toMatchObject({
      type: "admitted",
      execution: { state: "queued", revision: 1 },
    });
    await expect(coordinator.admit(structuredClone(input))).resolves.toMatchObject({
      type: "replayed",
      execution: { id: "execution_01", revision: 1 },
    });
    await expect(
      coordinator.admit(admitted("execution_01", "session_01", at(1), "different")),
    ).resolves.toMatchObject({ type: "conflict" });
  });

  it("claims only each session's FIFO head while allowing other sessions to run", async () => {
    await coordinator.admit(admitted("a1", "session_a", at(1)));
    await coordinator.admit(admitted("a2", "session_a", at(2)));
    await coordinator.admit(admitted("b1", "session_b", at(3)));

    const first = await coordinator.claim({
      ownerId: "node_a",
      attemptId: "attempt_a1",
      claimedAt: at(4),
      leaseTtlMs: 30_000,
    });
    const second = await coordinator.claim({
      ownerId: "node_b",
      attemptId: "attempt_b1",
      claimedAt: at(4),
      leaseTtlMs: 30_000,
    });
    const third = await coordinator.claim({
      ownerId: "node_c",
      attemptId: "attempt_none",
      claimedAt: at(4),
      leaseTtlMs: 30_000,
    });

    expect(first).toMatchObject({
      type: "claimed",
      execution: { id: "a1", sessionId: "session_a" },
    });
    expect(second).toMatchObject({
      type: "claimed",
      execution: { id: "b1", sessionId: "session_b" },
    });
    expect(third).toEqual({ type: "empty" });
  });

  it("reclaims an expired lease and fences the stale attempt from renew and settle", async () => {
    await coordinator.admit(admitted("execution_01", "session_01", at(1)));
    const first = await coordinator.claim({
      ownerId: "node_old",
      attemptId: "attempt_old",
      claimedAt: at(2),
      leaseTtlMs: 2_000,
    });
    expect(first.type).toBe("claimed");
    if (first.type !== "claimed") return;

    const reclaimed = await coordinator.claim({
      ownerId: "node_new",
      attemptId: "attempt_new",
      claimedAt: at(5),
      leaseTtlMs: 30_000,
    });
    expect(reclaimed).toMatchObject({
      type: "claimed",
      fence: { generation: 2, ownerId: "node_new", attemptId: "attempt_new" },
    });
    await expect(coordinator.renew({
      fence: first.fence,
      renewedAt: at(5),
      leaseTtlMs: 30_000,
    })).resolves.toEqual({ type: "lost" });
    await expect(coordinator.settle({
      fence: first.fence,
      settledAt: at(5),
      outcome: "completed",
    })).resolves.toEqual({ type: "lost" });
  });

  it("keeps a user interrupt cancelled after sweep requeues and before reclaim", async () => {
    await coordinator.admit(admitted("execution_01", "session_01", at(1)));
    await coordinator.claim({ ownerId: "same", attemptId: "a", claimedAt: at(2), leaseTtlMs: 1000 });
    await coordinator.sweepExpired(Date.parse(at(4)));
    expect((await coordinator.find({ workspaceId: "workspace_01", executionId: "execution_01" }))?.state).toBe("queued");
    await coordinator.requestInterrupt({ workspaceId: "workspace_01", sessionId: "session_01", requestedAt: at(5) });
    expect(await coordinator.claim({ ownerId: "same", attemptId: "b", claimedAt: at(6), leaseTtlMs: 1000 })).toEqual({ type: "empty" });
    expect((await coordinator.find({ workspaceId: "workspace_01", executionId: "execution_01" }))?.state).toBe("cancelled");
  });

  it("never lets one live worker reclaim its own expired in-flight attempt", async () => {
    await coordinator.admit(admitted("execution_01", "session_01", at(1)));
    await coordinator.claim({
      ownerId: "node_live",
      attemptId: "attempt_old",
      claimedAt: at(2),
      leaseTtlMs: 1_000,
    });

    await expect(coordinator.claim({
      ownerId: "node_live",
      attemptId: "attempt_duplicate",
      excludeAttemptIds: ["attempt_old"],
      claimedAt: at(5),
      leaseTtlMs: 30_000,
    })).resolves.toEqual({ type: "empty" });
    await expect(coordinator.claim({
      ownerId: "node_live",
      attemptId: "attempt_replacement",
      excludeAttemptIds: [],
      claimedAt: at(5),
      leaseTtlMs: 30_000,
    })).resolves.toMatchObject({
      type: "claimed",
      fence: { ownerId: "node_live", generation: 2 },
    });
  });

  it("no-deadline execution cannot stay running after repeated lease loss", async () => {
    await coordinator.admit({ ...admitted("forever", "session_01", at(1)), policy: { maxAttempts: 2, timeoutMs: 253402300799999 - Date.parse(at(1)) } });
    await coordinator.claim({ ownerId: "same", attemptId: "a", claimedAt: at(2), leaseTtlMs: 1 });
    await Promise.all([coordinator.sweepExpired(Date.parse(at(3))), coordinator.sweepExpired(Date.parse(at(3)))]);
    await coordinator.claim({ ownerId: "same", attemptId: "b", claimedAt: at(4), leaseTtlMs: 1 });
    await Promise.all([coordinator.sweepExpired(Date.parse(at(5))), coordinator.sweepExpired(Date.parse(at(5)))]);
    expect(await coordinator.find({ workspaceId: "workspace_01", executionId: "forever" })).toMatchObject({ state: "failed", attemptCount: 2, deadlineAt: "9999-12-31T23:59:59.999Z" });
  });

  it("terminalizes poison work after its attempt budget is exhausted", async () => {
    await coordinator.admit({
      ...admitted("poison", "session_a", at(1)),
      policy: { maxAttempts: 1, timeoutMs: 60_000 },
    });
    await coordinator.claim({
      ownerId: "dead_node",
      attemptId: "attempt_1",
      claimedAt: at(2),
      leaseTtlMs: 1_000,
    });

    await expect(coordinator.claim({
      ownerId: "replacement",
      attemptId: "attempt_2",
      claimedAt: at(5),
      leaseTtlMs: 30_000,
    })).resolves.toEqual({ type: "empty" });
    await expect(coordinator.find({
      workspaceId: "workspace_01",
      executionId: "poison",
    })).resolves.toMatchObject({
      state: "failed",
      attemptCount: 1,
      maxAttempts: 1,
      failure: "execution attempt limit exhausted",
    });
  });

  it("owner dies mid-turn: sweep requeues the expired lease and a replacement claims it", async () => {
    await coordinator.admit({
      ...admitted("recoverable", "session_a", at(1)),
      policy: { maxAttempts: 3, timeoutMs: 60_000 },
    });
    await coordinator.claim({
      ownerId: "dead_node",
      attemptId: "attempt_dead",
      claimedAt: at(2),
      leaseTtlMs: 1_000,
    });

    const store = coordinator as unknown as {
      sweepExpired(now: number): Promise<void>;
    };
    await store.sweepExpired(Date.parse(at(5)));

    await expect(coordinator.find({
      workspaceId: "workspace_01",
      executionId: "recoverable",
    })).resolves.toMatchObject({
      state: "queued",
      attemptCount: 1,
      maxAttempts: 3,
      failure: "requeued after owner lease expired",
      attempt: null,
    });

    await expect(coordinator.claim({
      ownerId: "replacement",
      attemptId: "attempt_replacement",
      claimedAt: at(6),
      leaseTtlMs: 30_000,
    })).resolves.toMatchObject({
      type: "claimed",
      fence: { ownerId: "replacement", generation: 2 },
      execution: { id: "recoverable", attemptCount: 2 },
    });
  });

  it("owner dies mid-turn: sweep finalizes an exhausted expired lease", async () => {
    await coordinator.admit({
      ...admitted("exhausted", "session_a", at(1)),
      policy: { maxAttempts: 1, timeoutMs: 60_000 },
    });
    await coordinator.claim({
      ownerId: "dead_node",
      attemptId: "attempt_dead",
      claimedAt: at(2),
      leaseTtlMs: 1_000,
    });

    const store = coordinator as unknown as {
      sweepExpired(now: number): Promise<void>;
    };
    await store.sweepExpired(Date.parse(at(5)));

    await expect(coordinator.find({
      workspaceId: "workspace_01",
      executionId: "exhausted",
    })).resolves.toMatchObject({
      state: "failed",
      failure: "execution attempt limit exhausted",
      settledAt: at(5),
    });
    await expect(coordinator.claim({
      ownerId: "replacement",
      attemptId: "attempt_replacement",
      claimedAt: at(6),
      leaseTtlMs: 30_000,
    })).resolves.toEqual({ type: "empty" });
  });

  it("owner dies mid-turn: canonical-stream evidence finalizes applied work instead of rerunning it", async () => {
    await coordinator.admit({
      ...admitted("applied_stream", "session_a", at(1)),
      policy: { maxAttempts: 3, timeoutMs: 60_000 },
    });
    await coordinator.claim({
      ownerId: "dead_node",
      attemptId: "attempt_dead",
      claimedAt: at(2),
      leaseTtlMs: 1_000,
    });

    const now = Date.parse(at(5));
    const store = coordinator as unknown as {
      sweepExpired(now: number, options?: {
        decideForRecord?(record: ExecutionLeaseRecord): CoordinationAction | null;
      }): Promise<void>;
    };
    // Mirrors the CF isolate-reset sweep: the row's lease says "retry", the
    // canonical stream says "this turn already produced a tool result".
    await store.sweepExpired(now, {
      decideForRecord(record) {
        const decision = decideRecoveryFromCanonicalStream({
          inputAtMs: record.admittedAtMs ?? 0,
          eventsAfterInput: [
            { type: "agent.tool_use" },
            { type: "agent.tool_result" },
          ],
          unpairedToolUseCount: 0,
          completedOutputCount: 1,
          providerDispatches: record.attemptCount,
        });
        if (decision.type === "requeue") return decideExpiredExecution(record, now);
        return {
          type: "finalize-interrupted",
          executionId: record.executionId,
          laneId: record.laneId,
          reason: decision.reason,
          attemptCount: record.attemptCount,
          maxAttempts: record.maxAttempts,
        };
      },
    });

    await expect(coordinator.find({
      workspaceId: "workspace_01",
      executionId: "applied_stream",
    })).resolves.toMatchObject({
      state: "queued",
      failure: "requeued after owner lease expired",
      settledAt: null,
    });
    await expect(coordinator.claim({
      ownerId: "replacement",
      attemptId: "attempt_replacement",
      claimedAt: at(6),
      leaseTtlMs: 30_000,
    })).resolves.toMatchObject({ type: "claimed" });
  });

  it("owner dies mid-turn: an unpaired tool call is finalized as interrupted", async () => {
    await coordinator.admit({
      ...admitted("unpaired_stream", "session_a", at(1)),
      policy: { maxAttempts: 3, timeoutMs: 60_000 },
    });
    await coordinator.claim({
      ownerId: "dead_node",
      attemptId: "attempt_dead",
      claimedAt: at(2),
      leaseTtlMs: 1_000,
    });

    const now = Date.parse(at(5));
    const store = coordinator as unknown as {
      sweepExpired(now: number, options?: {
        decideForRecord?(record: ExecutionLeaseRecord): CoordinationAction | null;
      }): Promise<void>;
    };
    await store.sweepExpired(now, {
      decideForRecord(record) {
        const decision = decideRecoveryFromCanonicalStream({
          inputAtMs: record.admittedAtMs ?? 0,
          eventsAfterInput: [{ type: "agent.tool_use" }],
          unpairedToolUseCount: 1,
          completedOutputCount: 0,
          providerDispatches: record.attemptCount,
        });
        if (decision.type === "requeue") return decideExpiredExecution(record, now);
        return {
          type: "finalize-interrupted",
          executionId: record.executionId,
          laneId: record.laneId,
          reason: decision.reason,
          attemptCount: record.attemptCount,
          maxAttempts: record.maxAttempts,
        };
      },
    });

    await expect(coordinator.find({
      workspaceId: "workspace_01",
      executionId: "unpaired_stream",
    })).resolves.toMatchObject({
      state: "queued",
      failure: "requeued after owner lease expired",
      settledAt: null,
    });
  });

  it("owner dies mid-turn: an unapplied input is requeued by the same stream policy", async () => {
    await coordinator.admit({
      ...admitted("unapplied_stream", "session_a", at(1)),
      policy: { maxAttempts: 3, timeoutMs: 60_000 },
    });
    await coordinator.claim({
      ownerId: "dead_node",
      attemptId: "attempt_dead",
      claimedAt: at(2),
      leaseTtlMs: 1_000,
    });

    const now = Date.parse(at(5));
    const store = coordinator as unknown as {
      sweepExpired(now: number, options?: {
        decideForRecord?(record: ExecutionLeaseRecord): CoordinationAction | null;
      }): Promise<void>;
    };
    await store.sweepExpired(now, {
      decideForRecord(record) {
        const decision = decideRecoveryFromCanonicalStream({
          inputAtMs: record.admittedAtMs ?? 0,
          eventsAfterInput: [],
          unpairedToolUseCount: 0,
          completedOutputCount: 0,
          providerDispatches: record.attemptCount,
        });
        return decision.type === "requeue"
          ? decideExpiredExecution(record, now)
          : null;
      },
    });

    await expect(coordinator.find({
      workspaceId: "workspace_01",
      executionId: "unapplied_stream",
    })).resolves.toMatchObject({
      state: "queued",
      attemptCount: 1,
      failure: "requeued after owner lease expired",
      attempt: null,
    });
    // The allowance is one re-dispatch: a second unapplied expiry interrupts.
    await coordinator.claim({
      ownerId: "replacement",
      attemptId: "attempt_replacement",
      claimedAt: at(6),
      leaseTtlMs: 1_000,
    });
    await store.sweepExpired(Date.parse(at(9)), {
      decideForRecord(record) {
        const decision = decideRecoveryFromCanonicalStream({
          inputAtMs: record.admittedAtMs ?? 0,
          eventsAfterInput: [],
          unpairedToolUseCount: 0,
          completedOutputCount: 0,
          providerDispatches: record.attemptCount,
        });
        if (decision.type === "requeue") return decideExpiredExecution(record, Date.parse(at(9)));
        return {
          type: "finalize-interrupted",
          executionId: record.executionId,
          laneId: record.laneId,
          reason: decision.reason,
          attemptCount: record.attemptCount,
          maxAttempts: record.maxAttempts,
        };
      },
    });
    await expect(coordinator.find({
      workspaceId: "workspace_01",
      executionId: "unapplied_stream",
    })).resolves.toMatchObject({
      state: "queued",
      failure: "requeued after owner lease expired",
    });
  });

  it("never claims or renews work beyond its absolute deadline", async () => {
    await coordinator.admit({
      ...admitted("expired_before_claim", "session_a", at(1)),
      policy: { maxAttempts: 3, timeoutMs: 1_000 },
    });
    await expect(coordinator.claim({
      ownerId: "node_a",
      attemptId: "late_attempt",
      claimedAt: at(3),
      leaseTtlMs: 30_000,
    })).resolves.toEqual({ type: "empty" });
    await expect(coordinator.find({
      workspaceId: "workspace_01",
      executionId: "expired_before_claim",
    })).resolves.toMatchObject({
      state: "failed",
      failure: "execution deadline exceeded",
      deadlineAt: at(2),
    });

    await coordinator.admit({
      ...admitted("expires_running", "session_b", at(4)),
      policy: { maxAttempts: 3, timeoutMs: 2_000 },
    });
    const claimed = await coordinator.claim({
      ownerId: "node_b",
      attemptId: "attempt_running",
      claimedAt: at(5),
      leaseTtlMs: 30_000,
    });
    expect(claimed.type).toBe("claimed");
    if (claimed.type !== "claimed") return;
    await expect(coordinator.renew({
      fence: claimed.fence,
      renewedAt: at(6),
      leaseTtlMs: 30_000,
    })).resolves.toEqual({ type: "lost" });
  });

  it("delivers a durable interrupt through heartbeat and advances after settlement", async () => {
    await coordinator.admit(admitted("a1", "session_a", at(1)));
    const claimed = await coordinator.claim({
      ownerId: "node_a",
      attemptId: "attempt_a1",
      claimedAt: at(3),
      leaseTtlMs: 30_000,
    });
    expect(claimed.type).toBe("claimed");
    if (claimed.type !== "claimed") return;

    await expect(coordinator.requestInterrupt({
      workspaceId: "workspace_01",
      sessionId: "session_a",
      requestedAt: at(4),
    })).resolves.toEqual({ type: "requested" });
    const renewed = await coordinator.renew({
      fence: claimed.fence,
      renewedAt: at(5),
      leaseTtlMs: 30_000,
    });
    expect(renewed).toMatchObject({
      type: "renewed",
      interruptRequestedAt: at(4),
    });
    const fence = renewed.type === "renewed" ? renewed.fence : claimed.fence;
    await expect(coordinator.settle({
      fence,
      settledAt: at(6),
      outcome: "cancelled",
    })).resolves.toMatchObject({
      type: "settled",
      execution: { state: "cancelled", settledAt: at(6) },
    });

    await coordinator.admit(admitted("a2", "session_a", at(7)));

    await expect(coordinator.claim({
      ownerId: "node_b",
      attemptId: "attempt_a2",
      claimedAt: at(8),
      leaseTtlMs: 30_000,
    })).resolves.toMatchObject({
      type: "claimed",
      execution: { id: "a2" },
    });
  });

  it("keeps queued work, keeps the first interrupt intent, and terminalizes an expired owner", async () => {
    await coordinator.admit(admitted("active", "session_a", at(1)));
    await coordinator.admit(admitted("queued", "session_a", at(2)));
    await coordinator.claim({
      ownerId: "dead_node",
      attemptId: "dead_attempt",
      claimedAt: at(3),
      leaseTtlMs: 1_000,
    });

    await expect(coordinator.requestInterrupt({
      workspaceId: "workspace_01",
      sessionId: "session_a",
      requestedAt: at(5),
    })).resolves.toEqual({ type: "requested" });
    await coordinator.requestInterrupt({
      workspaceId: "workspace_01",
      sessionId: "session_a",
      requestedAt: at(6),
    });

    await expect(coordinator.find({
      workspaceId: "workspace_01",
      executionId: "active",
    })).resolves.toMatchObject({
      state: "cancelled",
      interruptRequestedAt: at(5),
      settledAt: at(5),
    });
    await expect(coordinator.find({
      workspaceId: "workspace_01",
      executionId: "queued",
    })).resolves.toMatchObject({ state: "queued", settledAt: null });
    // The queued item survives the interrupt and drains next.
    await expect(coordinator.claim({
      ownerId: "replacement",
      attemptId: "replacement_attempt",
      claimedAt: at(7),
      leaseTtlMs: 30_000,
    })).resolves.toMatchObject({ type: "claimed", execution: { id: "queued" } });
  });

  async function seedSteeringEvents(sessionId: string, ids: string[]) {
    for (const id of ids) await sql.prepare(`INSERT INTO managed_session_events
      (workspace_id, session_id, id, document, processed_at) VALUES (?, ?, ?, ?, ?)`)
      .bind("workspace_01", sessionId, id, JSON.stringify({ ...admitted(id, sessionId, at(1)).execution.events[0],
        source_position: { revision: 1, index: 0, execution_id: id } }), Date.parse(at(1))).run();
  }

  it("after-call steer: mid-run queued user.message is absorbed into the running turn, not run after it", async () => {
    await coordinator.admit(admitted("turn_1", "session_s", at(1)));
    const claimed = await coordinator.claim({ ownerId: "host", attemptId: "a1", claimedAt: at(2), leaseTtlMs: 30_000 });
    expect(claimed).toMatchObject({ type: "claimed", execution: { id: "turn_1" } });
    await coordinator.admit(admitted("mid_1", "session_s", at(3)));
    await coordinator.admit(admitted("mid_2", "session_s", at(4)));
    if (claimed.type !== "claimed") throw new Error("expected consumer");
    await seedSteeringEvents("session_s", ["mid_1", "mid_2"]);
    const steered = await takeQueuedSteeringInputs(coordinator, {
      workspaceId: "workspace_01", sessionId: "session_s", laneId: "sthr_primary",
      steeredAt: at(5), consumer: claimed.fence,
    });
    expect(steered.map((event) => event.id)).toEqual(["mid_1", "mid_2"]);
    await expect(coordinator.find({ workspaceId: "workspace_01", executionId: "mid_1" }))
      .resolves.toMatchObject({ state: "completed" });
    // Nothing is left to start a separate after-turn execution.
    await expect(coordinator.listQueued({ workspaceId: "workspace_01", sessionId: "session_s", laneId: "sthr_primary" }))
      .resolves.toEqual([]);
    await expect(coordinator.find({ workspaceId: "workspace_01", executionId: "turn_1" }))
      .resolves.toMatchObject({ state: "running" });
  });

  it("exhausted hold: mid-run rows are retained and not claimable alone", async () => {
    await coordinator.admit(admitted("turn_x", "session_x", at(1)));
    const claimed = await coordinator.claim({ ownerId: "host", attemptId: "a1", claimedAt: at(2), leaseTtlMs: 30_000 });
    if (claimed.type !== "claimed") throw new Error("expected claim");
    await coordinator.admit(admitted("mid_x", "session_x", at(3)));
    await coordinator.admit(admitted("mid_y", "session_x", at(4)));
    await coordinator.settle({
      fence: claimed.fence, settledAt: at(5), outcome: "failed",
      failure: "retries_exhausted", holdQueuedOnLane: true,
    });
    await expect(coordinator.find({ workspaceId: "workspace_01", executionId: "mid_x" }))
      .resolves.toMatchObject({ state: "queued", settledAt: null, heldAfterExhaustedAt: at(5) });
    await expect(coordinator.find({ workspaceId: "workspace_01", executionId: "mid_y" }))
      .resolves.toMatchObject({ state: "queued", heldAfterExhaustedAt: at(5) });
    // Not claimable alone.
    await expect(coordinator.claim({ ownerId: "host", attemptId: "a2", claimedAt: at(6), leaseTtlMs: 30_000 }))
      .resolves.toMatchObject({ type: "empty" });
  });

  it("exhausted hold: next admitted event absorbs held rows into one turn in enqueue order", async () => {
    await coordinator.admit(admitted("turn_x", "session_x", at(1)));
    const claimed = await coordinator.claim({ ownerId: "host", attemptId: "a1", claimedAt: at(2), leaseTtlMs: 30_000 });
    if (claimed.type !== "claimed") throw new Error("expected claim");
    await coordinator.admit(admitted("mid_x", "session_x", at(3), "held-1"));
    await coordinator.admit(admitted("mid_y", "session_x", at(4), "held-2"));
    await coordinator.settle({
      fence: claimed.fence, settledAt: at(5), outcome: "failed",
      failure: "retries_exhausted", holdQueuedOnLane: true,
    });
    await coordinator.admit(admitted("next_z", "session_x", at(6), "fresh"));
    const next = await coordinator.claim({ ownerId: "host", attemptId: "a2", claimedAt: at(7), leaseTtlMs: 30_000 });
    expect(next).toMatchObject({ type: "claimed", execution: { id: "next_z" } });
    if (next.type !== "claimed") throw new Error("expected claim");
    expect(next.execution.events.map((e) => e.id)).toEqual(["mid_x", "mid_y", "next_z"]);
    expect(next.execution.events.map((e) =>
      e.type === "user.message" ? e.content[0] && "text" in e.content[0] ? e.content[0].text : "" : "",
    )).toEqual(["held-1", "held-2", "fresh"]);
    await expect(coordinator.find({ workspaceId: "workspace_01", executionId: "mid_x" }))
      .resolves.toMatchObject({ state: "completed", heldAfterExhaustedAt: null });
    await expect(coordinator.find({ workspaceId: "workspace_01", executionId: "mid_y" }))
      .resolves.toMatchObject({ state: "completed", heldAfterExhaustedAt: null });
  });

  it("retrying settle without holdQueuedOnLane leaves mid-run rows claimable (unchanged)", async () => {
    await coordinator.admit(admitted("turn_r", "session_r2", at(1)));
    const claimed = await coordinator.claim({ ownerId: "host", attemptId: "a1", claimedAt: at(2), leaseTtlMs: 30_000 });
    if (claimed.type !== "claimed") throw new Error("expected claim");
    await coordinator.admit(admitted("mid_r", "session_r2", at(3)));
    // Ordinary failed settle (e.g. still retrying path that settled the attempt)
    // without the exhausted hold flag does not mark hold.
    await coordinator.settle({ fence: claimed.fence, settledAt: at(4), outcome: "failed", failure: "transient" });
    await expect(coordinator.find({ workspaceId: "workspace_01", executionId: "mid_r" }))
      .resolves.toMatchObject({ state: "queued", heldAfterExhaustedAt: null });
    await expect(coordinator.claim({ ownerId: "host", attemptId: "a2", claimedAt: at(5), leaseTtlMs: 30_000 }))
      .resolves.toMatchObject({ type: "claimed", execution: { id: "mid_r" } });
  });

  it("has a single atomic winner when replicas race for one execution", async () => {
    await coordinator.admit(admitted("execution_01", "session_01", at(1)));
    const results = await Promise.all([
      coordinator.claim({
        ownerId: "node_a",
        attemptId: "attempt_a",
        claimedAt: at(2),
        leaseTtlMs: 30_000,
      }),
      coordinator.claim({
        ownerId: "node_b",
        attemptId: "attempt_b",
        claimedAt: at(2),
        leaseTtlMs: 30_000,
      }),
    ]);
    expect(results.filter((result) => result.type === "claimed")).toHaveLength(1);
    expect(results.filter((result) => result.type === "empty")).toHaveLength(1);
  });

  it("rejects a settlement after the current lease has expired", async () => {
    await coordinator.admit(admitted("execution_01", "session_01", at(1)));
    const claimed = await coordinator.claim({
      ownerId: "node_a",
      attemptId: "attempt_a",
      claimedAt: at(2),
      leaseTtlMs: 1_000,
    });
    expect(claimed.type).toBe("claimed");
    if (claimed.type !== "claimed") return;
    await expect(coordinator.settle({
      fence: claimed.fence,
      settledAt: at(4),
      outcome: "completed",
    })).resolves.toEqual({ type: "lost" });
  });

  it("does not let an idle interrupt leak into a later execution", async () => {
    await expect(coordinator.requestInterrupt({
      workspaceId: "workspace_01",
      sessionId: "session_01",
      requestedAt: at(1),
    })).resolves.toEqual({ type: "idle" });
    await coordinator.admit(admitted("execution_01", "session_01", at(2)));
    const claimed = await coordinator.claim({
      ownerId: "node_a",
      attemptId: "attempt_a",
      claimedAt: at(3),
      leaseTtlMs: 30_000,
    });
    expect(claimed).toMatchObject({
      type: "claimed",
      execution: { interruptRequestedAt: null },
    });
  });

  it("atomically fences queued and running executions for a deleted session", async () => {
    await coordinator.admit(admitted("a1", "session_a", at(1)));
    await coordinator.admit(admitted("a2", "session_a", at(2)));
    await coordinator.admit(admitted("b1", "session_b", at(3)));
    const claimed = await coordinator.claim({
      ownerId: "node_a",
      attemptId: "attempt_a1",
      claimedAt: at(4),
      leaseTtlMs: 30_000,
    });
    expect(claimed).toMatchObject({ type: "claimed", execution: { id: "a1" } });

    await expect(coordinator.cancelSession({
      workspaceId: "workspace_01",
      sessionId: "session_a",
      cancelledAt: at(5),
      reason: "session deleted",
    })).resolves.toEqual({ queued: 1, running: 1 });
    await expect(coordinator.find({
      workspaceId: "workspace_01",
      executionId: "a1",
    })).resolves.toMatchObject({ state: "cancelled", failure: "session deleted" });
    await expect(coordinator.find({
      workspaceId: "workspace_01",
      executionId: "a2",
    })).resolves.toMatchObject({ state: "cancelled", failure: "session deleted" });
    await expect(coordinator.claim({
      ownerId: "node_b",
      attemptId: "attempt_b1",
      claimedAt: at(6),
      leaseTtlMs: 30_000,
    })).resolves.toMatchObject({ type: "claimed", execution: { id: "b1" } });
  });

  it("releases a fenced lease immediately and clears sandbox_token_hashes", async () => {
    await coordinator.admit(admitted("rel_1", "session_rel", at(1)));
    const claimed = await coordinator.claim({
      ownerId: "node_a",
      attemptId: "att_a",
      claimedAt: at(2),
      leaseTtlMs: 60_000,
    });
    expect(claimed.type).toBe("claimed");
    if (claimed.type !== "claimed") return;

    await sql.prepare(
      "UPDATE managed_session_executions SET sandbox_token_hashes = ? WHERE workspace_id = ? AND id = ?",
    ).bind(JSON.stringify(["hash_123"]), "workspace_01", "rel_1").run();

    // Wrong generation / owner / attempt must return lost without releasing.
    await expect(coordinator.release({
      fence: { ...claimed.fence, generation: claimed.fence.generation + 1 },
      releasedAt: at(3),
    })).resolves.toEqual({ type: "lost" });
    await expect(coordinator.release({
      fence: { ...claimed.fence, ownerId: "other_owner" },
      releasedAt: at(3),
    })).resolves.toEqual({ type: "lost" });

    // Valid fence releases immediately (leaseExpiresAt === releasedAt).
    const released = await coordinator.release({
      fence: claimed.fence,
      releasedAt: at(3),
    });
    expect(released).toMatchObject({
      type: "released",
      execution: {
        id: "rel_1",
        state: "running",
        attempt: { leaseExpiresAt: at(3) },
      },
    });
    const tokenRow = await sql.prepare(
      "SELECT sandbox_token_hashes FROM managed_session_executions WHERE workspace_id = ? AND id = ?",
    ).bind("workspace_01", "rel_1").first<{ sandbox_token_hashes: string | null }>();
    expect(tokenRow?.sandbox_token_hashes).toBeNull();

    // Another owner can claim at the exact same timestamp (0ms TTL wait).
    const reclaimed = await coordinator.claim({
      ownerId: "node_b",
      attemptId: "att_b",
      claimedAt: at(3),
      leaseTtlMs: 30_000,
    });
    expect(reclaimed).toMatchObject({
      type: "claimed",
      execution: { id: "rel_1" },
      fence: { ownerId: "node_b", generation: 2 },
    });
  });

  it("lists unexpired owned running executions and distinct running session keys", async () => {
    await coordinator.admit(admitted("e_a1", "session_a", at(1)));
    await coordinator.admit(admitted("e_a2", "session_a_exp", at(2)));
    await coordinator.admit(admitted("e_b1", "session_b", at(3)));
    await coordinator.admit(admitted("e_q1", "session_q", at(4)));

    await coordinator.claim({ ownerId: "owner_a", attemptId: "att_a1", claimedAt: at(5), leaseTtlMs: 30_000 });
    await coordinator.claim({ ownerId: "owner_a", attemptId: "att_a2", claimedAt: at(5), leaseTtlMs: 2_000 });
    await coordinator.claim({ ownerId: "owner_b", attemptId: "att_b1", claimedAt: at(5), leaseTtlMs: 30_000 });

    // At t=10s: e_a1 (owner_a) and e_b1 (owner_b) are unexpired; e_a2 expired at t=7s; e_q1 is queued.
    const ownedA = await coordinator.listOwnedRunning({ ownerId: "owner_a", now: at(10) });
    expect(ownedA.map((e) => e.id)).toEqual(["e_a1"]);

    const runningSessions = await coordinator.listRunningSessionKeys({ now: at(10) });
    expect(runningSessions).toEqual(expect.arrayContaining([
      { workspaceId: "workspace_01", sessionId: "session_a" },
      { workspaceId: "workspace_01", sessionId: "session_b" },
    ]));
    expect(runningSessions).toHaveLength(2);
  });

  it("invokes async decideForRecord on expired rows during throttled claim() as well as sweepExpired()", async () => {
    const decidedIds: string[] = [];
    const customCoordinator = new SqlSessionExecutionCoordinator(sql, {
      sweepIntervalMs: 60_000, // throttles periodic sweepExpired on claim
      decideForRecord: async (record) => {
        decidedIds.push(record.executionId);
        return {
          type: "finalize-interrupted",
          reason: "unpaired_tool_call",
        };
      },
    });
    await customCoordinator.admit(admitted("e_side_effect", "session_se", at(1)));
    const first = await customCoordinator.claim({
      ownerId: "owner_a",
      attemptId: "att_1",
      claimedAt: at(2),
      leaseTtlMs: 1_000,
    });
    expect(first.type).toBe("claimed");

    // Claim again after expiry while sweepIntervalMs throttles sweepExpired:
    // claim() must STILL consult decideForRecord and finalize instead of redelivering!
    const second = await customCoordinator.claim({
      ownerId: "owner_b",
      attemptId: "att_2",
      claimedAt: at(5),
      leaseTtlMs: 30_000,
    });
    expect(second).toEqual({ type: "empty" });
    expect(decidedIds).toEqual(["e_side_effect"]);
    await expect(customCoordinator.find({
      workspaceId: "workspace_01",
      executionId: "e_side_effect",
    })).resolves.toMatchObject({
      state: "failed",
      failure: "execution interrupted on unpaired tool call",
    });
  });

  it("executes release, listOwnedRunning, and listRunningSessionKeys cleanly through Postgres, MySQL, and D1 adapters", async () => {
    const sampleRow = executionRow({
      id: "exec_dialect",
      session_id: "session_dialect",
      state: "running",
      attempt_id: "att_1",
      owner_id: "owner_a",
      generation: 1,
      attempt_count: 1,
      claimed_at: at(1),
      lease_expires_at: at(2),
      lease_expires_at_ms: Date.parse(at(2)),
      heartbeat_at: at(1),
    });
    const fence: SessionExecutionFence = {
      workspaceId: "workspace_01",
      executionId: "exec_dialect",
      sessionId: "session_dialect",
      laneId: "sthr_primary",
      attemptId: "att_1",
      ownerId: "owner_a",
      generation: 1,
      leaseExpiresAt: at(30),
    };

    // 1. PostgreSQL adapter ($1..$N parameter rewriting + native RETURNING)
    const pgQueries: string[] = [];
    const pgClient = new PostgresSqlClient({
      unsafe: async (text) => {
        pgQueries.push(text);
        if (text.includes("SELECT DISTINCT")) return [{ workspace_id: "workspace_01", session_id: "session_dialect" }];
        return [sampleRow];
      },
      begin: async () => { throw new Error("unexpected"); },
    });
    const pgCoord = new SqlSessionExecutionCoordinator(pgClient);
    expect(await pgCoord.release({ fence, releasedAt: at(2) })).toMatchObject({ type: "released" });
    expect(await pgCoord.listOwnedRunning({ ownerId: "owner_a", now: at(1) })).toHaveLength(1);
    expect(await pgCoord.listRunningSessionKeys({ now: at(1) })).toEqual([
      { workspaceId: "workspace_01", sessionId: "session_dialect" },
    ]);
    expect(pgQueries[0]).toContain("UPDATE managed_session_executions");
    expect(pgQueries[0]).toContain("$1");
    expect(pgQueries[0]).toContain("RETURNING");

    // 2. MySQL2 adapter (transactional UPDATE ... RETURNING emulation via PK readback)
    const mysqlQueries: string[] = [];
    const mysqlConn = {
      beginTransaction: async () => { mysqlQueries.push("BEGIN"); },
      commit: async () => { mysqlQueries.push("COMMIT"); },
      rollback: async () => { mysqlQueries.push("ROLLBACK"); },
      release: () => { mysqlQueries.push("RELEASE"); },
      execute: async (text: string) => {
        mysqlQueries.push(text);
        const trimmed = text.trimStart();
        if (trimmed.startsWith("SHOW KEYS")) {
          return [[
            { Column_name: "workspace_id", Seq_in_index: 1 },
            { Column_name: "id", Seq_in_index: 2 },
          ], []];
        }
        if (trimmed.startsWith("SELECT")) {
          if (trimmed.includes("SELECT DISTINCT")) {
            return [[{ workspace_id: "workspace_01", session_id: "session_dialect" }], []];
          }
          return [[sampleRow], []];
        }
        return [{ affectedRows: 1 }, []];
      },
    };
    const mysqlClient = new Mysql2SqlClient({
      getConnection: async () => mysqlConn,
      execute: mysqlConn.execute,
    } as never);
    const mysqlCoord = new SqlSessionExecutionCoordinator(mysqlClient);
    expect(await mysqlCoord.release({ fence, releasedAt: at(2) })).toMatchObject({ type: "released" });
    expect(await mysqlCoord.listOwnedRunning({ ownerId: "owner_a", now: at(1) })).toHaveLength(1);
    expect(await mysqlCoord.listRunningSessionKeys({ now: at(1) })).toEqual([
      { workspaceId: "workspace_01", sessionId: "session_dialect" },
    ]);
    expect(mysqlQueries.some((q) => /^UPDATE\s+`?managed_session_executions`?\b/i.test(q.trimStart()) && !q.includes("RETURNING"))).toBe(true);
    expect(mysqlQueries.some((q) => q.trimStart().startsWith("SELECT ") && q.includes("`managed_session_executions`"))).toBe(true);

    // 3. Cloudflare D1 adapter (passthrough ? parameters + native SQLite RETURNING)
    const d1Queries: string[] = [];
    const makeD1Stmt = (sqlText: string) => ({
      bind: () => makeD1Stmt(sqlText),
      first: async () => {
        d1Queries.push(sqlText);
        return sampleRow;
      },
      all: async () => {
        d1Queries.push(sqlText);
        if (sqlText.includes("SELECT DISTINCT")) {
          return { results: [{ workspace_id: "workspace_01", session_id: "session_dialect" }], success: true };
        }
        return { results: [sampleRow], success: true };
      },
      run: async () => ({ results: [], meta: { changes: 1 }, success: true }),
    });
    const d1Client = new CfD1SqlClient({
      prepare: (sqlText: string) => makeD1Stmt(sqlText),
      batch: async () => [],
      exec: async () => ({ count: 0, duration: 0 }),
    } as never);
    const d1Coord = new SqlSessionExecutionCoordinator(d1Client);
    expect(await d1Coord.release({ fence, releasedAt: at(2) })).toMatchObject({ type: "released" });
    expect(await d1Coord.listOwnedRunning({ ownerId: "owner_a", now: at(1) })).toHaveLength(1);
    expect(await d1Coord.listRunningSessionKeys({ now: at(1) })).toEqual([
      { workspaceId: "workspace_01", sessionId: "session_dialect" },
    ]);
    expect(d1Queries[0]).toContain("UPDATE managed_session_executions");
    expect(d1Queries[0]).toContain("RETURNING");
  });
});

sessionExecutionStoreConformance("better-sqlite3", {
  async withStore(_fixtureId, run) {
    const sql = await createBetterSqlite3SqlClient(":memory:");
    await ensureSessionExecutionCoordinatorSchema(sql);
    return run(new SqlSessionExecutionCoordinator(sql));
  },
});
