import { handleWorkPhysicalObservation, WORK_PHYSICAL_OBSERVATION_ROUTE } from "./runtime/work-physical-observation";
/**
 * Agent Worker — per-environment session runtime.
 *
 * Each environment gets its own agent worker with a custom container image.
 * This worker exports SessionDO + Sandbox and routes incoming requests
 * from the main worker to the appropriate SessionDO instance.
 */

import { Hono } from "hono";
import { configuredCfEnvironmentWorker } from "./runtime/cf-environment-worker";
import { CF_WORK_DISPATCH_PATH, dispatchCfWorkRunnerRequest } from "./runtime/cf-work-runner-entry";
import type { CfSessionWorkQueueMessage, Env } from "@open-managed-agents/shared";
import { handleSessionWorkQueueBatch } from "./runtime/cf-work-queue-consumer";
import {
  allocateTenantShardStub,
  parseTenantShardKey,
  resolveTenantDirectoryStub,
  resolveTenantShardStub,
  type TenantShardDescriptor,
} from "./runtime/tenant-shard-do";
import { S3Gateway as CloudflareS3Gateway } from "@cloudflare/sandbox";
import { missingS3fsFolderMarker } from "./runtime/s3-folder-marker-compat";

// --- Register harnesses ---
import { registerCoreHarnesses } from "@open-managed-agents/agent-harness";
import { reclaimCloudflareOrphanSandboxes, SANDBOX_ORPHAN_RECLAIM_PATH } from "./runtime/sandbox-orphan-reclaim";
registerCoreHarnesses();

// --- Export DO classes (required by wrangler) ---
export { SessionDO } from "./runtime/session-do";
export { TenantShardDO } from "./runtime/tenant-shard-do";
export { OmaSandbox as Sandbox, OmaOutbound } from "./oma-sandbox";
// Operator catalog images (SANDBOX_IMAGES): one container class per image.
export * from "./operator-sandboxes";

// Sandbox SDK 1.0 helpers — DirectoryBackup / S3Mount reach these via ctx.exports.
export { DirectoryBackupGateway } from "@cloudflare/sandbox";
export class S3Gateway extends CloudflareS3Gateway {
  override async fetch(request: Request): Promise<Response> {
    const marker = missingS3fsFolderMarker(request, (this.ctx as unknown as { props: unknown }).props);
    return marker ?? await super.fetch(request);
  }
}

// Legacy no-op stubs kept for older imports / tests.
export { outbound, outboundByHost } from "./outbound";

// --- HTTP app: thin router to SessionDO ---
const app = new Hono<{ Bindings: Env }>();

app.all(WORK_PHYSICAL_OBSERVATION_ROUTE, c => handleWorkPhysicalObservation(c.req.raw, c.env));
app.get("/health", (c) => c.json({ status: "ok", version: "2" }));
app.post(CF_WORK_DISPATCH_PATH, (c) => dispatchCfWorkRunnerRequest(c.req.raw, c.env));
app.post("/__internal/work/webhook", async (c) => {
  try {
    const worker = configuredCfEnvironmentWorker(c.env);
    const result = worker.handleWebhook({ body: await c.req.text(), headers: Object.fromEntries(c.req.raw.headers), waitUntil: promise => c.executionCtx.waitUntil(promise) });
    return c.json(result);
  } catch { return c.json({ error: "Work webhook rejected or unconfigured" }, 403); }
});

// The apps/main cron (service binding): drain the sandbox orphan queue.
app.post(SANDBOX_ORPHAN_RECLAIM_PATH, async (c) =>
  c.json(await reclaimCloudflareOrphanSandboxes(c.env, (message) => console.warn(`[sandbox-orphan-reclaim] ${message}`))));

// /__internal/prepare-env, /__internal/prep-tick, /__internal/prep-debug,
// and the buildInstallScript helper were removed when the per-env CI build
// (image_strategy=dockerfile) became the only build path. The lazy-prepare
// branch they fed (base_snapshot) was reverted; see apps/main/src/routes/
// environments.ts pickStrategy for the rationale.

// Multi-session single-tenant auto-scaling shard DO routing (ADR 0019):
// Hard invariant: 1 DO serves at most 1 tenant (`${workspaceId}#<index>`).
// Directory shard `#0` tracks 6D pressure (active sessions, in-flight slots,
// SQLite bytes, hot cache bytes, total sessions, WebSockets), packs low traffic
// onto `#0` (letting higher shards hibernate at $0), spreads bursts via least-loaded,
// and auto-scales out to `#(N+1)` with zero resharding via immutable `x-oma-shard-key`.
app.all("/tenants/:workspaceId/sessions", async (c) => {
  if (!c.env.TENANT_SHARD_DO) {
    return c.json({ error: "TENANT_SHARD_DO binding is not configured" }, 503);
  }
  const workspaceId = c.req.param("workspaceId");
  const pinnedShardKey = c.req.header("x-oma-shard-key") ?? c.req.query("shard_key");
  const headers = new Headers(c.req.raw.headers);
  headers.set("x-oma-workspace-id", workspaceId);
  const url = new URL(c.req.url);

  if (pinnedShardKey || c.req.method !== "GET") {
    try {
      const { shardKey, stub } = resolveTenantShardStub(c.env.TENANT_SHARD_DO, {
        workspaceId,
        pinnedShardKey,
      });
      headers.set("x-oma-shard-key", shardKey);
      return stub.fetch(
        new Request(`http://internal/sessions${url.search}`, {
          method: c.req.method,
          headers,
          body: c.req.method !== "GET" && c.req.method !== "HEAD" ? c.req.raw.body : undefined,
        }),
      );
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : "invalid_shard_key" }, 403);
    }
  }

  // Discover all dynamically auto-scaled shards for this tenant from directory shard #0.
  const directory = resolveTenantDirectoryStub(c.env.TENANT_SHARD_DO, workspaceId);
  const shardsRes = await directory.stub.fetch(
    new Request("http://internal/__internal/shards", { method: "GET", headers }),
  );
  const shardsBody = shardsRes.ok
    ? ((await shardsRes.json()) as { shards?: TenantShardDescriptor[] })
    : { shards: [] };
  const shardKeys =
    shardsBody.shards && shardsBody.shards.length > 0
      ? shardsBody.shards.map((s) => s.shardKey)
      : [directory.shardKey];

  const shardResponses = await Promise.all(
    shardKeys.map(async (shardKey): Promise<Array<Record<string, unknown>>> => {
      const stub = c.env.TENANT_SHARD_DO!.get(c.env.TENANT_SHARD_DO!.idFromName(shardKey));
      const res = await stub.fetch(
        new Request(`http://internal/sessions${url.search}`, { method: "GET", headers }),
      );
      if (!res.ok) return [];
      const body = (await res.json()) as { sessions?: Array<Record<string, unknown>> };
      return (body.sessions ?? []).map((s) => ({ ...s, shardKey }));
    }),
  );
  const sessions = shardResponses
    .flat()
    .sort((a, b) => Number(b["updatedAtMs"] ?? 0) - Number(a["updatedAtMs"] ?? 0));
  return c.json({ workspace_id: workspaceId, shard_count: shardKeys.length, sessions });
});

app.all("/tenants/:workspaceId/sessions/:sessionId/*", async (c) => {
  if (!c.env.TENANT_SHARD_DO) {
    return c.json({ error: "TENANT_SHARD_DO binding is not configured" }, 503);
  }
  const workspaceId = c.req.param("workspaceId");
  const sessionId = c.req.param("sessionId");
  const pinnedShardKey = c.req.header("x-oma-shard-key") ?? c.req.query("shard_key");
  const url = new URL(c.req.url);
  const prefix = `/tenants/${encodeURIComponent(workspaceId)}`;
  const rawPrefix = `/tenants/${workspaceId}`;
  const subPath = url.pathname.startsWith(rawPrefix)
    ? url.pathname.slice(rawPrefix.length) || "/"
    : url.pathname.startsWith(prefix)
      ? url.pathname.slice(prefix.length) || "/"
      : `/sessions/${encodeURIComponent(sessionId)}`;

  let shardKey: string;
  let stub: DurableObjectStub;
  let allocationReason: string | undefined;
  try {
    if (pinnedShardKey) {
      const resolved = resolveTenantShardStub(c.env.TENANT_SHARD_DO, {
        workspaceId,
        sessionId,
        pinnedShardKey,
      });
      shardKey = resolved.shardKey;
      stub = resolved.stub;
      allocationReason = "pinned";
    } else if (c.req.method === "POST" && subPath.endsWith("/init")) {
      const allocated = await allocateTenantShardStub(c.env.TENANT_SHARD_DO, { workspaceId });
      shardKey = allocated.shardKey;
      stub = allocated.stub;
      allocationReason = allocated.decision.reason;
    } else {
      const dir = resolveTenantDirectoryStub(c.env.TENANT_SHARD_DO, workspaceId);
      shardKey = dir.shardKey;
      stub = dir.stub;
    }
  } catch (error) {
    return c.json({ error: error instanceof Error ? error.message : "invalid_shard_key" }, 403);
  }

  const headers = new Headers(c.req.raw.headers);
  headers.set("x-oma-workspace-id", workspaceId);
  headers.set("x-oma-shard-key", shardKey);
  const res = await stub.fetch(
    new Request(`http://internal${subPath}${url.search}`, {
      method: c.req.method,
      headers,
      body: c.req.method !== "GET" && c.req.method !== "HEAD" ? c.req.raw.body : undefined,
    }),
  );

  // Sync live load telemetry from non-zero shards back to directory shard #0 asynchronously.
  if (c.req.method === "POST" && res.ok) {
    const parsed = parseTenantShardKey(shardKey, workspaceId);
    if (parsed.shardIndex > 0) {
      const directory = resolveTenantDirectoryStub(c.env.TENANT_SHARD_DO, workspaceId);
      c.executionCtx.waitUntil(
        (async () => {
          const loadRes = await stub.fetch(
            new Request("http://internal/load", {
              method: "GET",
              headers: { "x-oma-workspace-id": workspaceId },
            }),
          );
          if (!loadRes.ok) return;
          const loadBody = (await loadRes.json()) as { load?: unknown };
          if (!loadBody.load) return;
          await directory.stub.fetch(
            new Request("http://internal/__internal/shard-load", {
              method: "POST",
              headers: {
                "content-type": "application/json",
                "x-oma-workspace-id": workspaceId,
              },
              body: JSON.stringify({
                shard_index: parsed.shardIndex,
                load: loadBody.load,
              }),
            }),
          );
        })().catch(() => undefined),
      );
    }
  }

  if (res.status === 101) return res;
  const outHeaders = new Headers(res.headers);
  outHeaders.set("x-oma-shard-key", shardKey);
  if (allocationReason) outHeaders.set("x-oma-shard-reason", allocationReason);
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers: outHeaders });
});

app.all("/sessions/:id/*", async (c) => {
  const sessionId = c.req.param("id");
  const workspaceId = c.req.header("x-oma-workspace-id")?.trim();
  const doId = c.env.SESSION_DO!.idFromName(
    workspaceId ? JSON.stringify([workspaceId, sessionId]) : sessionId,
  );
  const doStub = c.env.SESSION_DO!.get(doId);

  const url = new URL(c.req.url);
  const subPath = url.pathname.replace(`/sessions/${sessionId}`, "") || "/";
  const internalUrl = `http://internal${subPath}${url.search}`;

  return doStub.fetch(
    new Request(internalUrl, {
      method: c.req.method,
      headers: c.req.raw.headers,
      body: c.req.method !== "GET" && c.req.method !== "HEAD" ? c.req.raw.body : undefined,
    })
  );
});

export default {
  fetch: app.fetch,
  // One bounded drain per platform tick; no custom heartbeat/timer lifecycle.
  async scheduled(_controller: ScheduledController, env: Env, ctx: ExecutionContext) {
    ctx.waitUntil(configuredCfEnvironmentWorker(env).drain());
  },
  // Stateless Queue Consumer Worker for 0-hold SessionDO Brain & Tool dispatch (ADR 0019).
  async queue(batch: MessageBatch<CfSessionWorkQueueMessage>, env: Env, _ctx: ExecutionContext) {
    await handleSessionWorkQueueBatch(batch, env);
  },
};
