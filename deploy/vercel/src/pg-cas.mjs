/**
 * Exact 6 lock-free SQL CAS primitives (+ CommitCompactionBase) for PostgreSQL on Vercel
 * (Vercel Postgres / Vercel Marketplace Neon / Prisma Postgres / Supabase / custom PG),
 * matching `crates/openma-storage/src/cas_sql.rs` byte-for-byte in semantics.
 *
 * Iron rules:
 *  - Zero `FOR UPDATE`, zero `changes()` overflow hacks, zero foreign keys.
 *  - Physical surrogate `pk` is NEVER referenced in any query, ordering, or cursor.
 *  - Stale epoch trips the NOT NULL subquery guard and rolls back the entire PG transaction.
 */

import pg from "pg";
import { dispatchWasm } from "./wasm-bridge.mjs";

const { Pool } = pg;

export const DB_ENV_KEYS = [
  "OPENMA_DB_URL",
  "POSTGRES_URL",
  "POSTGRES_URL_NON_POOLING",
  "DATABASE_URL",
  "NEON_DATABASE_URL",
  "STORAGE_DATABASE_URL",
  "STORAGE_POSTGRES_URL",
];

import { encodeStoredEventPayloadAsync } from "./blob-port.mjs";

export const SQL_ACQUIRE_LEASE =
  "UPDATE session_thread_leases SET epoch = epoch + 1, owner_id = $1::text, lease_expires_at_ms = $2::bigint, last_heartbeat_ms = $3::bigint WHERE workspace_id = $4::text AND session_id = $5::text AND thread_id = $6::text AND epoch = $7::bigint AND (owner_id IS NULL OR lease_expires_at_ms <= $8::bigint)";

export const SQL_INSERT_EVENT =
  "INSERT INTO session_events (workspace_id, session_id, thread_id, thread_seq, event_id, event_type, dedupe_key, payload_json, created_at_ms) VALUES ($1::text, $2::text, $3::text, $4::bigint, $5::text, $6::text, $7::text, $8::text, $9::bigint)";

export const SQL_ADVANCE_HEAD_ON_USER_APPEND =
  "UPDATE session_threads SET applied_seq = $1::bigint, ready_kind = CASE WHEN (phase = 'requires_action' AND $2::integer > 0 AND open_calls_count <= $3::integer) OR (phase IN ('idle', 'frozen') AND (CASE WHEN $4::bigint > last_input_seq THEN $5::bigint ELSE last_input_seq END) > consumed_input_seq) THEN 'immediate' ELSE ready_kind END, wake_at_ms = CASE WHEN (phase = 'requires_action' AND $6::integer > 0 AND open_calls_count <= $7::integer) OR (phase IN ('idle', 'frozen') AND (CASE WHEN $8::bigint > last_input_seq THEN $9::bigint ELSE last_input_seq END) > consumed_input_seq) THEN $10::bigint ELSE wake_at_ms END, phase = CASE WHEN (phase = 'requires_action' AND $11::integer > 0 AND open_calls_count <= $12::integer) OR phase = 'frozen' THEN 'idle' ELSE phase END, open_calls_count = CASE WHEN $13::integer > 0 AND open_calls_count > $14::integer THEN open_calls_count - $15::integer WHEN $16::integer > 0 THEN 0 ELSE open_calls_count END, last_input_seq = CASE WHEN $17::bigint > last_input_seq THEN $18::bigint ELSE last_input_seq END, updated_at_ms = $19::bigint WHERE workspace_id = $20::text AND session_id = $21::text AND thread_id = $22::text AND applied_seq = $23::bigint";

export const SQL_EPOCH_GUARD_CHECK =
  "UPDATE session_thread_leases SET last_heartbeat_ms = (SELECT CASE WHEN epoch = $1::bigint AND owner_id = $2::text THEN $3::bigint ELSE NULL END) WHERE workspace_id = $4::text AND session_id = $5::text AND thread_id = $6::text";

export const SQL_ADVANCE_HEAD_ON_RUNNER_COMMIT =
  "UPDATE session_threads SET applied_seq = $1::bigint, settled_seq = COALESCE($2::bigint, settled_seq), calls_settled_seq = COALESCE($3::bigint, calls_settled_seq), consumed_input_seq = COALESCE($4::bigint, consumed_input_seq), phase = $5::text, ready_kind = $6::text, wake_at_ms = $7::bigint, open_calls_count = $8::integer, active_turn_id = $9::text, updated_at_ms = $10::bigint WHERE workspace_id = $11::text AND session_id = $12::text AND thread_id = $13::text AND applied_seq = $14::bigint";

export const SQL_SETTLE_THREAD_HEAD =
  "UPDATE session_threads SET settled_seq = applied_seq, calls_settled_seq = applied_seq, consumed_input_seq = CASE WHEN $1::bigint > consumed_input_seq THEN $2::bigint ELSE consumed_input_seq END, active_turn_id = NULL, phase = 'idle', open_calls_count = 0, ready_kind = CASE WHEN last_input_seq > (CASE WHEN $3::bigint > consumed_input_seq THEN $4::bigint ELSE consumed_input_seq END) THEN 'immediate' ELSE 'none' END, wake_at_ms = CASE WHEN last_input_seq > (CASE WHEN $5::bigint > consumed_input_seq THEN $6::bigint ELSE consumed_input_seq END) THEN $7::bigint ELSE NULL END, updated_at_ms = $8::bigint WHERE workspace_id = $9::text AND session_id = $10::text AND thread_id = $11::text AND applied_seq = $12::bigint";

export const SQL_PARK_THREAD_FOR_CALLS =
  "UPDATE session_threads SET consumed_input_seq = CASE WHEN $1::bigint > consumed_input_seq THEN $2::bigint ELSE consumed_input_seq END, phase = 'requires_action', ready_kind = 'none', wake_at_ms = NULL, open_calls_count = $3::integer, active_turn_id = NULL, updated_at_ms = $4::bigint WHERE workspace_id = $5::text AND session_id = $6::text AND thread_id = $7::text AND applied_seq = $8::bigint";

export const SQL_RELEASE_LEASE_ON_SETTLE =
  "UPDATE session_thread_leases SET owner_id = NULL, lease_expires_at_ms = $1::bigint, last_heartbeat_ms = $2::bigint WHERE workspace_id = $3::text AND session_id = $4::text AND thread_id = $5::text AND epoch = $6::bigint AND owner_id = $7::text";

export const SQL_COMMIT_COMPACTION_BASE =
  "UPDATE session_threads SET applied_seq = $1::bigint, base_seq = $2::bigint, settled_seq = CASE WHEN settled_seq = $3::bigint THEN $4::bigint ELSE settled_seq END, calls_settled_seq = CASE WHEN calls_settled_seq = $5::bigint THEN $6::bigint ELSE calls_settled_seq END, updated_at_ms = $7::bigint WHERE workspace_id = $8::text AND session_id = $9::text AND thread_id = $10::text AND applied_seq = $11::bigint AND base_seq = $12::bigint AND open_calls_count = 0 AND $13::bigint > base_seq AND $14::bigint <= settled_seq AND $15::bigint <= calls_settled_seq";

export const SQL_COMMIT_ARCHIVE_WATERMARK =
  "UPDATE session_threads SET archived_seq = $1::bigint, archive_manifest_key = $2::text, updated_at_ms = $3::bigint, phase = CASE WHEN $4::bigint = 1 THEN 'frozen' ELSE phase END WHERE workspace_id = $5::text AND session_id = $6::text AND thread_id = $7::text AND archived_seq = $8::bigint AND open_calls_count = 0 AND $9::bigint > archived_seq AND $10::bigint <= applied_seq AND $11::bigint <= settled_seq AND $12::bigint <= calls_settled_seq AND (($13::bigint = 0 AND $14::bigint <= base_seq) OR ($15::bigint = 1 AND phase = 'idle' AND settled_seq = applied_seq AND calls_settled_seq = applied_seq AND $16::bigint = applied_seq))";

export const SQL_GC_ARCHIVED_EVENTS =
  "DELETE FROM session_events WHERE workspace_id = $1::text AND session_id = $2::text AND thread_id = $3::text AND thread_seq <= COALESCE((SELECT archived_seq FROM session_threads WHERE workspace_id = $4::text AND session_id = $5::text AND thread_id = $6::text), 0)";

export function resolveDbConnection(env = process.env) {
  for (const key of DB_ENV_KEYS) {
    const val = env[key]?.trim();
    if (val) {
      return { envKey: key, connectionString: val };
    }
  }
  return { envKey: null, connectionString: null };
}

let cachedPool = null;
let cachedPoolUrl = null;
let schemaReadyPromise = null;

export function getPool(env = process.env) {
  const { envKey, connectionString } = resolveDbConnection(env);
  if (!connectionString) {
    return { pool: null, envKey: null };
  }
  if (cachedPool && cachedPoolUrl === connectionString) {
    return { pool: cachedPool, envKey };
  }
  const isLocal =
    connectionString.includes("localhost") ||
    connectionString.includes("127.0.0.1") ||
    connectionString.includes("sslmode=disable");
  cachedPool = new Pool({
    connectionString,
    max: 4,
    idleTimeoutMillis: 10_000,
    connectionTimeoutMillis: 10_000,
    ssl: isLocal ? false : { rejectUnauthorized: false },
  });
  cachedPoolUrl = connectionString;
  schemaReadyPromise = null;
  return { pool: cachedPool, envKey };
}

/**
 * Idempotently bootstraps all 16+2 Pure Kernel PostgreSQL tables directly from
 * Ring 1 `openma_wasm.wasm` (`render_v2_kernel_ddl(Postgres)`), once per warm isolate.
 */
export async function ensureSchema(pool) {
  if (!schemaReadyPromise) {
    schemaReadyPromise = (async () => {
      const { parsed } = dispatchWasm({ op: "render_kernel_ddl", dialect: "postgres" });
      if (!parsed.ok || !Array.isArray(parsed.result?.statements)) {
        throw new Error(`Failed to render Postgres kernel DDL from WASM: ${JSON.stringify(parsed)}`);
      }
      const client = await pool.connect();
      try {
        for (const stmt of parsed.result.statements) {
          const trimmed = stmt.trim();
          if (trimmed) {
            await client.query(trimmed);
          }
        }
        // Idempotent additive column upgrades for pre-existing PostgreSQL deployments
        await client.query(
          "ALTER TABLE session_threads ADD COLUMN IF NOT EXISTS archived_seq BIGINT NOT NULL DEFAULT 0",
        );
        await client.query(
          "ALTER TABLE session_threads ADD COLUMN IF NOT EXISTS archive_manifest_key TEXT",
        );
        // Clean up superseded write-amplifying indexes on pre-existing deployments
        await client.query("DROP INDEX IF EXISTS idx_st_ws_ready_wake");
        await client.query("DROP INDEX IF EXISTS idx_st_ws_phase_updated");
        await client.query("DROP INDEX IF EXISTS idx_se_session_time");
      } finally {
        client.release();
      }
      return parsed.result.statements.length;
    })().catch((err) => {
      schemaReadyPromise = null;
      throw err;
    });
  }
  return schemaReadyPromise;
}

export async function withTx(pool, fn) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (err) {
    try {
      await client.query("ROLLBACK");
    } catch {
      // ignore rollback errors on broken connections
    }
    throw err;
  } finally {
    client.release();
  }
}

export function closesOpenCall(eventType) {
  return (
    eventType === "user.custom_tool_result" ||
    eventType === "user.mcp_tool_result" ||
    eventType === "user.env_tool_result" ||
    eventType === "user.tool_confirmation" ||
    eventType === "user.server_tool_result" ||
    eventType === "user.code_step_result"
  );
}

function normalizeHead(row) {
  if (!row) return null;
  return {
    workspace_id: row.workspace_id,
    session_id: row.session_id,
    thread_id: row.thread_id,
    applied_seq: Number(row.applied_seq),
    base_seq: Number(row.base_seq),
    settled_seq: Number(row.settled_seq),
    calls_settled_seq: Number(row.calls_settled_seq),
    last_input_seq: Number(row.last_input_seq),
    consumed_input_seq: Number(row.consumed_input_seq),
    outcome_seq: Number(row.outcome_seq),
    outcome_iteration: Number(row.outcome_iteration),
    interrupt_seq: Number(row.interrupt_seq),
    active_turn_id: row.active_turn_id ?? null,
    phase: row.phase,
    ready_kind: row.ready_kind,
    wake_at_ms: row.wake_at_ms === null || row.wake_at_ms === undefined ? null : Number(row.wake_at_ms),
    open_calls_count: Number(row.open_calls_count),
    archived_seq: Number(row.archived_seq ?? 0),
    archive_manifest_key: row.archive_manifest_key ?? null,
    updated_at_ms: Number(row.updated_at_ms),
  };
}

function normalizeLease(row) {
  if (!row) return null;
  return {
    epoch: Number(row.epoch),
    owner_id: row.owner_id ?? null,
    lease_expires_at_ms: Number(row.lease_expires_at_ms),
    last_heartbeat_ms: Number(row.last_heartbeat_ms),
  };
}

export async function ensureThread(pool, workspaceId, sessionId, threadId, nowMs) {
  await withTx(pool, async (client) => {
    await client.query(
      "INSERT INTO session_threads (workspace_id, session_id, thread_id, applied_seq, base_seq, settled_seq, calls_settled_seq, last_input_seq, consumed_input_seq, outcome_seq, outcome_iteration, interrupt_seq, active_turn_id, phase, ready_kind, wake_at_ms, open_calls_count, archived_seq, archive_manifest_key, updated_at_ms) VALUES ($1, $2, $3, 0, 0, 0, 0, 0, 0, 0, 0, 0, NULL, 'idle', 'none', NULL, 0, 0, NULL, $4) ON CONFLICT (workspace_id, session_id, thread_id) DO NOTHING",
      [workspaceId, sessionId, threadId, nowMs],
    );
    await client.query(
      "INSERT INTO session_thread_leases (workspace_id, session_id, thread_id, epoch, owner_id, lease_expires_at_ms, last_heartbeat_ms) VALUES ($1, $2, $3, 0, NULL, 0, 0) ON CONFLICT (workspace_id, session_id, thread_id) DO NOTHING",
      [workspaceId, sessionId, threadId],
    );
  });
}

export async function readThreadHead(pool, workspaceId, sessionId, threadId) {
  const res = await pool.query(
    "SELECT workspace_id, session_id, thread_id, applied_seq, base_seq, settled_seq, calls_settled_seq, last_input_seq, consumed_input_seq, outcome_seq, outcome_iteration, interrupt_seq, active_turn_id, phase, ready_kind, wake_at_ms, open_calls_count, archived_seq, archive_manifest_key, updated_at_ms FROM session_threads WHERE workspace_id = $1 AND session_id = $2 AND thread_id = $3",
    [workspaceId, sessionId, threadId],
  );
  return normalizeHead(res.rows[0] ?? null);
}

export async function readThreadLease(pool, workspaceId, sessionId, threadId) {
  const res = await pool.query(
    "SELECT epoch, owner_id, lease_expires_at_ms, last_heartbeat_ms FROM session_thread_leases WHERE workspace_id = $1 AND session_id = $2 AND thread_id = $3",
    [workspaceId, sessionId, threadId],
  );
  return normalizeLease(res.rows[0] ?? null);
}

export async function casAppendUserEvents(pool, key, expectedAppliedSeq, events, nowMs) {
  let nextInputSeq = 0;
  let closedCalls = 0;
  const committed = [];

  await withTx(pool, async (client) => {
    for (let i = 0; i < events.length; i += 1) {
      const ev = events[i];
      const seq = expectedAppliedSeq + i + 1;
      if (ev.is_user_input) nextInputSeq = seq;
      if (closesOpenCall(ev.event_type)) closedCalls += 1;

      const encodedPayload = await encodeStoredEventPayloadAsync(ev.payload ?? {});
      await client.query(SQL_INSERT_EVENT, [
        key.workspaceId,
        key.sessionId,
        key.threadId,
        seq,
        ev.event_id,
        ev.event_type,
        ev.dedupe_key ?? null,
        encodedPayload,
        ev.created_at_ms,
      ]);
      committed.push({
        workspace_id: key.workspaceId,
        session_id: key.sessionId,
        thread_id: key.threadId,
        thread_seq: seq,
        event_id: ev.event_id,
        event_type: ev.event_type,
        dedupe_key: ev.dedupe_key ?? null,
        payload: ev.payload ?? {},
        created_at_ms: ev.created_at_ms,
      });
    }

    const nextApplied = expectedAppliedSeq + events.length;
    const upd = await client.query(SQL_ADVANCE_HEAD_ON_USER_APPEND, [
      nextApplied,
      closedCalls,
      closedCalls,
      nextInputSeq,
      nextInputSeq,
      closedCalls,
      closedCalls,
      nextInputSeq,
      nextInputSeq,
      nowMs,
      closedCalls,
      closedCalls,
      closedCalls,
      closedCalls,
      closedCalls,
      closedCalls,
      nextInputSeq,
      nextInputSeq,
      nowMs,
      key.workspaceId,
      key.sessionId,
      key.threadId,
      expectedAppliedSeq,
    ]);
    if (!upd.rowCount) {
      throw new Error("CAS_CONFLICT: session_threads.applied_seq moved concurrently");
    }
  });

  const head = await readThreadHead(pool, key.workspaceId, key.sessionId, key.threadId);
  return { head, events: committed };
}

export async function casAcquireLease(pool, key, expectedEpoch, ownerId, nowMs, ttlMs) {
  const res = await pool.query(SQL_ACQUIRE_LEASE, [
    ownerId,
    nowMs + ttlMs,
    nowMs,
    key.workspaceId,
    key.sessionId,
    key.threadId,
    expectedEpoch,
    nowMs,
  ]);
  if (!res.rowCount) {
    return null;
  }
  return {
    owner_id: ownerId,
    epoch: expectedEpoch + 1,
    lease_expires_at_ms: nowMs + ttlMs,
  };
}

export async function casReleaseLease(pool, key, ownerId, epoch, nowMs) {
  const res = await pool.query(SQL_RELEASE_LEASE_ON_SETTLE, [
    nowMs,
    nowMs,
    key.workspaceId,
    key.sessionId,
    key.threadId,
    epoch,
    ownerId,
  ]);
  return Boolean(res.rowCount);
}

export async function casCommitRunnerEvents(pool, key, ownerId, epoch, events, patch) {
  const committed = [];

  await withTx(pool, async (client) => {
    const guard = await client.query(SQL_EPOCH_GUARD_CHECK, [
      epoch,
      ownerId,
      patch.nowMs,
      key.workspaceId,
      key.sessionId,
      key.threadId,
    ]);
    if (!guard.rowCount) {
      throw new Error("LEASE_MISSING: session_thread_leases row not found");
    }

    for (let i = 0; i < events.length; i += 1) {
      const ev = events[i];
      const seq = patch.expectedAppliedSeq + i + 1;
      const encodedPayload = await encodeStoredEventPayloadAsync(ev.payload ?? {});
      await client.query(SQL_INSERT_EVENT, [
        key.workspaceId,
        key.sessionId,
        key.threadId,
        seq,
        ev.event_id,
        ev.event_type,
        ev.dedupe_key ?? null,
        encodedPayload,
        ev.created_at_ms,
      ]);
      committed.push({
        workspace_id: key.workspaceId,
        session_id: key.sessionId,
        thread_id: key.threadId,
        thread_seq: seq,
        event_id: ev.event_id,
        event_type: ev.event_type,
        dedupe_key: ev.dedupe_key ?? null,
        payload: ev.payload ?? {},
        created_at_ms: ev.created_at_ms,
      });
    }

    const nextApplied = patch.expectedAppliedSeq + events.length;
    const upd = await client.query(SQL_ADVANCE_HEAD_ON_RUNNER_COMMIT, [
      nextApplied,
      patch.nextSettledSeq ?? null,
      patch.nextCallsSettledSeq ?? null,
      patch.nextConsumedInputSeq ?? null,
      patch.nextPhase,
      patch.nextReadyKind,
      patch.nextWakeAtMs ?? null,
      patch.nextOpenCallsCount ?? 0,
      patch.nextActiveTurnId ?? null,
      patch.nowMs,
      key.workspaceId,
      key.sessionId,
      key.threadId,
      patch.expectedAppliedSeq,
    ]);
    if (!upd.rowCount) {
      throw new Error("CAS_CONFLICT: runner commit expected_applied_seq mismatch");
    }
  });

  const head = await readThreadHead(pool, key.workspaceId, key.sessionId, key.threadId);
  return { head, events: committed };
}

export async function casSettleThread(
  pool,
  key,
  ownerId,
  epoch,
  expectedAppliedSeq,
  consumedInputSeq,
  nowMs,
) {
  await withTx(pool, async (client) => {
    await client.query(SQL_EPOCH_GUARD_CHECK, [
      epoch,
      ownerId,
      nowMs,
      key.workspaceId,
      key.sessionId,
      key.threadId,
    ]);
    const upd = await client.query(SQL_SETTLE_THREAD_HEAD, [
      consumedInputSeq,
      consumedInputSeq,
      consumedInputSeq,
      consumedInputSeq,
      consumedInputSeq,
      consumedInputSeq,
      nowMs,
      nowMs,
      key.workspaceId,
      key.sessionId,
      key.threadId,
      expectedAppliedSeq,
    ]);
    if (!upd.rowCount) {
      throw new Error("CAS_CONFLICT: settle expected_applied_seq mismatch");
    }
    await client.query(SQL_RELEASE_LEASE_ON_SETTLE, [
      nowMs,
      nowMs,
      key.workspaceId,
      key.sessionId,
      key.threadId,
      epoch,
      ownerId,
    ]);
  });
  return readThreadHead(pool, key.workspaceId, key.sessionId, key.threadId);
}

export async function casParkThreadForCalls(
  pool,
  key,
  ownerId,
  epoch,
  expectedAppliedSeq,
  consumedInputSeq,
  openCallsCount,
  nowMs,
) {
  const calls = Math.max(1, openCallsCount);
  await withTx(pool, async (client) => {
    await client.query(SQL_EPOCH_GUARD_CHECK, [
      epoch,
      ownerId,
      nowMs,
      key.workspaceId,
      key.sessionId,
      key.threadId,
    ]);
    const upd = await client.query(SQL_PARK_THREAD_FOR_CALLS, [
      consumedInputSeq,
      consumedInputSeq,
      calls,
      nowMs,
      key.workspaceId,
      key.sessionId,
      key.threadId,
      expectedAppliedSeq,
    ]);
    if (!upd.rowCount) {
      throw new Error("CAS_CONFLICT: park expected_applied_seq mismatch");
    }
    await client.query(SQL_RELEASE_LEASE_ON_SETTLE, [
      nowMs,
      nowMs,
      key.workspaceId,
      key.sessionId,
      key.threadId,
      epoch,
      ownerId,
    ]);
  });
  return readThreadHead(pool, key.workspaceId, key.sessionId, key.threadId);
}

export async function casCommitCompactionBase(
  pool,
  key,
  ownerId,
  epoch,
  expectedAppliedSeq,
  expectedBaseSeq,
  nextBaseSeq,
  summaryEvent,
  nowMs,
) {
  const nextApplied = expectedAppliedSeq + 1;
  await withTx(pool, async (client) => {
    await client.query(SQL_EPOCH_GUARD_CHECK, [
      epoch,
      ownerId,
      nowMs,
      key.workspaceId,
      key.sessionId,
      key.threadId,
    ]);
    const encodedSummaryPayload = await encodeStoredEventPayloadAsync(summaryEvent.payload ?? {});
    await client.query(SQL_INSERT_EVENT, [
      key.workspaceId,
      key.sessionId,
      key.threadId,
      nextApplied,
      summaryEvent.event_id,
      summaryEvent.event_type,
      summaryEvent.dedupe_key ?? null,
      encodedSummaryPayload,
      summaryEvent.created_at_ms,
    ]);
    const upd = await client.query(SQL_COMMIT_COMPACTION_BASE, [
      nextApplied,
      nextBaseSeq,
      expectedAppliedSeq,
      nextApplied,
      expectedAppliedSeq,
      nextApplied,
      nowMs,
      key.workspaceId,
      key.sessionId,
      key.threadId,
      expectedAppliedSeq,
      expectedBaseSeq,
      nextBaseSeq,
      nextBaseSeq,
      nextBaseSeq,
    ]);
    if (!upd.rowCount) {
      throw new Error("CAS_CONFLICT: compaction guard rejected stale base_seq or open calls");
    }
  });
  return readThreadHead(pool, key.workspaceId, key.sessionId, key.threadId);
}

export async function casCommitArchiveWatermark(
  pool,
  key,
  expectedArchivedSeq,
  nextArchivedSeq,
  manifestKey,
  allowDormantFreeze,
  nowMs,
) {
  const freezeFlag = allowDormantFreeze ? 1 : 0;
  const upd = await pool.query(SQL_COMMIT_ARCHIVE_WATERMARK, [
    nextArchivedSeq,
    manifestKey,
    nowMs,
    freezeFlag,
    key.workspaceId,
    key.sessionId,
    key.threadId,
    expectedArchivedSeq,
    nextArchivedSeq,
    nextArchivedSeq,
    nextArchivedSeq,
    nextArchivedSeq,
    freezeFlag,
    nextArchivedSeq,
    freezeFlag,
    nextArchivedSeq,
  ]);
  if (!upd.rowCount) {
    throw new Error("CAS_CONFLICT: archive watermark guard rejected");
  }
  return readThreadHead(pool, key.workspaceId, key.sessionId, key.threadId);
}

export async function gcArchivedEvents(pool, key) {
  const res = await pool.query(SQL_GC_ARCHIVED_EVENTS, [
    key.workspaceId,
    key.sessionId,
    key.threadId,
    key.workspaceId,
    key.sessionId,
    key.threadId,
  ]);
  return res.rowCount ?? 0;
}
