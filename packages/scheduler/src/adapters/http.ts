// HTTP Cron dispatcher adapter — Web Fetch Request -> Response boundary for
// externally triggered schedules (Vercel Cron, Fly scheduled machines,
// Kubernetes CronJobs, GitHub Actions, etc.). Zero Node-only imports so it
// runs identically on Node, Cloudflare Workers, and edge runtimes.

import type { ScheduleRunOutcome, Scheduler } from "../ports";

export interface HttpCronDispatcherOptions {
  scheduler: Pick<Scheduler, "list" | "run" | "dispatch">;
  /** Shared bearer secret (`Authorization: Bearer <secret>`). When empty/unset,
   *  requests fail closed with HTTP 503 `cron_not_configured`. */
  secret?: string;
  /** Default cron expression dispatched when neither `?job=` nor `?cron=` is provided. */
  defaultCron?: string;
  /** Optional hook for structured error reporting. */
  onError?: (error: unknown) => void;
}

function constantTimeEqual(a: string, b: string): boolean {
  const enc = new TextEncoder();
  const ab = enc.encode(a);
  const bb = enc.encode(b);
  const len = Math.max(ab.length, bb.length);
  let diff = ab.length ^ bb.length;
  for (let i = 0; i < len; i += 1) {
    diff |= (ab[i] ?? 0) ^ (bb[i] ?? 0);
  }
  return diff === 0;
}

function bearerMatches(authorization: string | null, expectedSecret: string): boolean {
  if (authorization === null || !authorization.startsWith("Bearer ")) return false;
  return constantTimeEqual(authorization.slice("Bearer ".length), expectedSecret);
}

function summarize(outcome: ScheduleRunOutcome): Record<string, unknown> {
  if (outcome.status === "failed") {
    return {
      job: outcome.job,
      status: outcome.status,
      duration_ms: outcome.durationMs,
      error: outcome.error instanceof Error ? outcome.error.message : String(outcome.error),
    };
  }
  if (outcome.status === "skipped") {
    return {
      job: outcome.job,
      status: outcome.status,
      reason: outcome.reason,
    };
  }
  return {
    job: outcome.job,
    status: outcome.status,
    duration_ms: outcome.durationMs,
  };
}

export function createHttpCronDispatcher(
  opts: HttpCronDispatcherOptions,
): (request: Request) => Promise<Response> {
  const defaultCron = opts.defaultCron ?? "* * * * *";

  return async (request: Request): Promise<Response> => {
    if (request.method !== "GET" && request.method !== "POST") {
      return Response.json(
        { error: "method_not_allowed" },
        { status: 405, headers: { allow: "GET, POST", "cache-control": "no-store" } },
      );
    }

    const secret = opts.secret?.trim();
    if (!secret) {
      return Response.json(
        { error: "cron_not_configured" },
        { status: 503, headers: { "cache-control": "no-store" } },
      );
    }
    if (!bearerMatches(request.headers.get("authorization"), secret)) {
      return Response.json(
        { error: "unauthorized" },
        { status: 401, headers: { "www-authenticate": "Bearer", "cache-control": "no-store" } },
      );
    }

    const url = new URL(request.url);
    const jobName = url.searchParams.get("job")?.trim();
    const cronExpr = url.searchParams.get("cron")?.trim();
    const force = url.searchParams.get("force") === "1" || url.searchParams.get("force") === "true";

    try {
      let outcomes: ScheduleRunOutcome[];
      if (jobName) {
        const known = opts.scheduler.list().some((j) => j.name === jobName);
        if (!known) {
          return Response.json(
            { error: "unknown_job", job: jobName },
            { status: 404, headers: { "cache-control": "no-store" } },
          );
        }
        outcomes = [await opts.scheduler.run(jobName, { signal: request.signal, force })];
      } else {
        outcomes = await opts.scheduler.dispatch(cronExpr || defaultCron, {
          signal: request.signal,
          force,
        });
      }

      const hasFailure = outcomes.some((o) => o.status === "failed");
      return Response.json(
        {
          ok: !hasFailure,
          outcomes: outcomes.map(summarize),
        },
        { status: hasFailure ? 500 : 200, headers: { "cache-control": "no-store" } },
      );
    } catch (error) {
      opts.onError?.(error);
      return Response.json(
        { error: "cron_dispatch_failed" },
        { status: 500, headers: { "cache-control": "no-store" } },
      );
    }
  };
}
