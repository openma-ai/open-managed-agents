import { timingSafeEqual } from "node:crypto";

export interface WebFetchApplication {
  fetch(request: Request): Response | Promise<Response>;
}

export interface VercelWakeupDrainer {
  drainDueWakeups(signal?: AbortSignal): Promise<{ fired: number; remaining: number }>;
}

export interface VercelToolDrainer {
  drainTools(signal?: AbortSignal): Promise<{ drained: number; hasMoreHint?: boolean }>;
}

export interface VercelPlaneHandler extends WebFetchApplication {
  /** Handle routes owned by this plane; return `null` to pass through to subsequent handlers. */
  tryFetch(request: Request): Promise<Response | null>;
}

/** Compose multiple independent Vercel plane handlers in priority order into one HTTP boundary. */
export function composeVercelHandlers(...handlers: readonly VercelPlaneHandler[]): VercelPlaneHandler {
  return {
    async tryFetch(request) {
      for (const handler of handlers) {
        const response = await handler.tryFetch(request);
        if (response !== null) return response;
      }
      return null;
    },
    async fetch(request) {
      return (await this.tryFetch(request)) ?? jsonResponse({ error: "not_found" }, 404);
    },
  };
}

export function jsonResponse(
  body: unknown,
  status: number,
  headers?: Record<string, string>,
): Response {
  return Response.json(body, {
    status,
    headers: {
      "cache-control": "no-store",
      ...headers,
    },
  });
}

export function methodNotAllowed(method: string): Response {
  return jsonResponse({ error: "method_not_allowed" }, 405, { allow: method });
}

export function sameBearerSecret(actual: string | null, expected: string): boolean {
  const prefix = "Bearer ";
  if (actual === null || !actual.startsWith(prefix)) return false;
  const actualBytes = Buffer.from(actual.slice(prefix.length));
  const expectedBytes = Buffer.from(expected);
  return actualBytes.length === expectedBytes.length
    && timingSafeEqual(actualBytes, expectedBytes);
}

export function headersRecord(headers: Headers): Record<string, string> {
  return Object.fromEntries(headers.entries());
}

export async function withTimeout<T>(
  requestSignal: AbortSignal,
  timeoutMs: number,
  operation: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  const abortFromRequest = () => controller.abort(requestSignal.reason);
  if (requestSignal.aborted) abortFromRequest();
  else requestSignal.addEventListener("abort", abortFromRequest, { once: true });
  const timeout = setTimeout(() => {
    controller.abort(new DOMException("Vercel poll deadline reached", "TimeoutError"));
  }, timeoutMs);
  try {
    return await operation(controller.signal);
  } finally {
    clearTimeout(timeout);
    requestSignal.removeEventListener("abort", abortFromRequest);
  }
}

export function assertValidPollTimeoutMs(pollTimeoutMs: number | undefined): number {
  const resolved = pollTimeoutMs ?? 20_000;
  if (!Number.isSafeInteger(resolved) || resolved <= 0) {
    throw new RangeError("pollTimeoutMs must be a positive integer");
  }
  return resolved;
}
