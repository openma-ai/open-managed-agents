/**
 * Open Managed Agents v2 — Live Cloudflare Workers Pareto Optimum Shell (ADR 0019).
 *
 * Binds:
 *  - Pure Ring 1 Rust WASM (`openma_wasm.wasm`) via static Cloudflare precompiled import
 *  - `SessionDO` Per-Session SQLite Shard (`1 Session = 1 Independent 10GB SQLite Database`,
 *    linear horizontal write scaling for `session_events` / `session_threads` / `session_thread_leases`,
 *    self-disarming `alarm()` liveness + automatic R2/S3 dormant cold freeze; zero WebSocket)
 *  - Global Cloudflare D1 (`env.DB`) for low-frequency control-plane metadata (`agents`, `sessions`,
 *    `bonds`, `usage_events`) and backwards-compatible fallback (`OPENMA_CF_HOT_STORE=d1`)
 *  - `COMPUTE_OFFLOAD` Cloudflare Queue (`max_batch_size = 1` stateless CPU-only POMDP offload)
 *  - Cloudflare R2 (`env.BLOBS`) / S3 SigV4 `BlobPort` for cold EventLog offloading & lazy hydration
 *  - Uniform CMA HTTP + SSE + opaque `page`/`next_page` watermark cursors
 */

import {
  offloadThreadEvents,
  registerDefaultWasmDispatcher,
  resolveBlobPort,
  resolveClaimCheckThreshold,
} from "./blob-port.mjs";
import {
  drainIlvmControllerSteps,
  executeIlvmEpisodeStep,
  parseStoredEventRow,
} from "./controller-loop.mjs";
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
import { createD1StoragePort } from "./d1-storage-port.mjs";
import { createDoSqlDatabase, ensureSessionDoHotSchema } from "./do-sql-adapter.mjs";
import {
  createSessionHotStore,
  resolveHotStoreMode,
  runAdversarialCasSelfTest,
} from "./hot-store.mjs";
import { createHttpPort } from "./http-port.mjs";
import { createKernelApp, errorResp, jsonResp, nextId } from "./kernel-app.mjs";
import {
  createCloudflareWakeupPort,
  driveIlvmWakeupScheduler,
  projectWakeupSchedulerMachine,
} from "./wakeup-port.mjs";
import { dispatchWasm, getWasmStats } from "./wasm-bridge.mjs";

registerDefaultWasmDispatcher(dispatchWasm);

// Cloudflare Workers allows up to 6 concurrent outbound subrequests per request;
// cap isolate HttpPort concurrency at 5 to leave headroom for D1/DO coordination.
// Long-thinking coding/reasoning turns can legitimately take 60-110s, so give
// upstream LLM calls a 120s per-attempt timeout (within the 150s thread lease TTL).
const hostHttpPort = createHttpPort({
  maxAttempts: 1,
  defaultTimeoutMs: 210_000,
  maxInFlight: 5,
});

function parseEventRow(row) {
  return parseStoredEventRow(row, dispatchWasm);
}

/**
 * Executes a single stateless POMDP compute offload step driven by ILVM `episode_step_v1`
 * (`controller-loop.mjs` + `episode-step-fsm.mjs`) inside the CF Queue consumer
 * (`max_batch_size = 1`, zero DO wall-clock Duration hold!).
 */
async function executeStatelessOffloadStep(env, msg) {
  const key = {
    workspaceId: msg.workspace_id || "default",
    sessionId: msg.session_id,
    threadId: msg.thread_id || "main",
  };
  const hotStore = createSessionHotStore(env, key.workspaceId, key.sessionId);

  const backend = {
    ensureThread: (nowMs) => hotStore.ensureThread(key.threadId, nowMs),
    readThreadHeadAndLease: () => hotStore.readThreadHeadAndLease(key.threadId),
    acquireLease: (expectedEpoch, ownerId, nowMs, ttlMs) =>
      hotStore.acquireLease(key.threadId, expectedEpoch, ownerId, nowMs, ttlMs),
    releaseLease: (ownerId, epoch, nowMs) =>
      hotStore.releaseLease(key.threadId, ownerId, epoch, nowMs),
    readSessionMeta: () =>
      env.DB.prepare(
        "SELECT s.config_json, v.provider, v.model, v.spec_json FROM sessions s JOIN agent_versions v ON s.workspace_id = v.workspace_id AND s.agent_id = v.agent_id AND s.agent_version = v.version WHERE s.workspace_id = ? AND s.session_id = ?",
      )
        .bind(key.workspaceId, key.sessionId)
        .first(),
    listHotEvents: (afterSeq, limit) => hotStore.listThreadEvents(key.threadId, afterSeq, limit),
    insertUsageEvent: (u) =>
      env.DB.prepare(
        "INSERT INTO usage_events (workspace_id, usage_event_id, session_id, thread_id, provider, model, input_tokens, output_tokens, cost_picodollars, created_at_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      )
        .bind(
          key.workspaceId,
          u.usage_event_id,
          key.sessionId,
          key.threadId,
          u.provider,
          u.model,
          u.input_tokens,
          u.output_tokens,
          u.cost_picodollars,
          u.created_at_ms,
        )
        .run(),
    commitRunnerEvents: (ownerId, epoch, runnerEvents, opts) =>
      hotStore.commitRunnerEvents(key.threadId, ownerId, epoch, runnerEvents, opts),
    parkThreadForCalls: (ownerId, epoch, appliedSeq, consumedInputSeq, openCalls, nowMs) =>
      hotStore.parkThreadForCalls(
        key.threadId,
        ownerId,
        epoch,
        appliedSeq,
        consumedInputSeq,
        openCalls,
        nowMs,
      ),
    settleThread: (ownerId, epoch, appliedSeq, consumedInputSeq, nowMs) =>
      hotStore.settleThread(key.threadId, ownerId, epoch, appliedSeq, consumedInputSeq, nowMs),
  };

  return executeIlvmEpisodeStep({
    key,
    backend,
    dispatchWasm,
    httpPort: hostHttpPort,
    env,
    runtimeLabel: "cloudflare-workers-wasm",
    ownerPrefix: "cf_queue",
    demoLabel: "Cloudflare Workers Edge",
    hotStoreMode: hotStore.mode,
  });
}

async function drainStatelessOffloadSteps(env, msg, maxSteps = 4) {
  return drainIlvmControllerSteps(() => executeStatelessOffloadStep(env, msg), maxSteps);
}

function resolveDormantFreezeAfterMs(env = {}) {
  const raw = env.OPENMA_CF_DORMANT_FREEZE_AFTER_MS ?? env.OPENMA_DORMANT_FREEZE_AFTER_MS;
  if (raw === undefined || raw === null || String(raw).trim() === "") return null;
  const ms = Number(raw);
  return Number.isFinite(ms) && ms >= 0 ? ms : null;
}

/**
 * ADR 0019 Per-Session Durable Object SQLite Shard (`SessionDO`):
 *  - Owns ONLY the 3 hot EventLog tables (`session_events`, `session_threads`, `session_thread_leases`)
 *    in its private 10GB SQLite shard -> linear write scaling per session, zero D1 write bottleneck!
 *  - Executes ONLY sub-millisecond local SQLite CAS bursts (NEVER awaits LLM/MCP HTTP latency!).
 *  - Self-disarming `alarm()` performs multi-thread liveness recovery AND automatic dormant-to-R2/S3
 *    cold freezing (leaving 0 hot SQL rows + 0 idle DO alarms when dormant!).
 */
export class SessionDO {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    this.doDb = createDoSqlDatabase(this.ctx.storage);
    this.ctx.blockConcurrencyWhile(async () => {
      ensureSessionDoHotSchema(this.ctx.storage, dispatchWasm);
    });
  }

  async scheduleDormantFreezeAlarmIfConfigured(nowMs) {
    const idleAfterMs = resolveDormantFreezeAfterMs(this.env);
    if (idleAfterMs === null || !resolveBlobPort(this.env)) return false;
    await this.ctx.storage.setAlarm(nowMs + Math.max(50, idleAfterMs));
    return true;
  }

  async fetch(request) {
    const url = new URL(request.url);
    const t0 = performance.now();

    if (request.method === "POST" && url.pathname.startsWith("/shard/")) {
      const body = await request.json();
      const wsId = body.workspace_id || "default";
      const sessId = body.session_id || "default";
      const threadId = body.thread_id || "main";
      const key = { workspaceId: wsId, sessionId: sessId, threadId };
      const nowMs = Number(body.now_ms ?? Date.now());

      try {
        if (url.pathname === "/shard/ensure-thread") {
          await ensureThread(this.doDb, wsId, sessId, threadId, nowMs);
          const head = await readThreadHead(this.doDb, wsId, sessId, threadId);
          return jsonResp({ head });
        }

        if (url.pathname === "/shard/read-head") {
          const head = await readThreadHead(this.doDb, wsId, sessId, threadId);
          const lease = await readThreadLease(this.doDb, wsId, sessId, threadId);
          return jsonResp({ head, lease });
        }

        if (url.pathname === "/shard/list-session-heads") {
          const { results } = await this.doDb
            .prepare(
              "SELECT workspace_id, session_id, thread_id, applied_seq, base_seq, settled_seq, calls_settled_seq, last_input_seq, consumed_input_seq, outcome_seq, outcome_iteration, interrupt_seq, active_turn_id, phase, ready_kind, wake_at_ms, open_calls_count, archived_seq, archive_manifest_key, updated_at_ms FROM session_threads WHERE workspace_id = ? AND session_id = ? ORDER BY thread_id ASC",
            )
            .bind(wsId, sessId)
            .all();
          return jsonResp({ heads: results ?? [] });
        }

        if (url.pathname === "/shard/list-thread-events") {
          const afterSeq = Number(body.after_seq ?? 0);
          const limit = Math.min(2000, Math.max(1, Number(body.limit ?? 2000)));
          const { results } = await this.doDb
            .prepare(
              "SELECT workspace_id, session_id, thread_id, thread_seq, event_id, event_type, dedupe_key, payload_json, created_at_ms FROM session_events WHERE workspace_id = ? AND session_id = ? AND thread_id = ? AND thread_seq > ? ORDER BY thread_seq ASC LIMIT ?",
            )
            .bind(wsId, sessId, threadId, afterSeq, limit)
            .all();
          return jsonResp({ events: (results ?? []).map(parseEventRow) });
        }

        if (url.pathname === "/shard/read-session-snapshot") {
          const onlyThreadId = body.thread_id || null;
          const watermarks = body.watermarks && typeof body.watermarks === "object" ? body.watermarks : {};
          const perThreadCap = Math.min(2000, Math.max(1, Number(body.limit ?? 2000)));
          const heads = onlyThreadId
            ? (() => {
                const h = this.doDb
                  .prepare(
                    "SELECT workspace_id, session_id, thread_id, applied_seq, base_seq, settled_seq, calls_settled_seq, last_input_seq, consumed_input_seq, outcome_seq, outcome_iteration, interrupt_seq, active_turn_id, phase, ready_kind, wake_at_ms, open_calls_count, archived_seq, archive_manifest_key, updated_at_ms FROM session_threads WHERE workspace_id = ? AND session_id = ? AND thread_id = ?",
                  )
                  .bind(wsId, sessId, onlyThreadId)
                  .first();
                return h;
              })()
            : null;
          let headList;
          if (onlyThreadId) {
            const single = await heads;
            headList = single ? [single] : [];
          } else {
            const { results } = await this.doDb
              .prepare(
                "SELECT workspace_id, session_id, thread_id, applied_seq, base_seq, settled_seq, calls_settled_seq, last_input_seq, consumed_input_seq, outcome_seq, outcome_iteration, interrupt_seq, active_turn_id, phase, ready_kind, wake_at_ms, open_calls_count, archived_seq, archive_manifest_key, updated_at_ms FROM session_threads WHERE workspace_id = ? AND session_id = ? ORDER BY thread_id ASC",
              )
              .bind(wsId, sessId)
              .all();
            headList = results ?? [];
          }
          const hotEventsByThread = {};
          for (const h of headList) {
            const tid = String(h.thread_id);
            const afterSeq = Number(watermarks[tid] ?? 0);
            const appliedSeq = Number(h.applied_seq ?? 0);
            const archivedSeq = Number(h.archived_seq ?? 0);
            const hotAfter = Math.max(afterSeq, archivedSeq);
            if (hotAfter < appliedSeq) {
              const { results } = await this.doDb
                .prepare(
                  "SELECT workspace_id, session_id, thread_id, thread_seq, event_id, event_type, dedupe_key, payload_json, created_at_ms FROM session_events WHERE workspace_id = ? AND session_id = ? AND thread_id = ? AND thread_seq > ? ORDER BY thread_seq ASC LIMIT ?",
                )
                .bind(wsId, sessId, tid, hotAfter, perThreadCap)
                .all();
              hotEventsByThread[tid] = (results ?? []).map(parseEventRow);
            } else {
              hotEventsByThread[tid] = [];
            }
          }
          return jsonResp({ heads: headList, hot_events_by_thread: hotEventsByThread });
        }

        if (url.pathname === "/shard/append-user-events") {
          const events = Array.isArray(body.events) ? body.events : [];
          const preHead = await readThreadHead(this.doDb, wsId, sessId, threadId);
          if (preHead && preHead.phase === "archived") {
            return errorResp(
              409,
              "thread_archived",
              `cannot append events to archived thread '${threadId}'`,
            );
          }
          if (!preHead) {
            await ensureThread(this.doDb, wsId, sessId, threadId, nowMs);
          }
          let appended = null;
          for (let attempt = 0; attempt < 4; attempt += 1) {
            const head = attempt === 0 && preHead ? preHead : await readThreadHead(this.doDb, wsId, sessId, threadId);
            if (head?.phase === "archived") {
              return errorResp(
                409,
                "thread_archived",
                `cannot append events to archived thread '${threadId}'`,
              );
            }
            try {
              appended = await casAppendUserEvents(
                this.doDb,
                key,
                Number(head.applied_seq),
                events,
                nowMs,
              );
              break;
            } catch (err) {
              if (String(err?.message || err).includes("CAS_CONFLICT")) continue;
              throw err;
            }
          }
          if (!appended) {
            return errorResp(409, "cas_conflict", "concurrent writes exhausted CAS retries");
          }

          this.ctx.storage.sql.exec(
            "INSERT INTO do_burst_log (workspace_id, session_id, thread_id, reason, created_at_ms) VALUES (?, ?, ?, ?, ?)",
            wsId,
            sessId,
            threadId,
            body.reason || "user_events_ingress",
            nowMs,
          );

          const curLease = await readThreadLease(this.doDb, wsId, sessId, threadId);
          let queueEnqueued = false;
          let armedAtMs = null;
          const wakeMachine = projectWakeupSchedulerMachine({
            head: preHead || { phase: "idle", ready_kind: "none" },
            lease: curLease,
            nowMs,
          });
          if (wakeMachine.state.work !== "Archived") {
            await driveIlvmWakeupScheduler({
              machine: wakeMachine,
              input: { kind: "StartOnUserInput" },
              port: {
                armLivenessTimer: async () => {
                  armedAtMs = nowMs + 5_000;
                  await this.ctx.storage.setAlarm(armedAtMs);
                  return true;
                },
                enqueueDispatch: async () => {
                  if (!this.env.COMPUTE_OFFLOAD) return false;
                  await this.env.COMPUTE_OFFLOAD.send({
                    workspace_id: wsId,
                    session_id: sessId,
                    thread_id: threadId,
                    reason: body.reason || "user_events_ingress",
                    enqueued_at_ms: nowMs,
                  });
                  queueEnqueued = true;
                  return true;
                },
              },
            });
          }

          return jsonResp({
            head: appended.head,
            events: appended.events,
            do_burst: {
              shard: "session_do_sqlite",
              queue_enqueued: queueEnqueued,
              do_burst_ms: Number((performance.now() - t0).toFixed(3)),
              alarm_armed_ms: armedAtMs ? armedAtMs - nowMs : 0,
              ilvm_scheduler: "thread_wakeup_scheduler_v1",
            },
          });
        }

        if (url.pathname === "/shard/acquire-lease") {
          const lease = await casAcquireLease(
            this.doDb,
            key,
            Number(body.expected_epoch ?? 0),
            String(body.owner_id || "cf_queue"),
            nowMs,
            Number(body.ttl_ms ?? 30_000),
          );
          return jsonResp({ lease });
        }

        if (url.pathname === "/shard/release-lease") {
          const released = await casReleaseLease(
            this.doDb,
            key,
            String(body.owner_id || ""),
            Number(body.epoch ?? 0),
            nowMs,
          );
          return jsonResp({ released });
        }

        if (url.pathname === "/shard/commit-runner-events") {
          const res = await casCommitRunnerEvents(
            this.doDb,
            key,
            String(body.owner_id),
            Number(body.epoch),
            Array.isArray(body.events) ? body.events : [],
            body.patch || {},
          );
          return jsonResp(res);
        }

        if (url.pathname === "/shard/settle-thread") {
          const head = await casSettleThread(
            this.doDb,
            key,
            String(body.owner_id),
            Number(body.epoch),
            Number(body.expected_applied_seq),
            Number(body.consumed_input_seq),
            nowMs,
          );
          const settleMachine = projectWakeupSchedulerMachine({
            head: { phase: "running", ready_kind: "none" },
            lease: { owner_id: String(body.owner_id), lease_expires_at_ms: nowMs + 60_000 },
            nowMs,
            dispatchInFlight: true,
          });
          if (head?.ready_kind === "immediate") {
            await driveIlvmWakeupScheduler({
              machine: settleMachine,
              input: { kind: "StartOnSettleReadyImmediate" },
              port: {
                armLivenessTimer: async () => {
                  await this.ctx.storage.setAlarm(nowMs + 10_000);
                  return true;
                },
                // Queue self-chaining runs in the `queue()` consumer with chain_depth tracking.
                enqueueDispatch: async () => true,
              },
            });
          } else if (head?.ready_kind === "delayed") {
            await this.ctx.storage.setAlarm(
              Math.max(nowMs + 1_000, Number(head.wake_at_ms ?? nowMs + 10_000)),
            );
          } else if (head?.ready_kind === "none") {
            const wantDormantFreeze =
              resolveDormantFreezeAfterMs(this.env) !== null && Boolean(resolveBlobPort(this.env));
            await driveIlvmWakeupScheduler({
              machine: settleMachine,
              input: { kind: "StartOnSettleQuiescent", want_dormant_freeze: wantDormantFreeze },
              port: {
                armDormantFreezeTimer: async () => this.scheduleDormantFreezeAlarmIfConfigured(nowMs),
              },
            });
          }
          return jsonResp({ head });
        }

        if (url.pathname === "/shard/park-thread") {
          const head = await casParkThreadForCalls(
            this.doDb,
            key,
            String(body.owner_id),
            Number(body.epoch),
            Number(body.expected_applied_seq),
            Number(body.consumed_input_seq),
            Number(body.open_calls_count ?? 1),
            nowMs,
          );
          return jsonResp({ head });
        }

        if (url.pathname === "/shard/prepare-compaction") {
          const head = await readThreadHead(this.doDb, wsId, sessId, threadId);
          const lease = await readThreadLease(this.doDb, wsId, sessId, threadId);
          if (!head || !lease) {
            return errorResp(404, "not_found", "thread not found");
          }
          const baseSeq = Number(head.base_seq ?? 0);
          const settledSeq = Math.min(Number(head.settled_seq ?? 0), Number(head.calls_settled_seq ?? 0));
          if (Number(head.open_calls_count ?? 0) > 0 || settledSeq <= baseSeq) {
            return errorResp(
              409,
              "compaction_refused",
              "thread must be settled with open_calls_count=0 and settled_seq > base_seq",
            );
          }
          const ownerId = String(body.owner_id || "cf_compact");
          const ttlMs = Number(body.ttl_ms ?? 15_000);
          const acquired = await casAcquireLease(
            this.doDb,
            key,
            Number(lease.epoch),
            ownerId,
            nowMs,
            ttlMs,
          );
          if (!acquired) {
            return errorResp(409, "lease_busy", "thread lease currently held");
          }
          const hotAfter = Math.max(baseSeq, Number(head.archived_seq ?? 0));
          let hotEvents = [];
          if (hotAfter < Number(head.applied_seq ?? 0)) {
            const { results } = await this.doDb
              .prepare(
                "SELECT workspace_id, session_id, thread_id, thread_seq, event_id, event_type, dedupe_key, payload_json, created_at_ms FROM session_events WHERE workspace_id = ? AND session_id = ? AND thread_id = ? AND thread_seq > ? ORDER BY thread_seq ASC LIMIT 2000",
              )
              .bind(wsId, sessId, threadId, hotAfter)
              .all();
            hotEvents = (results ?? []).map(parseEventRow);
          }
          return jsonResp({ head, lease: acquired, hot_events: hotEvents });
        }

        if (url.pathname === "/shard/commit-compaction-and-settle") {
          const ownerId = String(body.owner_id);
          const epoch = Number(body.epoch);
          const afterCmp = await casCommitCompactionBase(
            this.doDb,
            key,
            ownerId,
            epoch,
            Number(body.expected_applied_seq),
            Number(body.expected_base_seq),
            Number(body.next_base_seq),
            body.summary_event,
            nowMs,
          );
          const settledHead = await casSettleThread(
            this.doDb,
            key,
            ownerId,
            epoch,
            Number(afterCmp.applied_seq),
            Number(afterCmp.last_input_seq),
            nowMs + 1,
          );
          if (settledHead?.ready_kind === "none") {
            await this.scheduleDormantFreezeAlarmIfConfigured(nowMs + 1);
          }
          return jsonResp({ head: settledHead });
        }

        if (url.pathname === "/shard/commit-archive-and-gc") {
          const head = await casCommitArchiveWatermark(
            this.doDb,
            key,
            Number(body.expected_archived_seq),
            Number(body.next_archived_seq),
            String(body.manifest_key),
            Boolean(body.allow_dormant_freeze),
            nowMs,
          );
          const gcDeleted = await gcArchivedEvents(this.doDb, key);
          return jsonResp({ head, gc_deleted_rows: gcDeleted });
        }

        if (url.pathname === "/shard/commit-compaction") {
          const head = await casCommitCompactionBase(
            this.doDb,
            key,
            String(body.owner_id),
            Number(body.epoch),
            Number(body.expected_applied_seq),
            Number(body.expected_base_seq),
            Number(body.next_base_seq),
            body.summary_event,
            nowMs,
          );
          return jsonResp({ head });
        }

        if (url.pathname === "/shard/commit-archive-watermark") {
          const head = await casCommitArchiveWatermark(
            this.doDb,
            key,
            Number(body.expected_archived_seq),
            Number(body.next_archived_seq),
            String(body.manifest_key),
            Boolean(body.allow_dormant_freeze),
            nowMs,
          );
          return jsonResp({ head });
        }

        if (url.pathname === "/shard/gc-archived-events") {
          const gcDeleted = await gcArchivedEvents(this.doDb, key);
          return jsonResp({ gc_deleted_rows: gcDeleted });
        }

        if (url.pathname === "/shard/archive-thread") {
          const head = await readThreadHead(this.doDb, key.workspaceId, key.sessionId, key.threadId);
          if (!head) return errorResp(404, "not_found", `thread '${key.threadId}' not found`);
          if (head.phase === "archived") return jsonResp({ head });
          if (head.phase === "running" || Number(head.open_calls_count ?? 0) > 0) {
            return errorResp(
              409,
              "cas_conflict",
              `cannot archive active thread '${key.threadId}' (phase=${head.phase})`,
            );
          }
          await this.doDb
            .prepare(
              "UPDATE session_threads SET phase = 'archived', ready_kind = 'none', wake_at_ms = NULL, active_turn_id = NULL, updated_at_ms = ? WHERE workspace_id = ? AND session_id = ? AND thread_id = ? AND phase != 'running' AND open_calls_count = 0",
            )
            .bind(nowMs, key.workspaceId, key.sessionId, key.threadId)
            .run();
          const archived = await readThreadHead(
            this.doDb,
            key.workspaceId,
            key.sessionId,
            key.threadId,
          );
          return jsonResp({ head: archived });
        }

        if (url.pathname === "/shard/cas-test") {
          const report = await runAdversarialCasSelfTest(this.doDb, wsId, sessId, nextId);
          return jsonResp({ ...report, hot_store_mode: "session_do_sqlite_shard" });
        }

        return errorResp(404, "not_found", `unknown SessionDO shard route '${url.pathname}'`);
      } catch (err) {
        return errorResp(409, "shard_cas_error", String(err?.message || err));
      }
    }

    // Legacy D1-mode `/burst` doorway (preserved when OPENMA_CF_HOT_STORE=d1)
    if (request.method === "POST" && url.pathname === "/burst") {
      const payload = await request.json();
      const nowMs = Date.now();
      const wsId = payload.workspace_id || "default";
      const sessId = payload.session_id || "default";
      const threadId = payload.thread_id || "main";

      this.ctx.storage.sql.exec(
        "INSERT INTO do_burst_log (workspace_id, session_id, thread_id, reason, created_at_ms) VALUES (?, ?, ?, ?, ?)",
        wsId,
        sessId,
        threadId,
        payload.reason || "user_events_ingress",
        nowMs,
      );

      let queueEnqueued = false;
      if (this.env.COMPUTE_OFFLOAD) {
        await this.env.COMPUTE_OFFLOAD.send({
          workspace_id: wsId,
          session_id: sessId,
          thread_id: threadId,
          expected_epoch: payload.expected_epoch ?? 0,
          reason: payload.reason || "user_events_ingress",
          enqueued_at_ms: nowMs,
        });
        queueEnqueued = true;
      }

      await this.ctx.storage.setAlarm(nowMs + 5_000);

      const countRow = this.ctx.storage.sql
        .exec("SELECT COUNT(*) AS cnt FROM do_burst_log")
        .one();

      return jsonResp({
        status: "enqueued",
        queue_enqueued: queueEnqueued,
        do_sqlite_bursts: Number(countRow?.cnt ?? 0),
        do_burst_ms: Number((performance.now() - t0).toFixed(3)),
        alarm_armed_ms: 5_000,
      });
    }

    const countRow = this.ctx.storage.sql
      .exec("SELECT COUNT(*) AS cnt FROM do_burst_log")
      .one();
    const hotEventsRow = this.ctx.storage.sql
      .exec("SELECT COUNT(*) AS cnt FROM session_events")
      .one();
    return jsonResp({
      status: "ok",
      object: "SessionDO",
      hot_store_mode: resolveHotStoreMode(this.env),
      do_sqlite_bursts: Number(countRow?.cnt ?? 0),
      do_sqlite_hot_events: Number(hotEventsRow?.cnt ?? 0),
    });
  }

  async alarm() {
    const nowMs = Date.now();
    // 1. Check ALL threads + leases in this SessionDO's private SQLite shard (0 D1 queries!)
    const { results: localThreads } = await this.doDb
      .prepare(
        `SELECT
           t.workspace_id, t.session_id, t.thread_id, t.applied_seq, t.base_seq,
           t.settled_seq, t.calls_settled_seq, t.last_input_seq, t.consumed_input_seq,
           t.phase, t.ready_kind, t.wake_at_ms, t.open_calls_count,
           t.archived_seq, t.archive_manifest_key, t.updated_at_ms,
           l.owner_id AS lease_owner_id, l.lease_expires_at_ms AS lease_expires_at_ms
         FROM session_threads t
         LEFT JOIN session_thread_leases l
           ON t.workspace_id = l.workspace_id
          AND t.session_id = l.session_id
          AND t.thread_id = l.thread_id
         ORDER BY t.updated_at_ms ASC LIMIT 32`,
      )
      .all();

    if ((localThreads ?? []).length > 0) {
      let nextAlarmAt = null;
      const bumpAlarm = (ts) => {
        const clamped = Math.max(nowMs + 1_000, ts);
        nextAlarmAt = nextAlarmAt === null ? clamped : Math.min(nextAlarmAt, clamped);
      };
      const idleAfterMs = resolveDormantFreezeAfterMs(this.env);
      const blobPort = resolveBlobPort(this.env);

      // Drive every local thread uniformly through the Ring 0 ILVM `thread_wakeup_scheduler_v1`
      // state machine by plugging in this SessionDO's thin SQLite + Queue + Alarm Port.
      for (const t of localThreads) {
        const leaseObj = t.lease_owner_id
          ? { owner_id: t.lease_owner_id, lease_expires_at_ms: Number(t.lease_expires_at_ms ?? 0) }
          : null;

        if (
          t.phase === "idle" &&
          t.ready_kind === "delayed" &&
          Number(t.wake_at_ms ?? Infinity) > nowMs
        ) {
          bumpAlarm(Number(t.wake_at_ms));
          continue;
        }

        const appliedSeq = Number(t.applied_seq ?? 0);
        const archivedSeq = Number(t.archived_seq ?? 0);
        const settledSeq = Number(t.settled_seq ?? 0);
        const callsSettledSeq = Number(t.calls_settled_seq ?? 0);
        const openCalls = Number(t.open_calls_count ?? 0);
        const unconsumed = Number(t.last_input_seq ?? 0) > Number(t.consumed_input_seq ?? 0);
        const eligibleDormantFreeze =
          idleAfterMs !== null &&
          Boolean(blobPort) &&
          t.phase === "idle" &&
          t.ready_kind === "none" &&
          openCalls === 0 &&
          !unconsumed &&
          appliedSeq > archivedSeq &&
          settledSeq === appliedSeq &&
          callsSettledSeq === appliedSeq;

        if (eligibleDormantFreeze) {
          const freezeAt = Number(t.updated_at_ms ?? 0) + idleAfterMs;
          if (nowMs < freezeAt) {
            bumpAlarm(freezeAt);
            continue;
          }
        }

        const schedMachine = projectWakeupSchedulerMachine({
          head: t,
          lease: leaseObj,
          nowMs,
          timer: eligibleDormantFreeze ? "ArmedDormantFreeze" : "Disarmed",
        });
        if (schedMachine.state.work === "Archived" || schedMachine.state.timer === "Disarmed") {
          continue;
        }

        await driveIlvmWakeupScheduler({
          machine: schedMachine,
          input: { kind: "StartOnAlarmTick" },
          port: {
            recoverStrandedRunning: async () => {
              const nextReady = openCalls === 0 && unconsumed ? "immediate" : "none";
              await this.doDb
                .prepare(
                  "UPDATE session_threads SET phase = 'idle', ready_kind = ?, wake_at_ms = ?, active_turn_id = NULL, updated_at_ms = ? WHERE workspace_id = ? AND session_id = ? AND thread_id = ? AND phase = 'running'",
                )
                .bind(
                  nextReady,
                  nextReady === "immediate" ? nowMs : null,
                  nowMs,
                  String(t.workspace_id),
                  String(t.session_id),
                  String(t.thread_id),
                )
                .run();
              return true;
            },
            armLivenessTimer: async (state) => {
              const targetTs =
                state.lease === "Active" && leaseObj
                  ? Math.min(leaseObj.lease_expires_at_ms + 1_000, nowMs + 15_000)
                  : nowMs + 10_000;
              bumpAlarm(targetTs);
              return true;
            },
            enqueueDispatch: async () => {
              if (!this.env.COMPUTE_OFFLOAD) return false;
              await this.env.COMPUTE_OFFLOAD.send({
                workspace_id: String(t.workspace_id),
                session_id: String(t.session_id),
                thread_id: String(t.thread_id),
                reason: "do_alarm_liveness_recovery",
                enqueued_at_ms: nowMs,
              });
              return true;
            },
            freezeDormantThread: async () => {
              if (!blobPort) return false;
              const key = {
                workspaceId: String(t.workspace_id),
                sessionId: String(t.session_id),
                threadId: String(t.thread_id),
              };
              try {
                await offloadThreadEvents({
                  blobPort,
                  head: t,
                  mode: "freeze",
                  nowMs,
                  dispatchWasm,
                  loadHotEvents: async (afterSeq) => {
                    const { results } = await this.doDb
                      .prepare(
                        "SELECT workspace_id, session_id, thread_id, thread_seq, event_id, event_type, dedupe_key, payload_json, created_at_ms FROM session_events WHERE workspace_id = ? AND session_id = ? AND thread_id = ? AND thread_seq > ? ORDER BY thread_seq ASC",
                      )
                      .bind(key.workspaceId, key.sessionId, key.threadId, afterSeq)
                      .all();
                    return (results ?? []).map(parseEventRow);
                  },
                  commitArchiveWatermark: (exp, next, manifestKey, isFreeze, ts) =>
                    casCommitArchiveWatermark(this.doDb, key, exp, next, manifestKey, isFreeze, ts),
                  gcArchivedEvents: () => gcArchivedEvents(this.doDb, key),
                });
                return true;
              } catch (err) {
                console.error("SessionDO dormant freeze failed (will stay hot safely):", err);
                return false;
              }
            },
          },
        });
      }

      if (nextAlarmAt !== null) {
        await this.ctx.storage.setAlarm(nextAlarmAt);
      }
      return;
    }

    // Legacy D1-global mode liveness fallback when `OPENMA_CF_HOT_STORE=d1`
    const rows = [
      ...this.ctx.storage.sql.exec(
        "SELECT workspace_id, session_id FROM do_burst_log ORDER BY seq DESC LIMIT 1",
      ),
    ];
    const last = rows[0];
    if (!last || !this.env.DB || !this.env.COMPUTE_OFFLOAD) return;

    const { results: readyThreads } = await this.env.DB.prepare(
      "SELECT workspace_id, session_id, thread_id FROM session_threads WHERE workspace_id = ? AND session_id = ? AND phase = 'idle' AND ready_kind IN ('immediate', 'delayed') AND wake_at_ms <= ? ORDER BY wake_at_ms ASC, thread_id ASC LIMIT 16",
    )
      .bind(String(last.workspace_id), String(last.session_id), nowMs)
      .all();

    if ((readyThreads ?? []).length > 0) {
      for (const t of readyThreads) {
        await this.env.COMPUTE_OFFLOAD.send({
          workspace_id: String(t.workspace_id),
          session_id: String(t.session_id),
          thread_id: String(t.thread_id),
          reason: "do_alarm_liveness_recovery",
          enqueued_at_ms: nowMs,
        });
      }
      await this.ctx.storage.setAlarm(nowMs + 5_000);
    }
  }
}

export default {
  async fetch(request, env, ctx) {
    const storage = createD1StoragePort(env);
    const app = createKernelApp({
      runtimeName: "openma-worker-cf",
      subjectId: "cf-operator",
      compactOwnerPrefix: "cf_compact",
      env,
      dispatchWasm,
      getWasmStats,
      blobMissingMessage:
        "Bind R2 `BLOBS` or set OPENMA_S3_* secrets to enable cold offloading",
      getBlobPort: () => resolveBlobPort(env),
      getClaimCheckThreshold: () => resolveClaimCheckThreshold(env),
      getStorage: () => storage,
      getHealth(_c, { parity, parityMs, stats }) {
        const hotStoreMode = resolveHotStoreMode(env);
        const blobPort = resolveBlobPort(env);
        return {
          status: "ok",
          version: "2.0.0-alpha.0",
          runtime: "openma-worker-cf",
          hot_store_mode: hotStoreMode,
          blob_backend: blobPort ? blobPort.backend : "none",
          pareto_mode:
            hotStoreMode === "session_do_sqlite_shard"
              ? "session_do_sqlite_shard+cf_queue_offload+d1_meta+r2_cold+openma_wasm"
              : "session_do_burst+cf_queue_offload+d1_batch+openma_wasm",
          bindings: {
            d1: Boolean(env.DB),
            session_do: Boolean(env.SESSION_DO),
            compute_offload_queue: Boolean(env.COMPUTE_OFFLOAD),
            r2: Boolean(env.BLOBS),
            mabox: Boolean(env.OPENMA_MABOX_ENDPOINT),
          },
          wasm: {
            ...stats,
            ilvm_parity_ms: parityMs,
            ilvm_parity: parity.result,
          },
        };
      },
      async afterUserEventsAppend({ workspaceId, sessionId, threadId, hotStore, appendResult }) {
        // In `session_do_sqlite_shard` mode, SessionDO already atomically committed the events,
        // enqueued `COMPUTE_OFFLOAD`, and armed the 5s alarm in ONE sub-ms burst!
        // Only fall back to WakeupPort when running in legacy `d1_global` mode or without Queue.
        let dispatchMode = "cf_do_shard_queue";
        let doBurst = appendResult.do_burst ?? null;
        if (hotStore.mode === "session_do_sqlite_shard") {
          if (!env.COMPUTE_OFFLOAD) {
            dispatchMode = "cf_do_shard_wait_until";
            const p = drainStatelessOffloadSteps(env, {
              workspace_id: workspaceId,
              session_id: sessionId,
              thread_id: threadId,
              reason: "user_events_ingress",
            });
            if (ctx?.waitUntil) ctx.waitUntil(p);
            else await p;
          }
        } else {
          const wakeupPort = createCloudflareWakeupPort({
            sessionDoNamespace: env.SESSION_DO,
            hasComputeQueue: Boolean(env.COMPUTE_OFFLOAD),
            waitUntil: ctx?.waitUntil ? (p) => ctx.waitUntil(p) : null,
            fallbackRunStep: (target) => drainStatelessOffloadSteps(env, target),
          });
          const wakeReceipt = await wakeupPort.wake({
            workspace_id: workspaceId,
            session_id: sessionId,
            thread_id: threadId,
            events: appendResult.events,
            reason: "user_events_ingress",
          });
          dispatchMode = wakeReceipt.mode;
          doBurst = wakeReceipt.do_burst ?? null;
        }
        return {
          dispatch_mode: dispatchMode,
          do_burst: doBurst,
        };
      },
    });

    return app.fetch(request, env, ctx);
  },

  async queue(batch, env) {
    // ADR 0019: `max_batch_size = 1` stateless CPU-only POMDP offload (zero DO Duration hold!).
    // Each delivery executes 1 ILVM episode step (keeping LLM + inline tool subrequests well
    // within Cloudflare Worker per-invocation limits) and self-chains via COMPUTE_OFFLOAD
    // whenever inline tools completed and another turn is immediately ready.
    for (const message of batch.messages) {
      try {
        const body = message.body || {};
        const depth = Number(body.chain_depth || 0);
        const res = await drainStatelessOffloadSteps(env, body, 1);
        console.log(
          JSON.stringify({
            event: "openma_queue_step",
            session_id: body.session_id,
            thread_id: body.thread_id || "main",
            reason: body.reason || "unknown",
            chain_depth: depth,
            epoch: res?.epoch ?? null,
            phase: res?.phase ?? null,
            ready_kind: res?.ready_kind ?? null,
            skipped: res?.skipped ?? null,
            inline_tools: res?.inline_tools_executed ?? 0,
            applied_seq: res?.applied_seq ?? null,
          }),
        );
        if (
          res?.phase === "idle" &&
          res?.ready_kind === "immediate" &&
          !res?.skipped &&
          depth < 120 &&
          env.COMPUTE_OFFLOAD
        ) {
          await env.COMPUTE_OFFLOAD.send({
            workspace_id: body.workspace_id || "default",
            session_id: body.session_id,
            thread_id: body.thread_id || "main",
            reason: "ilvm_step_chain",
            chain_depth: depth + 1,
            enqueued_at_ms: Date.now(),
          });
        }
        message.ack();
      } catch (err) {
        console.error(
          JSON.stringify({
            event: "openma_queue_error",
            session_id: message.body?.session_id ?? null,
            reason: message.body?.reason ?? null,
            chain_depth: message.body?.chain_depth ?? 0,
            error: String(err?.stack || err?.message || err),
          }),
        );
        message.retry();
      }
    }
  },
};
