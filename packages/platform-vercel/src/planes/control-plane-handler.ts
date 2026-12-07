import type { VercelPlaneHandler, WebFetchApplication } from "./types.js";

export interface VercelApiHandlerOptions {
  loadApi(): Promise<WebFetchApplication>;
  waitUntil?(promise: Promise<unknown>): void;
  /** Optional best-effort wake hint triggered after accepted `POST .../events` commits. */
  onEventAccepted?(request: Request, response: Response): Promise<void> | void;
  onError?(error: unknown): void;
}

const sessionEventsPostPattern = /\/events\/?$/u;

/**
 * Pure Control-Plane API Vercel handler. Forwards all REST/SSE traffic to `loadApi()`
 * without coupling to Runner workers, and optionally nudges a separated Brain Function
 * via `waitUntil` when `POST .../events` returns `2xx`.
 */
export function createVercelApiHandler(
  options: VercelApiHandlerOptions,
): VercelPlaneHandler {
  let api: Promise<WebFetchApplication> | undefined;
  const loadApi = () => api ??= options.loadApi();

  async function handle(request: Request): Promise<Response> {
    const response = await (await loadApi()).fetch(request);
    if (
      options.onEventAccepted
      && request.method === "POST"
      && response.ok
      && sessionEventsPostPattern.test(new URL(request.url).pathname)
    ) {
      const schedule = options.waitUntil ?? ((promise: Promise<unknown>) => void promise);
      schedule(
        Promise.resolve()
          .then(() => options.onEventAccepted!(request, response))
          .catch((error) => {
            options.onError?.(error);
          }),
      );
    }
    return response;
  }

  return {
    tryFetch: handle,
    fetch: handle,
  };
}
