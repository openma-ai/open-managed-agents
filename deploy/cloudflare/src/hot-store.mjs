/**
 * ADR 0019 Cloudflare Hot EventLog Storage Router:
 *  - `session_do_sqlite_shard` (default whenever `env.SESSION_DO` is bound):
 *    routes all 3 high-frequency hot tables (`session_events`, `session_threads`,
 *    `session_thread_leases`) into per-session `SessionDO` SQLite shards
 *    (`1 Session = 1 Independent 10GB SQLite Database`, linear write scaling, zero D1 write bottleneck!).
 *    Global D1 (`env.DB`) stores ONLY low-frequency control-plane metadata (`agents`, `sessions`, `bonds`, `usage_events`).
 *  - `d1_global` (fallback when `env.SESSION_DO` is unbound or `OPENMA_CF_HOT_STORE=d1`):
 *    executes identical `d1-cas.mjs` queries against global `env.DB`.
 */

import { decodeStoredEventPayload } from "./blob-port.mjs";
import {
  casAcquireLease,
  casAppendUserEvents,
  casCommitArchiveWatermark,
  casCommitCompactionBase,
  casCommitRunnerEvents,
  casParkThreadForCalls,
  casReleaseLease,
  casSettleThread,
  ensureThread,
  gcArchivedEvents,
  readThreadHead,
  readThreadLease,
} from "./d1-cas.mjs";

export function resolveHotStoreMode(env = {}) {
  const explicit = String(env.OPENMA_CF_HOT_STORE || "").trim().toLowerCase();
  if (explicit === "d1" || explicit === "d1_global" || explicit === "global") {
    return "d1_global";
  }
  if (explicit === "session_do" || explicit === "do" || explicit === "session_do_sqlite_shard") {
    return env.SESSION_DO ? "session_do_sqlite_shard" : "d1_global";
  }
  return env.SESSION_DO ? "session_do_sqlite_shard" : "d1_global";
}

function parseRow(row) {
  let payload = {};
  try {
    payload = decodeStoredEventPayload(row.payload_json);
  } catch {
    payload = { raw: row.payload_json };
  }
  return {
    workspace_id: row.workspace_id,
    session_id: row.session_id,
    thread_id: row.thread_id,
    thread_seq: Number(row.thread_seq),
    event_id: row.event_id,
    event_type: row.event_type,
    dedupe_key: row.dedupe_key ?? null,
    payload,
    created_at_ms: Number(row.created_at_ms),
  };
}

/**
 * Runs the full adversarial 6-CAS + Cold Hibernation + Archive/GC verification suite
 * against any D1-compatible DB handle (global D1 OR per-session `SessionDO` SQLite!).
 */
export async function runAdversarialCasSelfTest(db, workspaceId, sessionId, nextId) {
  const t0 = performance.now();
  const now = Date.now();
  const key = { workspaceId, sessionId, threadId: "main" };
  await ensureThread(db, key.workspaceId, key.sessionId, key.threadId, now);

  await casAppendUserEvents(
    db,
    key,
    0,
    [
      {
        event_id: nextId("sevt"),
        event_type: "user.message",
        dedupe_key: `dedupe_${sessionId}`,
        payload: { text: "cas test" },
        is_user_input: true,
        created_at_ms: now,
      },
    ],
    now,
  );

  let duplicateRejected = false;
  try {
    await casAppendUserEvents(
      db,
      key,
      1,
      [
        {
          event_id: nextId("sevt"),
          event_type: "user.message",
          dedupe_key: `dedupe_${sessionId}`,
          payload: { text: "duplicate" },
          is_user_input: true,
          created_at_ms: now + 1,
        },
      ],
      now + 1,
    );
  } catch {
    duplicateRejected = true;
  }

  const lease = await casAcquireLease(db, key, 0, "worker_live", now + 2, 30_000);
  let staleEpochRejected = false;
  try {
    await casCommitRunnerEvents(
      db,
      key,
      "worker_stale",
      0,
      [
        {
          event_id: nextId("sevt"),
          event_type: "agent.message",
          payload: { text: "zombie write must rollback" },
          created_at_ms: now + 3,
        },
      ],
      {
        expectedAppliedSeq: 1,
        nextPhase: "running",
        nextReadyKind: "none",
        nowMs: now + 3,
      },
    );
  } catch {
    staleEpochRejected = true;
  }

  const countAfterRollback = await db
    .prepare("SELECT COUNT(*) AS cnt FROM session_events WHERE workspace_id = ? AND session_id = ?")
    .bind(key.workspaceId, key.sessionId)
    .first();

  const parked = await casParkThreadForCalls(
    db,
    key,
    "worker_live",
    lease.epoch,
    1,
    1,
    1,
    now + 4,
  );
  const leaseAfterPark = await readThreadLease(db, key.workspaceId, key.sessionId, key.threadId);

  const woken = await casAppendUserEvents(
    db,
    key,
    1,
    [
      {
        event_id: nextId("sevt"),
        event_type: "user.mcp_tool_result",
        payload: { call_id: "call_1", output: { ok: true } },
        is_user_input: false,
        created_at_ms: now + 5,
      },
    ],
    now + 5,
  );

  // Settle and verify Archive Watermark + Physical GC (`INV-S14`)
  const lease2 = await casAcquireLease(db, key, lease.epoch, "worker_live", now + 6, 30_000);
  const settled = await casSettleThread(db, key, "worker_live", lease2.epoch, 2, 2, now + 7);
  const frozen = await casCommitArchiveWatermark(
    db,
    key,
    0,
    Number(settled.applied_seq),
    `events/${workspaceId}/${sessionId}/main/manifest-2.json`,
    true,
    now + 8,
  );
  const gcDeleted = await gcArchivedEvents(db, key);
  const remainingAfterGc = await db
    .prepare("SELECT COUNT(*) AS cnt FROM session_events WHERE workspace_id = ? AND session_id = ?")
    .bind(key.workspaceId, key.sessionId)
    .first();

  return {
    ok:
      duplicateRejected &&
      staleEpochRejected &&
      Number(countAfterRollback?.cnt) === 1 &&
      parked.phase === "requires_action" &&
      leaseAfterPark.owner_id === null &&
      woken.head.phase === "idle" &&
      woken.head.ready_kind === "immediate" &&
      frozen.phase === "frozen" &&
      Number(frozen.archived_seq) === 2 &&
      gcDeleted === 2 &&
      Number(remainingAfterGc?.cnt) === 0,
    duplicate_rejected: duplicateRejected,
    stale_epoch_rejected: staleEpochRejected,
    rows_after_stale_rollback: Number(countAfterRollback?.cnt),
    parked_phase: parked.phase,
    lease_released_on_park: leaseAfterPark.owner_id === null,
    woken_phase: woken.head.phase,
    woken_ready_kind: woken.head.ready_kind,
    archived_seq_after_freeze: Number(frozen.archived_seq),
    gc_deleted_rows: gcDeleted,
    hot_rows_after_freeze_gc: Number(remainingAfterGc?.cnt),
    elapsed_ms: Number((performance.now() - t0).toFixed(2)),
  };
}

/**
 * Returns a session-scoped hot-table store backed by either:
 *  - `SessionDO` per-session SQLite shard (`1 Session = 1 Independent 10GB SQLite Shard`), OR
 *  - Global D1 (`env.DB`) when `SESSION_DO` is unbound or `OPENMA_CF_HOT_STORE=d1`.
 */
export function createSessionHotStore(env, workspaceId, sessionId) {
  const mode = resolveHotStoreMode(env);

  if (mode === "session_do_sqlite_shard") {
    const doId = env.SESSION_DO.idFromName(`${workspaceId}:${sessionId}`);
    const stub = env.SESSION_DO.get(doId);

    async function rpc(pathname, payload) {
      const resp = await stub.fetch(`https://session-do${pathname}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          workspace_id: workspaceId,
          session_id: sessionId,
          ...payload,
        }),
      });
      const json = await resp.json();
      if (!resp.ok) {
        const err = new Error(json?.error?.message || `SessionDO ${pathname} failed (${resp.status})`);
        err.status = resp.status;
        err.code = json?.error?.code || "do_rpc_error";
        throw err;
      }
      return json;
    }

    return {
      mode,
      ensureThread: (threadId, nowMs) => rpc("/shard/ensure-thread", { thread_id: threadId, now_ms: nowMs }),
      readThreadHead: async (threadId) => (await rpc("/shard/read-head", { thread_id: threadId })).head,
      readThreadLease: async (threadId) => (await rpc("/shard/read-head", { thread_id: threadId })).lease,
      readThreadHeadAndLease: (threadId) => rpc("/shard/read-head", { thread_id: threadId }),
      listSessionHeads: async () => (await rpc("/shard/list-session-heads", {})).heads,
      readSessionHotSnapshot: (watermarks = {}, limit = 2000, threadId = null) =>
        rpc("/shard/read-session-snapshot", {
          watermarks,
          limit,
          thread_id: threadId,
        }),
      listThreadEvents: async (threadId, afterSeq, limit = 2000) =>
        (await rpc("/shard/list-thread-events", { thread_id: threadId, after_seq: afterSeq, limit })).events,
      appendUserEvents: (threadId, events, nowMs, reason = "user_events_ingress") =>
        rpc("/shard/append-user-events", { thread_id: threadId, events, now_ms: nowMs, reason }),
      acquireLease: async (threadId, expectedEpoch, ownerId, nowMs, ttlMs) =>
        (
          await rpc("/shard/acquire-lease", {
            thread_id: threadId,
            expected_epoch: expectedEpoch,
            owner_id: ownerId,
            now_ms: nowMs,
            ttl_ms: ttlMs,
          })
        ).lease,
      releaseLease: async (threadId, ownerId, epoch, nowMs) =>
        (
          await rpc("/shard/release-lease", {
            thread_id: threadId,
            owner_id: ownerId,
            epoch,
            now_ms: nowMs,
          })
        ).released,
      commitRunnerEvents: (threadId, ownerId, epoch, events, patch) =>
        rpc("/shard/commit-runner-events", {
          thread_id: threadId,
          owner_id: ownerId,
          epoch,
          events,
          patch,
        }),
      settleThread: async (threadId, ownerId, epoch, expectedAppliedSeq, consumedInputSeq, nowMs) =>
        (
          await rpc("/shard/settle-thread", {
            thread_id: threadId,
            owner_id: ownerId,
            epoch,
            expected_applied_seq: expectedAppliedSeq,
            consumed_input_seq: consumedInputSeq,
            now_ms: nowMs,
          })
        ).head,
      parkThreadForCalls: async (
        threadId,
        ownerId,
        epoch,
        expectedAppliedSeq,
        consumedInputSeq,
        openCallsCount,
        nowMs,
      ) =>
        (
          await rpc("/shard/park-thread", {
            thread_id: threadId,
            owner_id: ownerId,
            epoch,
            expected_applied_seq: expectedAppliedSeq,
            consumed_input_seq: consumedInputSeq,
            open_calls_count: openCallsCount,
            now_ms: nowMs,
          })
        ).head,
      commitCompactionBase: async (
        threadId,
        ownerId,
        epoch,
        expectedAppliedSeq,
        expectedBaseSeq,
        nextBaseSeq,
        summaryEvent,
        nowMs,
      ) =>
        (
          await rpc("/shard/commit-compaction", {
            thread_id: threadId,
            owner_id: ownerId,
            epoch,
            expected_applied_seq: expectedAppliedSeq,
            expected_base_seq: expectedBaseSeq,
            next_base_seq: nextBaseSeq,
            summary_event: summaryEvent,
            now_ms: nowMs,
          })
        ).head,
      prepareCompaction: (threadId, ownerId, nowMs, ttlMs = 15_000) =>
        rpc("/shard/prepare-compaction", {
          thread_id: threadId,
          owner_id: ownerId,
          now_ms: nowMs,
          ttl_ms: ttlMs,
        }),
      commitCompactionAndSettle: async (
        threadId,
        ownerId,
        epoch,
        expectedAppliedSeq,
        expectedBaseSeq,
        nextBaseSeq,
        summaryEvent,
        nowMs,
      ) =>
        (
          await rpc("/shard/commit-compaction-and-settle", {
            thread_id: threadId,
            owner_id: ownerId,
            epoch,
            expected_applied_seq: expectedAppliedSeq,
            expected_base_seq: expectedBaseSeq,
            next_base_seq: nextBaseSeq,
            summary_event: summaryEvent,
            now_ms: nowMs,
          })
        ).head,
      commitArchiveAndGc: (
        threadId,
        expectedArchivedSeq,
        nextArchivedSeq,
        manifestKey,
        allowDormantFreeze,
        nowMs,
      ) =>
        rpc("/shard/commit-archive-and-gc", {
          thread_id: threadId,
          expected_archived_seq: expectedArchivedSeq,
          next_archived_seq: nextArchivedSeq,
          manifest_key: manifestKey,
          allow_dormant_freeze: allowDormantFreeze,
          now_ms: nowMs,
        }),
      commitArchiveWatermark: async (
        threadId,
        expectedArchivedSeq,
        nextArchivedSeq,
        manifestKey,
        allowDormantFreeze,
        nowMs,
      ) =>
        (
          await rpc("/shard/commit-archive-watermark", {
            thread_id: threadId,
            expected_archived_seq: expectedArchivedSeq,
            next_archived_seq: nextArchivedSeq,
            manifest_key: manifestKey,
            allow_dormant_freeze: allowDormantFreeze,
            now_ms: nowMs,
          })
        ).head,
      gcArchivedEvents: async (threadId) =>
        (await rpc("/shard/gc-archived-events", { thread_id: threadId })).gc_deleted_rows,
      archiveThread: async (threadId, nowMs) =>
        (await rpc("/shard/archive-thread", { thread_id: threadId, now_ms: nowMs })).head,
      runCasTest: () => rpc("/shard/cas-test", {}),
    };
  }

  // Fallback: global D1 (`env.DB`)
  const db = env.DB;
  return {
    mode,
    ensureThread: (threadId, nowMs) => ensureThread(db, workspaceId, sessionId, threadId, nowMs),
    readThreadHead: (threadId) => readThreadHead(db, workspaceId, sessionId, threadId),
    readThreadLease: (threadId) => readThreadLease(db, workspaceId, sessionId, threadId),
    async readThreadHeadAndLease(threadId) {
      const [head, lease] = await Promise.all([
        readThreadHead(db, workspaceId, sessionId, threadId),
        readThreadLease(db, workspaceId, sessionId, threadId),
      ]);
      return { head, lease };
    },
    async listSessionHeads() {
      const { results } = await db
        .prepare(
          "SELECT workspace_id, session_id, thread_id, applied_seq, base_seq, settled_seq, calls_settled_seq, last_input_seq, consumed_input_seq, outcome_seq, outcome_iteration, interrupt_seq, active_turn_id, phase, ready_kind, wake_at_ms, open_calls_count, archived_seq, archive_manifest_key, updated_at_ms FROM session_threads WHERE workspace_id = ? AND session_id = ? ORDER BY thread_id ASC",
        )
        .bind(workspaceId, sessionId)
        .all();
      return results ?? [];
    },
    async listThreadEvents(threadId, afterSeq, limit = 2000) {
      const { results } = await db
        .prepare(
          "SELECT workspace_id, session_id, thread_id, thread_seq, event_id, event_type, dedupe_key, payload_json, created_at_ms FROM session_events WHERE workspace_id = ? AND session_id = ? AND thread_id = ? AND thread_seq > ? ORDER BY thread_seq ASC LIMIT ?",
        )
        .bind(workspaceId, sessionId, threadId, afterSeq, limit)
        .all();
      return (results ?? []).map(parseRow);
    },
    async appendUserEvents(threadId, events, nowMs) {
      const key = { workspaceId, sessionId, threadId };
      const preHead = await readThreadHead(db, workspaceId, sessionId, threadId);
      if (preHead && preHead.phase === "archived") {
        const err = new Error(`cannot append events to archived thread '${threadId}'`);
        err.status = 409;
        err.code = "thread_archived";
        throw err;
      }
      if (!preHead) {
        await ensureThread(db, workspaceId, sessionId, threadId, nowMs);
      }
      for (let attempt = 0; attempt < 4; attempt += 1) {
        const head =
          attempt === 0 && preHead
            ? preHead
            : await readThreadHead(db, workspaceId, sessionId, threadId);
        if (head?.phase === "archived") {
          const err = new Error(`cannot append events to archived thread '${threadId}'`);
          err.status = 409;
          err.code = "thread_archived";
          throw err;
        }
        try {
          const res = await casAppendUserEvents(db, key, Number(head.applied_seq), events, nowMs);
          return { ...res, do_burst: null };
        } catch (err) {
          if (String(err?.message || err).includes("CAS_CONFLICT")) continue;
          throw err;
        }
      }
      throw new Error("CAS_CONFLICT: concurrent writes exhausted CAS retries");
    },
    acquireLease: (threadId, expectedEpoch, ownerId, nowMs, ttlMs) =>
      casAcquireLease(db, { workspaceId, sessionId, threadId }, expectedEpoch, ownerId, nowMs, ttlMs),
    releaseLease: (threadId, ownerId, epoch, nowMs) =>
      casReleaseLease(db, { workspaceId, sessionId, threadId }, ownerId, epoch, nowMs),
    commitRunnerEvents: (threadId, ownerId, epoch, events, patch) =>
      casCommitRunnerEvents(db, { workspaceId, sessionId, threadId }, ownerId, epoch, events, patch),
    settleThread: (threadId, ownerId, epoch, expectedAppliedSeq, consumedInputSeq, nowMs) =>
      casSettleThread(
        db,
        { workspaceId, sessionId, threadId },
        ownerId,
        epoch,
        expectedAppliedSeq,
        consumedInputSeq,
        nowMs,
      ),
    parkThreadForCalls: (
      threadId,
      ownerId,
      epoch,
      expectedAppliedSeq,
      consumedInputSeq,
      openCallsCount,
      nowMs,
    ) =>
      casParkThreadForCalls(
        db,
        { workspaceId, sessionId, threadId },
        ownerId,
        epoch,
        expectedAppliedSeq,
        consumedInputSeq,
        openCallsCount,
        nowMs,
      ),
    commitCompactionBase: (
      threadId,
      ownerId,
      epoch,
      expectedAppliedSeq,
      expectedBaseSeq,
      nextBaseSeq,
      summaryEvent,
      nowMs,
    ) =>
      casCommitCompactionBase(
        db,
        { workspaceId, sessionId, threadId },
        ownerId,
        epoch,
        expectedAppliedSeq,
        expectedBaseSeq,
        nextBaseSeq,
        summaryEvent,
        nowMs,
      ),
    commitArchiveWatermark: (
      threadId,
      expectedArchivedSeq,
      nextArchivedSeq,
      manifestKey,
      allowDormantFreeze,
      nowMs,
    ) =>
      casCommitArchiveWatermark(
        db,
        { workspaceId, sessionId, threadId },
        expectedArchivedSeq,
        nextArchivedSeq,
        manifestKey,
        allowDormantFreeze,
        nowMs,
      ),
    gcArchivedEvents: (threadId) => gcArchivedEvents(db, { workspaceId, sessionId, threadId }),
    async archiveThread(threadId, nowMs) {
      const head = await readThreadHead(db, workspaceId, sessionId, threadId);
      if (!head) {
        const err = new Error(`thread '${threadId}' not found`);
        err.status = 404;
        err.code = "not_found";
        throw err;
      }
      if (head.phase === "archived") return head;
      if (head.phase === "running" || Number(head.open_calls_count ?? 0) > 0) {
        const err = new Error(`cannot archive active thread '${threadId}' (phase=${head.phase})`);
        err.status = 409;
        err.code = "cas_conflict";
        throw err;
      }
      await db
        .prepare(
          "UPDATE session_threads SET phase = 'archived', ready_kind = 'none', wake_at_ms = NULL, active_turn_id = NULL, updated_at_ms = ? WHERE workspace_id = ? AND session_id = ? AND thread_id = ? AND phase != 'running' AND open_calls_count = 0",
        )
        .bind(nowMs, workspaceId, sessionId, threadId)
        .run();
      return readThreadHead(db, workspaceId, sessionId, threadId);
    },
    runCasTest: () =>
      runAdversarialCasSelfTest(db, workspaceId, sessionId, (p) => `${p}_${Date.now()}_${crypto.randomUUID().slice(0, 8)}`),
  };
}
