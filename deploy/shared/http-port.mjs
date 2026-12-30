/**
 * Generic Protocol-Agnostic Host HTTP Port (Ring 3) over native `fetch()`, formally driven by
 * the Z3 `PROVED_UNBOUNDED` ILVM `outbound_http_retry_v1` protocol (`INV-S29`, `INV-L29`,
 * `outbound-http-fsm.mjs`, `driveAsync(..., { policy: "FailFast" })`).
 *
 * Single source of truth (`deploy/shared/http-port.mjs`), synced byte-for-byte into
 * `deploy/{vercel,cloudflare}/src/http-port.mjs` and verified zero-drift by `scripts/check-v2.mjs`.
 *
 * Connection pooling & formal guardrails:
 *  - Reuses the host runtime's global `fetch()` so Node 20+ (Vercel) automatically pools
 *    via Undici's global Keep-Alive Agent and Cloudflare Workers automatically pools via
 *    `workerd` / edge proxy HTTP/2 multiplexing (zero redundant userland socket pools).
 *  - Concurrency semaphore permit conservation (`INV_OHR_PERMIT_CONSERVATION`): `AcquirePermit`
 *    and `ReleasePermit` are driven by the ILVM FSM so every terminal outcome (`Succeeded`,
 *    `FailedTerminal`, `FailedAmbiguous`, `Aborted`) releases its permit cleanly.
 *  - Non-idempotent fail-closed safety (`INV_OHR_NON_IDEMPOTENT_NEVER_RETRIES`): `POST`/`PATCH`
 *    without an `Idempotency-Key` header or explicit `idempotent: true` opt-in executes AT MOST
 *    ONCE (`attempts <= 1`) and fails closed (`err.ambiguous = true`, `err.code = "outbound_http_ambiguous"`)
 *    on timeout, transport error, or 5xx instead of blindly replaying irreversible side effects.
 *  - Safe-idempotent bounded retry (`INV_OHR_ATTEMPTS_BOUNDED`): `GET`/`HEAD`/`OPTIONS`/`PUT`/`DELETE`,
 *    requests with `Idempotency-Key`, or explicitly `idempotent: true` calls (e.g. stateless LLM inference)
 *    retry transient `429/500/502/503/504` and transport timeouts up to `Math.min(maxAttempts, 3)`.
 */

import { driveAsync, initialMachine } from "./outbound-http-fsm.mjs";

const DEFAULT_TRANSIENT_STATUSES = new Set([429, 500, 502, 503, 504]);
const SAFE_IDEMPOTENT_METHODS = new Set(["GET", "HEAD", "OPTIONS", "PUT", "DELETE"]);
const MAX_ILVM_ATTEMPTS = 3;

function isTransientHttpStatus(status, retryStatuses) {
  return retryStatuses.has(status);
}

function hasIdempotencyKeyHeader(headers) {
  if (!headers) return false;
  if (typeof headers.get === "function") {
    const v = headers.get("idempotency-key");
    return typeof v === "string" && v.trim().length > 0;
  }
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === "idempotency-key" && typeof v === "string" && v.trim().length > 0) {
      return true;
    }
  }
  return false;
}

/**
 * Classifies an outbound HTTP request into ILVM `SafeIdempotent` vs `NonIdempotent`.
 */
export function classifyOutboundIdempotency(httpSpec, callOpts = {}) {
  if (callOpts.idempotent === true || httpSpec?.idempotent === true) {
    return "SafeIdempotent";
  }
  if (callOpts.idempotent === false || httpSpec?.idempotent === false) {
    return "NonIdempotent";
  }
  const method = String(httpSpec?.method || "POST").toUpperCase();
  if (SAFE_IDEMPOTENT_METHODS.has(method)) {
    return "SafeIdempotent";
  }
  if (hasIdempotencyKeyHeader(httpSpec?.headers)) {
    return "SafeIdempotent";
  }
  return "NonIdempotent";
}

function createSemaphore(limit) {
  if (!Number.isFinite(limit) || limit <= 0) {
    return {
      async acquire() {},
      release() {},
    };
  }
  let inFlight = 0;
  const waiters = [];
  return {
    async acquire(signal) {
      if (signal?.aborted) {
        throw signal.reason || new Error("HTTP request aborted before permit acquisition");
      }
      if (inFlight >= limit) {
        await new Promise((resolve, reject) => {
          const waiter = { resolve, reject, onAbort: null, signal };
          if (signal) {
            waiter.onAbort = () => {
              const idx = waiters.indexOf(waiter);
              if (idx >= 0) waiters.splice(idx, 1);
              reject(signal.reason || new Error("HTTP request aborted while waiting for permit"));
            };
            signal.addEventListener("abort", waiter.onAbort, { once: true });
          }
          waiters.push(waiter);
        });
      }
      inFlight += 1;
    },
    release() {
      inFlight = Math.max(0, inFlight - 1);
      const next = waiters.shift();
      if (next) {
        if (next.onAbort && next.signal) {
          next.signal.removeEventListener("abort", next.onAbort);
        }
        next.resolve();
      }
    },
  };
}

function createAttemptSignal(timeoutMs, externalSignal) {
  const hasTimeout = Number.isFinite(timeoutMs) && timeoutMs > 0;
  const timeoutSignal =
    hasTimeout && typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function"
      ? AbortSignal.timeout(timeoutMs)
      : null;

  if (timeoutSignal && externalSignal && typeof AbortSignal.any === "function") {
    return { signal: AbortSignal.any([timeoutSignal, externalSignal]), cleanup: () => {} };
  }
  if (timeoutSignal) {
    return { signal: timeoutSignal, cleanup: () => {} };
  }
  if (hasTimeout && typeof AbortController !== "undefined") {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(new Error(`HTTP timeout after ${timeoutMs}ms`)), timeoutMs);
    if (externalSignal) {
      if (externalSignal.aborted) {
        ctrl.abort(externalSignal.reason);
      } else {
        externalSignal.addEventListener("abort", () => ctrl.abort(externalSignal.reason), {
          once: true,
        });
      }
    }
    return { signal: ctrl.signal, cleanup: () => clearTimeout(timer) };
  }
  return { signal: externalSignal, cleanup: () => {} };
}

async function sleepCancellable(ms, externalSignal) {
  if (!Number.isFinite(ms) || ms <= 0) {
    return !externalSignal?.aborted;
  }
  if (externalSignal?.aborted) {
    return false;
  }
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      if (externalSignal) {
        externalSignal.removeEventListener("abort", onAbort);
      }
      resolve(true);
    }, ms);
    if (externalSignal) {
      externalSignal.addEventListener("abort", onAbort, { once: true });
    }
  });
}

/**
 * Creates a reusable Ring 3 Host HTTP Port with isolate-level concurrency limiting
 * (`maxInFlight`), per-attempt timeout (`defaultTimeoutMs`), and ILVM-verified
 * idempotency-aware retry / fail-closed `Ambiguous` handling (`INV-S29`, `INV-L29`).
 */
export function createHttpPort({
  maxAttempts = 3,
  defaultTimeoutMs = 60_000,
  maxInFlight = 16,
  backoffBaseMs = 0,
  fetchImpl = undefined,
  retryStatuses = DEFAULT_TRANSIENT_STATUSES,
} = {}) {
  const semaphore = createSemaphore(maxInFlight);

  async function executeHttpRequest(httpSpec, callOpts = {}) {
    const resolvedFetch = callOpts.fetchImpl || fetchImpl || globalThis.fetch;
    const rawCap = Number(callOpts.maxAttempts ?? maxAttempts);
    const attemptsCap = Math.max(1, Math.min(Number.isFinite(rawCap) ? rawCap : 1, MAX_ILVM_ATTEMPTS));
    const timeoutMs = callOpts.timeoutMs ?? defaultTimeoutMs;
    const statuses = callOpts.retryStatuses ?? retryStatuses;
    const retryBackoffMs = callOpts.backoffBaseMs ?? backoffBaseMs;
    const externalSignal = callOpts.signal;
    const onTransition = callOpts.onTransition;

    const method = String(httpSpec.method || "POST").toUpperCase();
    const headers = httpSpec.headers || {};
    const serializedBody =
      httpSpec.body === undefined || httpSpec.body === null
        ? undefined
        : typeof httpSpec.body === "string"
          ? httpSpec.body
          : JSON.stringify(httpSpec.body);

    const idempotencyClass = classifyOutboundIdempotency(httpSpec, callOpts);
    let machine = initialMachine();
    let permitAcquired = false;
    let successResp = null;
    let lastErr = null;

    const port = {
      async execute(effect) {
        switch (effect.kind) {
          case "AcquirePermit": {
            try {
              await semaphore.acquire(externalSignal);
              permitAcquired = true;
              return { kind: "AcquirePermitOk", value: true };
            } catch (err) {
              lastErr = err;
              return { kind: "Rejected" };
            }
          }
          case "SendHttpAttempt": {
            const { signal, cleanup } = createAttemptSignal(timeoutMs, externalSignal);
            let respStatus = 0;
            try {
              const resp = await resolvedFetch(httpSpec.url, {
                method,
                headers,
                body: serializedBody,
                signal,
              });
              respStatus = resp.status;
              const contentType = resp.headers.get("content-type") || "application/json";
              const body = await resp.text();
              if (resp.ok) {
                successResp = {
                  status: respStatus,
                  contentType,
                  headers: resp.headers,
                  body,
                };
                return { kind: "SendHttpAttemptOk", value: "RespOk" };
              }
              lastErr = new Error(
                `HTTP ${respStatus} ${method} ${httpSpec.url}: ${body.slice(0, 300)}`,
              );
              lastErr.status = respStatus;
              if (externalSignal?.aborted) {
                return { kind: "SendHttpAttemptOk", value: "RespAborted" };
              }
              if (idempotencyClass === "NonIdempotent") {
                if (respStatus >= 500) {
                  return { kind: "Ambiguous" };
                }
                return { kind: "SendHttpAttemptOk", value: "RespPermanentError" };
              }
              if (isTransientHttpStatus(respStatus, statuses)) {
                return { kind: "SendHttpAttemptOk", value: "RespRetryable" };
              }
              return { kind: "SendHttpAttemptOk", value: "RespPermanentError" };
            } catch (err) {
              lastErr = err;
              if (externalSignal?.aborted) {
                return { kind: "SendHttpAttemptOk", value: "RespAborted" };
              }
              // Network reset / timeout after request dispatch is Ambiguous:
              // SafeIdempotent retries within budget; NonIdempotent fails closed!
              return { kind: "Ambiguous" };
            } finally {
              cleanup();
            }
          }
          case "WaitRetryBackoff": {
            if (externalSignal?.aborted) {
              return { kind: "WaitRetryBackoffOk", value: "BackoffAborted" };
            }
            if (machine.state.attempts_made >= attemptsCap) {
              return { kind: "WaitRetryBackoffOk", value: "BudgetExhausted" };
            }
            const delayMs = retryBackoffMs > 0 ? retryBackoffMs * machine.state.attempts_made : 0;
            const ok = await sleepCancellable(delayMs, externalSignal);
            return {
              kind: "WaitRetryBackoffOk",
              value: ok ? "RetryNow" : "BackoffAborted",
            };
          }
          case "ReleasePermit": {
            if (permitAcquired) {
              permitAcquired = false;
              semaphore.release();
            }
            return { kind: "ReleasePermitOk", value: true };
          }
          default:
            return { kind: "Rejected" };
        }
      },
    };

    const driveOpts = {
      policy: "FailFast",
      maxSteps: 8,
      onTransition: onTransition ? (_input, m) => onTransition(m) : undefined,
    };

    try {
      const startInput =
        idempotencyClass === "SafeIdempotent"
          ? { kind: "StartStartIdempotent" }
          : { kind: "StartStartNonIdempotent" };
      machine = (await driveAsync(machine, startInput, port, driveOpts)).machine;

      while (machine.state.terminal_rank === 0) {
        if (machine.state.phase === "PermitHeld") {
          machine = (await driveAsync(machine, { kind: "StartSendAttempt" }, port, driveOpts)).machine;
        } else if (machine.state.phase === "BackingOff") {
          machine = (await driveAsync(machine, { kind: "StartBackoffForRetry" }, port, driveOpts)).machine;
        } else if (machine.state.phase === "ReleasingPermit") {
          machine = (
            await driveAsync(machine, { kind: "StartFinishReleasePermit" }, port, driveOpts)
          ).machine;
        } else {
          break;
        }
      }
    } finally {
      if (permitAcquired) {
        permitAcquired = false;
        semaphore.release();
      }
    }

    if (machine.state.phase === "Succeeded" && successResp) {
      return {
        ...successResp,
        attempts: machine.state.attempts_made,
        idempotency: idempotencyClass,
      };
    }

    if (machine.state.phase === "FailedAmbiguous") {
      const err =
        lastErr instanceof Error
          ? lastErr
          : new Error(`Ambiguous non-idempotent HTTP ${method} ${httpSpec.url}`);
      err.ambiguous = true;
      err.code = "outbound_http_ambiguous";
      err.attempts = machine.state.attempts_made;
      err.idempotency = idempotencyClass;
      throw err;
    }

    const finalErr =
      lastErr instanceof Error
        ? lastErr
        : new Error(`HTTP request ${method} ${httpSpec.url} failed (${machine.state.phase})`);
    finalErr.attempts = machine.state.attempts_made;
    finalErr.idempotency = idempotencyClass;
    throw finalErr;
  }

  /**
   * Generic Sans-I/O Ring 1 WASM <-> Host `fetch()` round-trip driver.
   * Works identically for any Ring 1 wire protocol (LLM, MCP HTTP, ServerTool, OAuth, Bonds).
   * Stateless `build_llm_request` inference calls default to `SafeIdempotent`; other mutating
   * POST calls default to `NonIdempotent` unless carrying `Idempotency-Key` or `idempotent: true`.
   */
  async function executeWasmHttpCall({
    dispatchWasm,
    buildRequest,
    parseRequest,
    maxAttempts: overrideAttempts,
    timeoutMs,
    idempotent,
    fetchImpl: overrideFetch,
    signal,
  }) {
    const { parsed: buildRes, elapsedMs: buildMs } = dispatchWasm(buildRequest);
    if (!buildRes.ok) {
      throw new Error(`WASM ${buildRequest.op} failed: ${buildRes.error}`);
    }
    const httpSpec = buildRes.result?.http_request;
    if (!httpSpec || typeof httpSpec.url !== "string") {
      throw new Error(`WASM ${buildRequest.op} did not return a valid http_request blueprint`);
    }

    const resolvedIdempotent =
      idempotent !== undefined ? idempotent : buildRequest?.op === "build_llm_request";

    const httpResp = await executeHttpRequest(httpSpec, {
      maxAttempts: overrideAttempts,
      timeoutMs,
      idempotent: resolvedIdempotent,
      fetchImpl: overrideFetch,
      signal,
    });

    const parseReq =
      typeof parseRequest === "function" ? parseRequest(httpResp) : parseRequest;
    const { parsed: parseRes, elapsedMs: parseMs } = dispatchWasm(parseReq);
    if (!parseRes.ok) {
      throw new Error(`WASM ${parseReq.op} failed: ${parseRes.error}`);
    }

    return {
      ...parseRes.result,
      http_attempts: httpResp.attempts,
      wasm_codec_ms: Number((buildMs + parseMs).toFixed(3)),
    };
  }

  return {
    executeHttpRequest,
    executeWasmHttpCall,
  };
}

const defaultHttpPort = createHttpPort();

export const executeHttpRequest = defaultHttpPort.executeHttpRequest;
export const executeWasmHttpCall = defaultHttpPort.executeWasmHttpCall;
