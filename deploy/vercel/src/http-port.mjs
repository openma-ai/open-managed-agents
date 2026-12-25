/**
 * Generic Protocol-Agnostic Host HTTP Port (Ring 3) over native `fetch()`.
 *
 * Single source of truth (`deploy/shared/http-port.mjs`), synced byte-for-byte into
 * `deploy/{vercel,cloudflare}/src/http-port.mjs` and verified zero-drift by `scripts/check-v2.mjs`.
 *
 * Connection pooling & guardrails:
 *  - Reuses the host runtime's global `fetch()` so Node 20+ (Vercel) automatically pools
 *    via Undici's global Keep-Alive Agent and Cloudflare Workers automatically pools via
 *    `workerd` / edge proxy HTTP/2 multiplexing (zero redundant userland socket pools).
 *  - Enforces per-attempt `timeoutMs` (`AbortSignal.timeout`) to prevent hung upstream
 *    connections from starving Undici pools or Cloudflare's 6-subrequest concurrency ceiling.
 *  - Enforces an optional isolate-local `maxInFlight` concurrency semaphore (e.g. `5` on
 *    Cloudflare Workers, `16` on Vercel Serverless).
 *  - Knows ZERO protocol semantics (works identically for LLM, MCP HTTP, ServerTool, OAuth).
 */

const DEFAULT_TRANSIENT_STATUSES = new Set([429, 500, 502, 503, 504]);

function isTransientHttpStatus(status, retryStatuses) {
  return retryStatuses.has(status);
}

function createSemaphore(limit) {
  if (!Number.isFinite(limit) || limit <= 0) {
    return {
      async run(fn) {
        return fn();
      },
    };
  }
  let inFlight = 0;
  const waiters = [];
  return {
    async run(fn) {
      if (inFlight >= limit) {
        await new Promise((resolve) => waiters.push(resolve));
      }
      inFlight += 1;
      try {
        return await fn();
      } finally {
        inFlight -= 1;
        const next = waiters.shift();
        if (next) next();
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

/**
 * Creates a reusable Ring 3 Host HTTP Port with isolate-level concurrency limiting
 * (`maxInFlight`), per-attempt timeout (`defaultTimeoutMs`), and bounded transient retries.
 */
export function createHttpPort({
  maxAttempts = 3,
  defaultTimeoutMs = 60_000,
  maxInFlight = 16,
  fetchImpl = undefined,
  retryStatuses = DEFAULT_TRANSIENT_STATUSES,
} = {}) {
  const semaphore = createSemaphore(maxInFlight);

  async function executeHttpRequest(httpSpec, callOpts = {}) {
    const resolvedFetch = callOpts.fetchImpl || fetchImpl || globalThis.fetch;
    const attemptsCap = callOpts.maxAttempts ?? maxAttempts;
    const timeoutMs = callOpts.timeoutMs ?? defaultTimeoutMs;
    const statuses = callOpts.retryStatuses ?? retryStatuses;
    const externalSignal = callOpts.signal;

    const method = httpSpec.method || "POST";
    const headers = httpSpec.headers || {};
    const serializedBody =
      httpSpec.body === undefined || httpSpec.body === null
        ? undefined
        : typeof httpSpec.body === "string"
          ? httpSpec.body
          : JSON.stringify(httpSpec.body);

    return semaphore.run(async () => {
      let lastErr = null;
      let respStatus = 0;

      for (let attempt = 1; attempt <= attemptsCap; attempt += 1) {
        const { signal, cleanup } = createAttemptSignal(timeoutMs, externalSignal);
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
            return {
              status: respStatus,
              contentType,
              headers: resp.headers,
              body,
              attempts: attempt,
            };
          }
          lastErr = new Error(
            `HTTP ${respStatus} ${method} ${httpSpec.url}: ${body.slice(0, 300)}`,
          );
          if (!isTransientHttpStatus(respStatus, statuses) || attempt === attemptsCap) {
            throw lastErr;
          }
        } catch (err) {
          lastErr = err;
          if (
            externalSignal?.aborted ||
            attempt === attemptsCap ||
            (respStatus > 0 && !isTransientHttpStatus(respStatus, statuses))
          ) {
            throw err;
          }
        } finally {
          cleanup();
        }
      }
      throw lastErr || new Error(`HTTP request failed after ${attemptsCap} attempts`);
    });
  }

  /**
   * Generic Sans-I/O Ring 1 WASM <-> Host `fetch()` round-trip driver.
   * Works identically for any Ring 1 wire protocol (LLM, MCP HTTP, ServerTool, OAuth, Bonds).
   */
  async function executeWasmHttpCall({
    dispatchWasm,
    buildRequest,
    parseRequest,
    maxAttempts: overrideAttempts,
    timeoutMs,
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

    const httpResp = await executeHttpRequest(httpSpec, {
      maxAttempts: overrideAttempts,
      timeoutMs,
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
