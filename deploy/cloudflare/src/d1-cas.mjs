/**
 * Exact 6 lock-free SQL CAS primitives for Cloudflare D1 (`env.DB.batch()`),
 * matching `crates/openma-storage/src/cas_sql.rs` and `crates/openma-storage/src/d1.rs`.
 *
 * Iron rules:
 *  - Zero `FOR UPDATE`, zero `changes()` overflow hacks, zero foreign keys.
 *  - Physical surrogate `pk` is NEVER referenced in any query, ordering, or cursor.
 *  - Stale epoch trips the NOT NULL subquery guard and rolls back the entire D1 batch.
 */

import { encodeStoredEventPayloadAsync } from "./blob-port.mjs";

export const SQL_ACQUIRE_LEASE =
  "UPDATE session_thread_leases SET epoch = epoch + 1, owner_id = ?, lease_expires_at_ms = ?, last_heartbeat_ms = ? WHERE workspace_id = ? AND session_id = ? AND thread_id = ? AND epoch = ? AND (owner_id IS NULL OR lease_expires_at_ms <= ?)";

export const SQL_INSERT_EVENT =
  "INSERT INTO session_events (workspace_id, session_id, thread_id, thread_seq, event_id, event_type, dedupe_key, payload_json, created_at_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)";

export const SQL_ADVANCE_HEAD_ON_USER_APPEND =
  "UPDATE session_threads SET applied_seq = ?, ready_kind = CASE WHEN (phase = 'requires_action' AND ? > 0 AND open_calls_count <= ?) OR (phase IN ('idle', 'frozen') AND (CASE WHEN ? > last_input_seq THEN ? ELSE last_input_seq END) > consumed_input_seq) THEN 'immediate' ELSE ready_kind END, wake_at_ms = CASE WHEN (phase = 'requires_action' AND ? > 0 AND open_calls_count <= ?) OR (phase IN ('idle', 'frozen') AND (CASE WHEN ? > last_input_seq THEN ? ELSE last_input_seq END) > consumed_input_seq) THEN ? ELSE wake_at_ms END, phase = CASE WHEN (phase = 'requires_action' AND ? > 0 AND open_calls_count <= ?) OR phase = 'frozen' THEN 'idle' ELSE phase END, open_calls_count = CASE WHEN ? > 0 AND open_calls_count > ? THEN open_calls_count - ? WHEN ? > 0 THEN 0 ELSE open_calls_count END, last_input_seq = CASE WHEN ? > last_input_seq THEN ? ELSE last_input_seq END, updated_at_ms = ? WHERE workspace_id = ? AND session_id = ? AND thread_id = ? AND applied_seq = ?";

export const SQL_EPOCH_GUARD_CHECK =
  "UPDATE session_thread_leases SET last_heartbeat_ms = (SELECT CASE WHEN epoch = ? AND owner_id = ? THEN ? ELSE NULL END) WHERE workspace_id = ? AND session_id = ? AND thread_id = ?";

export const SQL_ADVANCE_HEAD_ON_RUNNER_COMMIT =
  "UPDATE session_threads SET applied_seq = ?, settled_seq = COALESCE(?, settled_seq), calls_settled_seq = COALESCE(?, calls_settled_seq), consumed_input_seq = COALESCE(?, consumed_input_seq), phase = ?, ready_kind = ?, wake_at_ms = ?, open_calls_count = ?, active_turn_id = ?, updated_at_ms = ? WHERE workspace_id = ? AND session_id = ? AND thread_id = ? AND applied_seq = ?";

export const SQL_SETTLE_THREAD_HEAD =
  "UPDATE session_threads SET settled_seq = applied_seq, calls_settled_seq = applied_seq, consumed_input_seq = CASE WHEN ? > consumed_input_seq THEN ? ELSE consumed_input_seq END, active_turn_id = NULL, phase = 'idle', open_calls_count = 0, ready_kind = CASE WHEN last_input_seq > (CASE WHEN ? > consumed_input_seq THEN ? ELSE consumed_input_seq END) THEN 'immediate' ELSE 'none' END, wake_at_ms = CASE WHEN last_input_seq > (CASE WHEN ? > consumed_input_seq THEN ? ELSE consumed_input_seq END) THEN ? ELSE NULL END, updated_at_ms = ? WHERE workspace_id = ? AND session_id = ? AND thread_id = ? AND applied_seq = ?";

export const SQL_PARK_THREAD_FOR_CALLS =
  "UPDATE session_threads SET consumed_input_seq = CASE WHEN ? > consumed_input_seq THEN ? ELSE consumed_input_seq END, phase = 'requires_action', ready_kind = 'none', wake_at_ms = NULL, open_calls_count = ?, active_turn_id = NULL, updated_at_ms = ? WHERE workspace_id = ? AND session_id = ? AND thread_id = ? AND applied_seq = ?";

export const SQL_RELEASE_LEASE_ON_SETTLE =
  "UPDATE session_thread_leases SET owner_id = NULL, lease_expires_at_ms = ?, last_heartbeat_ms = ? WHERE workspace_id = ? AND session_id = ? AND thread_id = ? AND epoch = ? AND owner_id = ?";

export const SQL_COMMIT_COMPACTION_BASE =
  "UPDATE session_threads SET applied_seq = ?, base_seq = ?, settled_seq = CASE WHEN settled_seq = ? THEN ? ELSE settled_seq END, calls_settled_seq = CASE WHEN calls_settled_seq = ? THEN ? ELSE calls_settled_seq END, updated_at_ms = ? WHERE workspace_id = ? AND session_id = ? AND thread_id = ? AND applied_seq = ? AND base_seq = ? AND open_calls_count = 0 AND ? > base_seq AND ? <= settled_seq AND ? <= calls_settled_seq";

export const SQL_COMMIT_ARCHIVE_WATERMARK =
  "UPDATE session_threads SET archived_seq = ?, archive_manifest_key = ?, updated_at_ms = ?, phase = CASE WHEN ? = 1 THEN 'frozen' ELSE phase END WHERE workspace_id = ? AND session_id = ? AND thread_id = ? AND archived_seq = ? AND open_calls_count = 0 AND ? > archived_seq AND ? <= applied_seq AND ? <= settled_seq AND ? <= calls_settled_seq AND ((? = 0 AND ? <= base_seq) OR (? = 1 AND phase = 'idle' AND settled_seq = applied_seq AND calls_settled_seq = applied_seq AND ? = applied_seq))";

export const SQL_GC_ARCHIVED_EVENTS =
  "DELETE FROM session_events WHERE workspace_id = ? AND session_id = ? AND thread_id = ? AND thread_seq <= COALESCE((SELECT archived_seq FROM session_threads WHERE workspace_id = ? AND session_id = ? AND thread_id = ?), 0)";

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

export async function ensureThread(db, workspaceId, sessionId, threadId, nowMs) {
  await db.batch([
    db
      .prepare(
        "INSERT OR IGNORE INTO session_threads (workspace_id, session_id, thread_id, applied_seq, base_seq, settled_seq, calls_settled_seq, last_input_seq, consumed_input_seq, outcome_seq, outcome_iteration, interrupt_seq, active_turn_id, phase, ready_kind, wake_at_ms, open_calls_count, archived_seq, archive_manifest_key, updated_at_ms) VALUES (?, ?, ?, 0, 0, 0, 0, 0, 0, 0, 0, 0, NULL, 'idle', 'none', NULL, 0, 0, NULL, ?)",
      )
      .bind(workspaceId, sessionId, threadId, nowMs),
    db
      .prepare(
        "INSERT OR IGNORE INTO session_thread_leases (workspace_id, session_id, thread_id, epoch, owner_id, lease_expires_at_ms, last_heartbeat_ms) VALUES (?, ?, ?, 0, NULL, 0, 0)",
      )
      .bind(workspaceId, sessionId, threadId),
  ]);
}

export async function readThreadHead(db, workspaceId, sessionId, threadId) {
  const row = await db
    .prepare(
      "SELECT workspace_id, session_id, thread_id, applied_seq, base_seq, settled_seq, calls_settled_seq, last_input_seq, consumed_input_seq, outcome_seq, outcome_iteration, interrupt_seq, active_turn_id, phase, ready_kind, wake_at_ms, open_calls_count, archived_seq, archive_manifest_key, updated_at_ms FROM session_threads WHERE workspace_id = ? AND session_id = ? AND thread_id = ?",
    )
    .bind(workspaceId, sessionId, threadId)
    .first();
  return row ?? null;
}

export async function readThreadLease(db, workspaceId, sessionId, threadId) {
  const row = await db
    .prepare(
      "SELECT epoch, owner_id, lease_expires_at_ms, last_heartbeat_ms FROM session_thread_leases WHERE workspace_id = ? AND session_id = ? AND thread_id = ?",
    )
    .bind(workspaceId, sessionId, threadId)
    .first();
  return row ?? null;
}

export async function casAppendUserEvents(db, key, expectedAppliedSeq, events, nowMs) {
  let nextInputSeq = 0;
  let closedCalls = 0;
  const stmts = [];
  const committed = [];

  for (let i = 0; i < events.length; i += 1) {
    const ev = events[i];
    const seq = expectedAppliedSeq + i + 1;
    if (ev.is_user_input) nextInputSeq = seq;
    if (closesOpenCall(ev.event_type)) closedCalls += 1;

    const encodedPayload = await encodeStoredEventPayloadAsync(ev.payload ?? {});
    stmts.push(
      db
        .prepare(SQL_INSERT_EVENT)
        .bind(
          key.workspaceId,
          key.sessionId,
          key.threadId,
          seq,
          ev.event_id,
          ev.event_type,
          ev.dedupe_key ?? null,
          encodedPayload,
          ev.created_at_ms,
        ),
    );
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
  stmts.push(
    db
      .prepare(SQL_ADVANCE_HEAD_ON_USER_APPEND)
      .bind(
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
      ),
  );

  const results = await db.batch(stmts);
  const headUpdate = results[results.length - 1];
  if (!headUpdate?.meta?.changes) {
    throw new Error("CAS_CONFLICT: session_threads.applied_seq moved concurrently");
  }
  const head = await readThreadHead(db, key.workspaceId, key.sessionId, key.threadId);
  return { head, events: committed };
}

export async function casAcquireLease(db, key, expectedEpoch, ownerId, nowMs, ttlMs) {
  const res = await db
    .prepare(SQL_ACQUIRE_LEASE)
    .bind(
      ownerId,
      nowMs + ttlMs,
      nowMs,
      key.workspaceId,
      key.sessionId,
      key.threadId,
      expectedEpoch,
      nowMs,
    )
    .run();
  if (!res?.meta?.changes) {
    return null;
  }
  return {
    owner_id: ownerId,
    epoch: expectedEpoch + 1,
    lease_expires_at_ms: nowMs + ttlMs,
  };
}

export async function casReleaseLease(db, key, ownerId, epoch, nowMs) {
  const res = await db
    .prepare(SQL_RELEASE_LEASE_ON_SETTLE)
    .bind(nowMs, nowMs, key.workspaceId, key.sessionId, key.threadId, epoch, ownerId)
    .run();
  return Boolean(res?.meta?.changes);
}

export async function casCommitRunnerEvents(db, key, ownerId, epoch, events, patch) {
  const stmts = [
    db
      .prepare(SQL_EPOCH_GUARD_CHECK)
      .bind(epoch, ownerId, patch.nowMs, key.workspaceId, key.sessionId, key.threadId),
  ];
  const committed = [];

  for (let i = 0; i < events.length; i += 1) {
    const ev = events[i];
    const seq = patch.expectedAppliedSeq + i + 1;
    const encodedPayload = await encodeStoredEventPayloadAsync(ev.payload ?? {});
    stmts.push(
      db
        .prepare(SQL_INSERT_EVENT)
        .bind(
          key.workspaceId,
          key.sessionId,
          key.threadId,
          seq,
          ev.event_id,
          ev.event_type,
          ev.dedupe_key ?? null,
          encodedPayload,
          ev.created_at_ms,
        ),
    );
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
  stmts.push(
    db
      .prepare(SQL_ADVANCE_HEAD_ON_RUNNER_COMMIT)
      .bind(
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
      ),
  );

  const results = await db.batch(stmts);
  const headUpdate = results[results.length - 1];
  if (!headUpdate?.meta?.changes) {
    throw new Error("CAS_CONFLICT: runner commit expected_applied_seq mismatch");
  }
  const head = await readThreadHead(db, key.workspaceId, key.sessionId, key.threadId);
  return { head, events: committed };
}

export async function casSettleThread(
  db,
  key,
  ownerId,
  epoch,
  expectedAppliedSeq,
  consumedInputSeq,
  nowMs,
) {
  const results = await db.batch([
    db
      .prepare(SQL_EPOCH_GUARD_CHECK)
      .bind(epoch, ownerId, nowMs, key.workspaceId, key.sessionId, key.threadId),
    db
      .prepare(SQL_SETTLE_THREAD_HEAD)
      .bind(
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
      ),
    db
      .prepare(SQL_RELEASE_LEASE_ON_SETTLE)
      .bind(nowMs, nowMs, key.workspaceId, key.sessionId, key.threadId, epoch, ownerId),
  ]);
  if (!results?.[1]?.meta?.changes) {
    throw new Error("CAS_CONFLICT: settle expected_applied_seq mismatch");
  }
  return readThreadHead(db, key.workspaceId, key.sessionId, key.threadId);
}

export async function casParkThreadForCalls(
  db,
  key,
  ownerId,
  epoch,
  expectedAppliedSeq,
  consumedInputSeq,
  openCallsCount,
  nowMs,
) {
  const calls = Math.max(1, openCallsCount);
  const results = await db.batch([
    db
      .prepare(SQL_EPOCH_GUARD_CHECK)
      .bind(epoch, ownerId, nowMs, key.workspaceId, key.sessionId, key.threadId),
    db
      .prepare(SQL_PARK_THREAD_FOR_CALLS)
      .bind(
        consumedInputSeq,
        consumedInputSeq,
        calls,
        nowMs,
        key.workspaceId,
        key.sessionId,
        key.threadId,
        expectedAppliedSeq,
      ),
    db
      .prepare(SQL_RELEASE_LEASE_ON_SETTLE)
      .bind(nowMs, nowMs, key.workspaceId, key.sessionId, key.threadId, epoch, ownerId),
  ]);
  if (!results?.[1]?.meta?.changes) {
    throw new Error("CAS_CONFLICT: park expected_applied_seq mismatch");
  }
  return readThreadHead(db, key.workspaceId, key.sessionId, key.threadId);
}

export async function casCommitCompactionBase(
  db,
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
  const encodedSummaryPayload = await encodeStoredEventPayloadAsync(summaryEvent.payload ?? {});
  const results = await db.batch([
    db
      .prepare(SQL_EPOCH_GUARD_CHECK)
      .bind(epoch, ownerId, nowMs, key.workspaceId, key.sessionId, key.threadId),
    db
      .prepare(SQL_INSERT_EVENT)
      .bind(
        key.workspaceId,
        key.sessionId,
        key.threadId,
        nextApplied,
        summaryEvent.event_id,
        summaryEvent.event_type,
        summaryEvent.dedupe_key ?? null,
        encodedSummaryPayload,
        summaryEvent.created_at_ms,
      ),
    db
      .prepare(SQL_COMMIT_COMPACTION_BASE)
      .bind(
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
      ),
  ]);
  if (!results?.[2]?.meta?.changes) {
    throw new Error("CAS_CONFLICT: compaction guard rejected stale base_seq or open calls");
  }
  return readThreadHead(db, key.workspaceId, key.sessionId, key.threadId);
}

export async function casCommitArchiveWatermark(
  db,
  key,
  expectedArchivedSeq,
  nextArchivedSeq,
  manifestKey,
  allowDormantFreeze,
  nowMs,
) {
  const freezeFlag = allowDormantFreeze ? 1 : 0;
  const res = await db
    .prepare(SQL_COMMIT_ARCHIVE_WATERMARK)
    .bind(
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
    )
    .run();
  if (!res?.meta?.changes) {
    throw new Error("CAS_CONFLICT: archive watermark guard rejected");
  }
  return readThreadHead(db, key.workspaceId, key.sessionId, key.threadId);
}

export async function gcArchivedEvents(db, key) {
  const res = await db
    .prepare(SQL_GC_ARCHIVED_EVENTS)
    .bind(
      key.workspaceId,
      key.sessionId,
      key.threadId,
      key.workspaceId,
      key.sessionId,
      key.threadId,
    )
    .run();
  return res?.meta?.changes ?? 0;
}
