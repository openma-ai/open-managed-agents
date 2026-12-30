/**
 * Generic Ring 3 Controller Wakeup Port (`WakeupPort`).
 *
 * Single source of truth (`deploy/shared/wakeup-port.mjs`), synced byte-for-byte into
 * `deploy/{vercel,cloudflare}/src/wakeup-port.mjs` and verified zero-drift by `scripts/check-v2.mjs`.
 *
 * Architectural contract (governed by Ring 0 `thread_event_log.ilvm` INV-S1 / INV-L1):
 *  - `WakeupPort.wake(target)` is strictly a **best-effort, at-least-once doorbell hint**.
 *  - Correctness lives 100% in Ring 2 EventLog (`ready_kind = 'immediate'` + 6-CAS epoch fence):
 *      * Lost wake -> background liveness recovery (`SessionDO.alarm()`, `/internal/controller/tick`,
 *        or controller polling) guarantees eventual progress.
 *      * Duplicate wakes -> 6-CAS lease fencing ensures at most one controller wins `epoch + 1`;
 *        all duplicate runners safely exit with `{ skipped: "lease_busy" }`.
 *  - Decouples the API Ingress plane (`--role=api`) from the Controller Step plane (`--role=controller`),
 *    allowing zero-code switching between in-process calls, HTTP RPC (dual serverless functions /
 *    external Rust controller / QStash / Vercel Queues), Cloudflare SessionDO+Queue, or polling-only.
 */

import { driveAsync, initialMachine } from "./wakeup-scheduler-fsm.mjs";

/**
 * Projects a durable `(head, lease)` snapshot from SQLite/D1/PostgreSQL into the unified
 * Ring 0 ILVM `thread_wakeup_scheduler_v1` machine state so Cloudflare Workers (`SessionDO`),
 * Vercel Serverless (`controller.mjs`), and Rust Host execute identical verified scheduling rules.
 */
export function projectWakeupSchedulerMachine({
  head,
  lease = null,
  nowMs = Date.now(),
  timer = "Disarmed",
  dispatchInFlight = false,
} = {}) {
  const m = initialMachine();
  const hasOwner = Boolean(lease?.owner_id);
  const leaseView = hasOwner
    ? Number(lease?.lease_expires_at_ms ?? 0) > nowMs
      ? "Active"
      : "Expired"
    : "Free";

  const phase = String(head?.phase || "idle");
  const readyKind = String(head?.ready_kind || "none");

  if (phase === "archived") {
    m.state = {
      work: "Archived",
      lease: "Free",
      timer: "Disarmed",
      dispatch_in_flight: false,
      dormant_frozen: false,
      duplicate_dispatch_while_leased: false,
      archived_rank: 1,
    };
    return m;
  }
  if (phase === "requires_action") {
    m.state = {
      work: "ParkedCalls",
      lease: "Free",
      timer: "Disarmed",
      dispatch_in_flight: false,
      dormant_frozen: false,
      duplicate_dispatch_while_leased: false,
      archived_rank: 0,
    };
    return m;
  }
  if (phase === "running") {
    const effLease = leaseView === "Free" ? "Expired" : leaseView;
    m.state = {
      work: "RunningCommit",
      lease: effLease,
      timer: "ArmedLiveness",
      dispatch_in_flight: Boolean(dispatchInFlight) && effLease === "Active",
      dormant_frozen: false,
      duplicate_dispatch_while_leased: false,
      archived_rank: 0,
    };
    return m;
  }
  if (phase === "frozen") {
    m.state = {
      work: "Quiescent",
      lease: "Free",
      timer: "Disarmed",
      dispatch_in_flight: false,
      dormant_frozen: true,
      duplicate_dispatch_while_leased: false,
      archived_rank: 0,
    };
    return m;
  }
  if (readyKind === "immediate" || readyKind === "delayed") {
    m.state = {
      work: readyKind === "immediate" ? "ReadyImmediate" : "ReadyDelayed",
      lease: leaseView,
      timer: "ArmedLiveness",
      dispatch_in_flight: Boolean(dispatchInFlight) || leaseView === "Active",
      dormant_frozen: false,
      duplicate_dispatch_while_leased: false,
      archived_rank: 0,
    };
    return m;
  }
  m.state = {
    work: "Quiescent",
    lease: "Free",
    timer: timer === "ArmedDormantFreeze" ? "ArmedDormantFreeze" : "Disarmed",
    dispatch_in_flight: false,
    dormant_frozen: false,
    duplicate_dispatch_while_leased: false,
    archived_rank: 0,
  };
  return m;
}

/**
 * Drives the unified Ring 0 ILVM `thread_wakeup_scheduler_v1` state machine against any platform
 * adapter Port (`enqueueDispatch`, `armLivenessTimer`, `armDormantFreezeTimer`,
 * `recoverStrandedRunning`, `freezeDormantThread`).
 */
export async function driveIlvmWakeupScheduler({ machine, input, port = {} }) {
  const ilvmPort = {
    async execute(effect, state) {
      try {
        switch (effect.kind) {
          case "EnqueueDispatch": {
            const ok = port.enqueueDispatch ? await port.enqueueDispatch(state) : true;
            return { kind: "EnqueueDispatchOk", value: Boolean(ok) };
          }
          case "ArmLivenessTimer": {
            const ok = port.armLivenessTimer ? await port.armLivenessTimer(state) : true;
            return { kind: "ArmLivenessTimerOk", value: Boolean(ok) };
          }
          case "ArmDormantFreezeTimer": {
            const ok = port.armDormantFreezeTimer ? await port.armDormantFreezeTimer(state) : true;
            return { kind: "ArmDormantFreezeTimerOk", value: Boolean(ok) };
          }
          case "RecoverStrandedRunning": {
            const ok = port.recoverStrandedRunning ? await port.recoverStrandedRunning(state) : true;
            return { kind: "RecoverStrandedRunningOk", value: Boolean(ok) };
          }
          case "FreezeDormantThread": {
            const ok = port.freezeDormantThread ? await port.freezeDormantThread(state) : true;
            return { kind: "FreezeDormantThreadOk", value: Boolean(ok) };
          }
          default:
            return { kind: "Ambiguous" };
        }
      } catch {
        return { kind: "Ambiguous" };
      }
    },
  };
  return driveAsync(machine, input, ilvmPort, { policy: "FailFast", maxSteps: 16 });
}

/**
 * In-Process WakeupPort (0ms extra network hop).
 * Used for single-function Vercel deployments, local tests, and `?sync=1` deterministic execution.
 */
export function createInProcessWakeupPort({ runStep, waitUntil = null }) {
  return {
    mode: "in_process",
    async wake(target, opts = {}) {
      const sync = Boolean(opts.sync);
      const promise = Promise.resolve().then(() => runStep(target));
      if (sync || !waitUntil) {
        const result = await promise;
        return { mode: "in_process_inline", result };
      }
      waitUntil(promise);
      return { mode: "in_process_wait_until", result: null };
    },
  };
}

/**
 * HTTP RPC WakeupPort over the generic Ring 3 `HttpPort` (`http-port.mjs`).
 * Used when the API Ingress plane and Controller Execution plane are physically isolated
 * (e.g. Vercel `api/openma.mjs` -> `api/controller.mjs`, QStash, Vercel Queues, or remote
 * Rust `openma-host --role=controller`).
 */
export function createHttpRpcWakeupPort({
  controllerUrl,
  httpPort,
  authHeaders = {},
  waitUntil = null,
  fetchImpl = undefined,
  timeoutMs = 55_000,
}) {
  return {
    mode: "http_rpc",
    async wake(target, opts = {}) {
      const sync = Boolean(opts.sync);
      const dispatch = () =>
        httpPort.executeHttpRequest(
          {
            url: controllerUrl,
            method: "POST",
            headers: {
              "content-type": "application/json",
              ...authHeaders,
            },
            body: target,
          },
          {
            fetchImpl,
            timeoutMs,
            maxAttempts: 2,
            idempotent: true,
          },
        );

      if (sync || !waitUntil) {
        const resp = await dispatch();
        let parsed = null;
        try {
          parsed = JSON.parse(resp.body);
        } catch {
          parsed = { raw: resp.body };
        }
        return {
          mode: "http_rpc_inline",
          status: resp.status,
          result: parsed?.result ?? parsed,
        };
      }

      waitUntil(
        dispatch().catch((err) => {
          console.error("openma-v2 HttpRpcWakeupPort async dispatch failed (EventLog remains durable):", err);
        }),
      );
      return { mode: "http_rpc_async", result: null };
    },
  };
}

/**
 * Cloudflare Edge WakeupPort: sub-ms `SessionDO /burst` -> `COMPUTE_OFFLOAD` Queue
 * (+ 5s self-disarming `alarm()` liveness fallback), with graceful `ctx.waitUntil` fallback
 * when Queue bindings are absent in minimal local dev.
 */
export function createCloudflareWakeupPort({
  sessionDoNamespace = null,
  hasComputeQueue = false,
  waitUntil = null,
  fallbackRunStep = null,
}) {
  return {
    mode: sessionDoNamespace && hasComputeQueue ? "cf_do_queue" : "cf_wait_until",
    async wake(target) {
      let doBurst = null;
      if (sessionDoNamespace) {
        const doId = sessionDoNamespace.idFromName(`${target.workspace_id}:${target.session_id}`);
        const stub = sessionDoNamespace.get(doId);
        const burstResp = await stub.fetch("https://session-do/burst", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(target),
        });
        doBurst = await burstResp.json();
      }
      if (!hasComputeQueue && fallbackRunStep) {
        const p = Promise.resolve().then(() => fallbackRunStep(target));
        if (waitUntil) {
          waitUntil(p);
        } else {
          await p;
        }
      }
      return {
        mode: sessionDoNamespace && hasComputeQueue ? "cf_do_queue" : "cf_wait_until",
        do_burst: doBurst,
      };
    },
  };
}

/**
 * Polling-Only Noop WakeupPort (`--role=api` behind an independent polling Controller).
 */
export function createNoopWakeupPort() {
  return {
    mode: "noop_polling",
    async wake() {
      return { mode: "noop_polling", result: null };
    },
  };
}
