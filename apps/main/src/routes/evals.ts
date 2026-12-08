// CF eval routes — wires buildEvalRoutes from @open-managed-agents/http-routes
// against the per-request Services bundle and the managed-Session eval deps.
//
// Route bodies live in packages/http-routes/src/evals. We re-build the
// inner Hono sub-app per request because per-request Services resolution
// is per-tenant and inexpensive — same pattern as apps/main/src/index.ts
// uses for buildAgentRoutes (see invokePackage).

import { Hono } from "hono";
import type { Env } from "@open-managed-agents/shared";
import type { Services } from "@open-managed-agents/services";
import { buildEvalRoutes } from "@open-managed-agents/http-routes";
import { readStoredEvalTrajectory } from "@open-managed-agents/evals-runner";
import { cfEvalDeps } from "../eval-runner";

const app = new Hono<{
  Bindings: Env;
  Variables: { tenant_id: string; services: Services };
}>();

// Forward each route through a per-request build of the package's Hono app.
async function dispatch(c: import("hono").Context<{
  Bindings: Env;
  Variables: { tenant_id: string; services: Services };
}>) {
  const services = c.var.services;
  const deps = await cfEvalDeps(c.env, c.var.tenant_id, {
    origin: new URL(c.req.url).origin,
    waitUntil: (task) => c.executionCtx.waitUntil(task),
  });
  const sub = buildEvalRoutes({
    evals: services.evals,
    runtimeFor: () => deps.runtime,
    benchmarksFor: () => deps.benchmarks,
    readUpload: (_tenantId, fileId) => deps.readUpload(fileId),
    readTrajectory: (tenantId, trajectoryId) =>
      readStoredEvalTrajectory(services.kv, tenantId, trajectoryId),
  });
  // Strip the /v1/oma/evals (or /v1/oma/evals) mount prefix so the package's
  // routes (declared as `/runs`, `/runs/:id`) match.
  const url = new URL(c.req.url);
  const stripped = url.pathname.replace(/^\/v1\/(?:oma\/)?evals/, "") || "/";
  url.pathname = stripped;
  const wrapped = new Hono<{ Variables: { tenant_id: string } }>();
  wrapped.use("*", async (innerC, next) => {
    innerC.set("tenant_id" as never, c.var.tenant_id as never);
    await next();
  });
  wrapped.route("/", sub as Parameters<typeof wrapped.route>[1]);
  // Re-construct the request with the stripped URL. ArrayBuffer-clone the
  // body so the sub-app sees an unconsumed stream (the outer Request's
  // body could have been touched by middleware).
  const init: RequestInit = {
    method: c.req.method,
    headers: c.req.raw.headers,
  };
  if (c.req.method !== "GET" && c.req.method !== "HEAD") {
    init.body = await c.req.raw.clone().arrayBuffer();
  }
  return wrapped.fetch(new Request(url, init), c.env, c.executionCtx);
}

app.all("*", dispatch);

export default app;
