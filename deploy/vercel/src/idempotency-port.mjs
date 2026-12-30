/**
 * Open Managed Agents v2 — Unified Cloud ILVM HTTP Idempotency Port (`deploy/shared/idempotency-port.mjs`).
 *
 * Driven directly by the Z3 `PROVED_UNBOUNDED` ILVM `http_idempotency_v1` protocol (`INV-S25`, `INV-L25`,
 * `idempotency-fsm.mjs`, `driveAsync(..., { policy: "FailFast" })`).
 *
 * Shared byte-for-byte between:
 *  - Cloudflare Workers (`deploy/cloudflare/src/d1-storage-port.mjs` -> outer `http_idempotency` D1 table)
 *  - Vercel Serverless (`deploy/vercel/src/pg-storage-port.mjs` -> outer `http_idempotency` PG table)
 *
 * Strictly outside the 16+2 Pure Kernel tables (AGENTS.md §2.1).
 */

import { errorResp, jsonResp } from "./auth-shell.mjs";
import { driveAsync, initialMachine } from "./idempotency-fsm.mjs";

export const DEFAULT_IDEM_TTL_MS = 86_400_000; // 24 hours
const DEFAULT_MAX_MEMORY_ENTRIES = 4_096;

/**
 * Atomic in-memory fallback store used when a custom test harness omits `storage.idempotency`.
 */
export function createInMemoryIdempotencyStore({
  ttlMs = DEFAULT_IDEM_TTL_MS,
  maxEntries = DEFAULT_MAX_MEMORY_ENTRIES,
} = {}) {
  const map = new Map();
  const makeKey = (ws, method, path, idemKey) => `${ws}\0${method}\0${path}\0${idemKey}`;

  const sweep = (nowMs) => {
    for (const [k, v] of map.entries()) {
      if (v.expiresAtMs <= nowMs) map.delete(k);
    }
    while (map.size >= maxEntries) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) break;
      map.delete(oldest);
    }
  };

  return {
    async claimSlot(workspaceId, method, path, idemKey, requestHash, nowMs = Date.now()) {
      sweep(nowMs);
      const k = makeKey(workspaceId, method, path, idemKey);
      const existing = map.get(k);
      if (existing && existing.expiresAtMs > nowMs) {
        if (existing.requestHash !== requestHash) {
          return { decision: "ConflictFingerprint", cached: null };
        }
        if (existing.state === "in_flight") {
          return { decision: "ConflictInFlight", cached: null };
        }
        if (existing.state === "committed") {
          return { decision: "ReplayCached", cached: existing.cached };
        }
        return { decision: "ConflictAmbiguous", cached: null };
      }
      map.set(k, {
        requestHash,
        state: "in_flight",
        cached: null,
        expiresAtMs: nowMs + ttlMs,
      });
      return { decision: "ClaimedNew", cached: null };
    },

    async commitSlot(workspaceId, method, path, idemKey, cached, nowMs = Date.now()) {
      const k = makeKey(workspaceId, method, path, idemKey);
      const existing = map.get(k);
      if (!existing || existing.state !== "in_flight") return false;
      existing.state = "committed";
      existing.cached = cached;
      existing.expiresAtMs = nowMs + ttlMs;
      return true;
    },

    async releaseSlot(workspaceId, method, path, idemKey) {
      const k = makeKey(workspaceId, method, path, idemKey);
      const existing = map.get(k);
      if (!existing || existing.state !== "in_flight") return false;
      map.delete(k);
      return true;
    },

    async markAmbiguous(workspaceId, method, path, idemKey, nowMs = Date.now()) {
      const k = makeKey(workspaceId, method, path, idemKey);
      const existing = map.get(k);
      if (!existing || existing.state !== "in_flight") return false;
      existing.state = "ambiguous";
      existing.cached = null;
      existing.expiresAtMs = nowMs + ttlMs;
      return true;
    },
  };
}

/**
 * Executes an HTTP mutating route handler strictly under the ILVM `http_idempotency_v1` FSM.
 *
 * `executeEffect()` must resolve to one of:
 *   - `{ outcome: "commit", status, body, headers? }`
 *   - `{ outcome: "reject_pre_effect", status, body, headers? }` (releases `InFlight` back to `Empty`)
 *   - `{ outcome: "ambiguous", status, body, headers? }` (seals `AmbiguousSealed`, forbidding blind replay)
 */
export async function executeCloudIdempotent({
  store,
  workspaceId,
  method,
  path,
  idemKey,
  requestHash,
  executeEffect,
  onTransition,
}) {
  let replayedCached = null;
  let errorPayload = null;
  let extraHeaders = {};

  const port = {
    async execute(effect) {
      try {
        switch (effect.kind) {
          case "ClaimIdempotencySlot": {
            const res = await store.claimSlot(
              workspaceId,
              method,
              path,
              idemKey,
              requestHash,
              Date.now(),
            );
            if (res?.cached) replayedCached = res.cached;
            return {
              kind: "ClaimIdempotencySlotOk",
              value: res?.decision || "ClaimedNew",
            };
          }
          case "LoadCachedResponse": {
            if (!replayedCached) return { kind: "Rejected" };
            return { kind: "LoadCachedResponseOk", value: replayedCached };
          }
          case "ExecuteSideEffect": {
            const res = await executeEffect();
            if (res?.headers && typeof res.headers === "object") {
              extraHeaders = res.headers;
            }
            if (res?.outcome === "commit") {
              return {
                kind: "ExecuteSideEffectOk",
                value: { status: Number(res.status || 200), body: res.body },
              };
            }
            if (res?.outcome === "reject_pre_effect") {
              errorPayload = { status: Number(res.status || 400), body: res.body };
              return { kind: "Rejected" };
            }
            errorPayload = {
              status: Number(res?.status || 500),
              body: res?.body || {
                error: { code: "idempotency_key_ambiguous", message: "ambiguous mutation failure" },
              },
            };
            return { kind: "Ambiguous" };
          }
          case "CommitCachedResponse": {
            const ok = await store.commitSlot(
              workspaceId,
              method,
              path,
              idemKey,
              effect.resp,
              Date.now(),
            );
            return ok ? { kind: "CommitCachedResponseOk", value: true } : { kind: "Ambiguous" };
          }
          case "ReleaseInFlightSlot": {
            const ok = await store.releaseSlot(workspaceId, method, path, idemKey);
            return { kind: "ReleaseInFlightSlotOk", value: Boolean(ok) };
          }
          case "MarkSlotAmbiguous": {
            const ok = await store.markAmbiguous(workspaceId, method, path, idemKey, Date.now());
            return { kind: "MarkSlotAmbiguousOk", value: Boolean(ok) };
          }
          default:
            return { kind: "Ambiguous" };
        }
      } catch (err) {
        errorPayload ||= {
          status: Number(err?.status || 500),
          body: {
            error: {
              code: err?.code || "idempotency_storage_error",
              message: String(err?.message || err),
            },
          },
        };
        return { kind: "Ambiguous" };
      }
    },
  };

  let { machine } = await driveAsync(
    initialMachine(),
    { kind: "StartHandleRequest" },
    port,
    { policy: "FailFast", maxSteps: 12, onTransition },
  );

  if (machine.state.phase === "Releasing") {
    const fin = await driveAsync(
      machine,
      { kind: "StartReleaseAbortedSlot" },
      port,
      { policy: "FailFast", maxSteps: 4, onTransition },
    );
    machine = fin.machine;
  } else if (machine.state.phase === "MarkingAmbiguous") {
    const fin = await driveAsync(
      machine,
      { kind: "StartFinalizeAmbiguousSlot" },
      port,
      { policy: "FailFast", maxSteps: 4, onTransition },
    );
    machine = fin.machine;
  }

  const st = machine.state;
  if (st.outcome === "ExecutedAndCommitted" && st.cached_response) {
    return jsonResp(st.cached_response.body, st.cached_response.status, extraHeaders);
  }
  if (st.outcome === "ReplayedCached" && st.cached_response) {
    return jsonResp(st.cached_response.body, st.cached_response.status, {
      "idempotency-replayed": "true",
    });
  }
  if (st.outcome === "RejectedFingerprintConflict") {
    return errorResp(
      409,
      "idempotency_key_conflict",
      "Idempotency-Key was previously used with a different request payload",
    );
  }
  if (st.outcome === "RejectedInFlight") {
    return jsonResp(
      {
        error: {
          code: "idempotency_key_in_flight",
          message: "A request with this Idempotency-Key is currently in progress; retry shortly",
        },
      },
      409,
      { "retry-after": "1" },
    );
  }
  if (st.outcome === "RejectedAmbiguous") {
    return errorResp(
      409,
      "idempotency_key_ambiguous",
      "Prior request with this Idempotency-Key ended ambiguously; inspect resource state before retrying with a new key",
    );
  }
  if (errorPayload) {
    return jsonResp(errorPayload.body, errorPayload.status, extraHeaders);
  }
  return errorResp(500, "idempotency_internal", `idempotency FSM ended in ${st.phase}/${st.outcome}`);
}
