import { handleWorkPhysicalObservation, WORK_PHYSICAL_OBSERVATION_ROUTE } from "./runtime/work-physical-observation";
/**
 * Agent Worker — per-environment session runtime.
 *
 * Each environment gets its own agent worker with a custom container image.
 * This worker exports SessionDO + Sandbox and routes incoming requests
 * from the main worker to the appropriate SessionDO instance.
 */

import { Hono } from "hono";
import {
  isCfStatelessBrainQueueMessage,
  parseCfSessionBackendMode,
  type CfQueueBatchLike,
  type CfStatelessBrainQueueMessage,
} from "@open-managed-agents/platform-cloudflare";
import { configuredCfEnvironmentWorker } from "./runtime/cf-environment-worker";
import { CF_WORK_DISPATCH_PATH, dispatchCfWorkRunnerRequest } from "./runtime/cf-work-runner-entry";
import {
  handleCfAgentStatelessHttp,
  handleCfAgentStatelessQueueBatch,
  handleCfAgentStatelessScheduled,
} from "./runtime/cf-stateless-entry";
import type { Env, HostBrainQueueMessage, HostToolQueueMessage } from "@open-managed-agents/shared";
import { handleHostToolQueueBatch } from "./runtime/cf-host-tool-queue";
import { handleHostBrainQueueBatch, isHostBrainQueueMessage } from "./runtime/cf-host-brain-queue";
import { S3Gateway as CloudflareS3Gateway } from "@cloudflare/sandbox";
import { missingS3fsFolderMarker } from "./runtime/s3-folder-marker-compat";

// --- Register harnesses ---
import { registerCoreHarnesses } from "@open-managed-agents/agent-harness";
import { reclaimCloudflareOrphanSandboxes, SANDBOX_ORPHAN_RECLAIM_PATH } from "./runtime/sandbox-orphan-reclaim";
registerCoreHarnesses();

// --- Export DO classes (required by wrangler) ---
export { SessionDO } from "./runtime/session-do";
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

app.all("/__internal/stateless/*", async (c) => {
  if (parseCfSessionBackendMode(c.env.OMA_CF_SESSION_BACKEND) !== "stateless") {
    return c.json({ error: "not_found" }, 404);
  }
  const response = await handleCfAgentStatelessHttp(
    c.req.raw,
    c.env,
    (promise) => c.executionCtx.waitUntil(promise),
  );
  return response ?? c.json({ error: "not_found" }, 404);
});

// /__internal/prepare-env, /__internal/prep-tick, /__internal/prep-debug,
// and the buildInstallScript helper were removed when the per-env CI build
// (image_strategy=dockerfile) became the only build path. The lazy-prepare
// branch they fed (base_snapshot) was reverted; see apps/main/src/routes/
// environments.ts pickStrategy for the rationale.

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
    if (parseCfSessionBackendMode(env.OMA_CF_SESSION_BACKEND) === "stateless") {
      ctx.waitUntil(handleCfAgentStatelessScheduled(env));
    }
    const workEnv = env as Env & { OPENMA_WORK_ENVIRONMENT_ID?: string; OPENMA_WORK_WORKSPACE_ID?: string; OPENMA_WORK_ENVIRONMENT_KEY?: string };
    if (!workEnv.OPENMA_WORK_ENVIRONMENT_ID || !workEnv.OPENMA_WORK_WORKSPACE_ID || !workEnv.OPENMA_WORK_ENVIRONMENT_KEY) return;
    ctx.waitUntil(configuredCfEnvironmentWorker(workEnv).drain());
  },
  // Stateless queue execution consumers: `HOST_BRAIN_QUEUE` (LLM Brain steps) and
  // `HOST_TOOL_QUEUE` (`host_io` tools).
  async queue(batch: MessageBatch<HostToolQueueMessage | HostBrainQueueMessage | CfStatelessBrainQueueMessage>, env: Env, ctx: ExecutionContext) {
    if (batch.messages.length === 0) return;
    const isStateless = parseCfSessionBackendMode(env.OMA_CF_SESSION_BACKEND) === "stateless";
    const statelessBrainMessages: Message<HostToolQueueMessage | HostBrainQueueMessage | CfStatelessBrainQueueMessage>[] = [];
    const doBrainMessages: Message<HostBrainQueueMessage>[] = [];
    const toolMessages: Message<HostToolQueueMessage>[] = [];

    for (const msg of batch.messages) {
      if (isStateless && isCfStatelessBrainQueueMessage(msg.body)) {
        statelessBrainMessages.push(msg);
      } else if (batch.queue.includes("brain") || isHostBrainQueueMessage(msg.body)) {
        doBrainMessages.push(msg as Message<HostBrainQueueMessage>);
      } else {
        toolMessages.push(msg as Message<HostToolQueueMessage>);
      }
    }

    if (statelessBrainMessages.length > 0) {
      await handleCfAgentStatelessQueueBatch(
        {
          queue: batch.queue,
          messages: statelessBrainMessages as unknown as CfQueueBatchLike<CfStatelessBrainQueueMessage>["messages"],
        },
        env,
        (promise) => ctx.waitUntil(promise),
      );
    }
    if (doBrainMessages.length > 0) {
      await handleHostBrainQueueBatch(
        { ...batch, messages: doBrainMessages } as unknown as MessageBatch<HostBrainQueueMessage>,
        env,
      );
    }
    if (toolMessages.length > 0) {
      await handleHostToolQueueBatch(
        { ...batch, messages: toolMessages } as unknown as MessageBatch<HostToolQueueMessage>,
        env,
      );
    }
  },
};
