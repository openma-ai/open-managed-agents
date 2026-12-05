import { afterEach, expect, it } from "vitest";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { serve } from "@hono/node-server";
import { loadNodeConfig } from "../src/config.js";
import { nodeDefaults } from "../src/components.js";
import { createNodeControlPlane } from "../src/control-plane.js";
import {
  issueToolWorkerSessionToken,
  TOOL_WORKER_TOKEN_PURPOSE,
} from "@open-managed-agents/managed-agents-adapters-runtime";
import { SqlToolRequestStore } from "@open-managed-agents/managed-agents-adapters-sql";
import { runNodeToolWorker } from "../../../packages/harness-runtime-acp/src/node-tool-worker.js";

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup();
  }
});

it("enforces sealed oma_tw_v1 auth, sandbox_local allowlist, heartbeat CAS, and admission-ordered publication on Node pull routes", async () => {
  await mkdir(join(process.cwd(), ".test-artifacts"), { recursive: true });
  const root = await mkdtemp(join(process.cwd(), ".test-artifacts/tool-pull-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));

  const config = loadNodeConfig({
    NODE_ENV: "test",
    AUTH_DISABLED: "1",
    PLATFORM_ROOT_SECRET: "test-tool-worker-pull-root-secret-32c",
    OPENMA_TEST_SANDBOX_PROVIDER: "local-subprocess",
    DATABASE_PATH: join(root, "db.sqlite"),
    AUTH_DATABASE_PATH: join(root, "auth.sqlite"),
    MEMORY_BLOB_DIR: join(root, "memory"),
    SESSION_OUTPUTS_DIR: join(root, "outputs"),
    SANDBOX_WORKDIR: join(root, "sandbox"),
    MEMORY_QUEUE: "disabled",
  });
  const components = await nodeDefaults(config);
  const cp = await createNodeControlPlane(components);
  cleanups.push(() => cp.stop("test"));
  const server = serve({ fetch: cp.fetch, hostname: "127.0.0.1", port: 0 });
  cleanups.push(() => new Promise((resolve, reject) => server.close((e) => (e ? reject(e) : resolve()))));
  if (!server.listening) await new Promise<void>((resolve) => server.once("listening", resolve));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

  const postJson = async (path: string, body?: unknown, token?: string) =>
    fetch(base + path, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify(body ?? {}),
    });

  const envRes = await (await postJson("/v1/environments", {
    name: "pull-env",
    config: { type: "cloud", networking: { type: "unrestricted" } },
  })).json() as { id: string };
  const agentRes = await (await postJson("/v1/agents", {
    name: "pull-agent",
    model: "test",
  })).json() as { id: string };
  const sessionRes = await (await postJson("/v1/sessions", {
    agent: agentRes.id,
    environment_id: envRes.id,
  })).json() as { id: string };

  const crypto = components.secrets!.cipherFor(TOOL_WORKER_TOKEN_PURPOSE);
  const token = await issueToolWorkerSessionToken({
    crypto,
    workspaceId: "default",
    sessionId: sessionRes.id,
    workerId: "sbx-worker:1",
    doNameKind: "scoped",
    ttlMs: 60_000,
  });
  const wrongSessionToken = await issueToolWorkerSessionToken({
    crypto,
    workspaceId: "default",
    sessionId: "sess_other",
    workerId: "sbx-worker:1",
    doNameKind: "scoped",
    ttlMs: 60_000,
  });
  const expiredToken = await issueToolWorkerSessionToken({
    crypto,
    workspaceId: "default",
    sessionId: sessionRes.id,
    workerId: "sbx-worker:1",
    doNameKind: "scoped",
    now: () => new Date(Date.now() - 120_000),
    ttlMs: 1_000,
  });

  const pullBase = `/v1/oma/sessions/${sessionRes.id}/tool-requests`;
  // Token rejection checks
  expect((await postJson(`${pullBase}/claim`, {})).status).toBe(401);
  expect((await postJson(`${pullBase}/claim`, {}, "oma_sbx_wrong")).status).toBe(401);
  expect((await postJson(`${pullBase}/claim`, {}, wrongSessionToken)).status).toBe(401);
  expect((await postJson(`${pullBase}/claim`, {}, expiredToken)).status).toBe(401);
  expect((await postJson(`${pullBase}/claim`, {}, `${token}tamper`)).status).toBe(401);

  const sql = components.database.sql;
  const store = new SqlToolRequestStore(sql, { dialect: components.database.dialect });
  const t0 = Date.now();
  await store.enqueue({
    id: "tr_read_1",
    idempotencyKey: "idk_r1",
    workspaceId: "default",
    sessionId: sessionRes.id,
    toolUseId: "tu_r1",
    toolName: "read",
    args: { file_path: "a.txt" },
    concurrency: "parallel_safe",
    createdAt: new Date(t0 + 1).toISOString(),
  });
  await store.enqueue({
    id: "tr_read_2",
    idempotencyKey: "idk_r2",
    workspaceId: "default",
    sessionId: sessionRes.id,
    toolUseId: "tu_r2",
    toolName: "read",
    args: { file_path: "b.txt" },
    concurrency: "parallel_safe",
    createdAt: new Date(t0 + 2).toISOString(),
  });
  await store.enqueue({
    id: "tr_bash_3",
    idempotencyKey: "idk_b3",
    workspaceId: "default",
    sessionId: sessionRes.id,
    toolUseId: "tu_b3",
    toolName: "bash",
    args: { command: "echo pull-ok > ok.txt && cat ok.txt" },
    concurrency: "exclusive",
    createdAt: new Date(t0 + 3).toISOString(),
  });
  await store.enqueue({
    id: "tr_host",
    idempotencyKey: "idk_host",
    workspaceId: "default",
    sessionId: sessionRes.id,
    toolUseId: "tu_host",
    toolName: "web_fetch",
    args: { url: "https://example.com" },
    concurrency: "parallel_safe",
    createdAt: new Date(t0 + 4).toISOString(),
  });

  // Asking strictly for disallowed tools returns empty even with queued web_fetch
  const deniedClaimRes = await postJson(`${pullBase}/claim`, { toolNames: ["web_fetch", "mcp__x__y"] }, token);
  expect(deniedClaimRes.status).toBe(200);
  expect(await deniedClaimRes.json()).toEqual({ type: "empty", leases: [] });
  expect((await store.find({ requestId: "tr_host" }))?.state).toBe("queued");

  // Asking for mix claims only sandbox_local reads; leaves exclusive bash & host_io queued
  const claimRes = await postJson(`${pullBase}/claim`, {
    toolNames: ["web_fetch", "mcp__x__y", "read", "bash"],
    limit: 10,
    leaseTtlMs: 30_000,
  }, token);
  expect(claimRes.status).toBe(200);
  const claimedBody = await claimRes.json() as {
    type: string;
    leases: Array<{ request: { id: string; toolName: string }; fence: Record<string, unknown> }>;
  };
  expect(claimedBody.type).toBe("claimed");
  expect(claimedBody.leases.map((l) => l.request.id)).toEqual(["tr_read_1", "tr_read_2"]);
  expect((await store.find({ requestId: "tr_host" }))?.state).toBe("queued");
  expect((await store.find({ requestId: "tr_bash_3" }))?.state).toBe("queued");

  // Heartbeat renewal + stale pre-renewal fence fails CAS (409)
  const fence1 = claimedBody.leases[0]!.fence;
  const beatRes = await postJson(`${pullBase}/heartbeat`, { fence: fence1, leaseTtlMs: 35_000 }, token);
  expect(beatRes.status).toBe(200);
  const beatBody = await beatRes.json() as { type: string; fence: Record<string, unknown> };
  expect(beatBody.type).toBe("renewed");
  if (beatBody.fence.expiresAt !== fence1.expiresAt) {
    const staleBeat = await postJson(`${pullBase}/heartbeat`, { fence: fence1, leaseTtlMs: 35_000 }, token);
    expect(staleBeat.status).toBe(409);
  }

  // Completing tr_read_2 before tr_read_1 holds publication until tr_read_1 settles
  const fence2 = claimedBody.leases[1]!.fence;
  const complete2 = await postJson(`${pullBase}/complete`, {
    fence: fence2,
    result: { status: "succeeded", isError: false, content: "second-read" },
  }, token);
  expect(complete2.status).toBe(200);
  expect((await store.find({ requestId: "tr_read_2" }))?.result?.publishedAt).toBeNull();

  const eventsBeforeRes = await fetch(`${base}/v1/sessions/${sessionRes.id}/events`);
  const eventsBefore = (await eventsBeforeRes.json() as { data: Array<{ type: string }> }).data;
  expect(eventsBefore.filter((e) => e.type === "user.tool_result")).toHaveLength(0);

  // Completing tr_read_1 flushes BOTH in admission order
  const complete1 = await postJson(`${pullBase}/complete`, {
    fence: beatBody.fence,
    result: { status: "succeeded", isError: false, content: "first-read" },
  }, token);
  expect(complete1.status).toBe(200);
  expect((await store.find({ requestId: "tr_read_1" }))?.result?.publishedAt).toBeTruthy();
  expect((await store.find({ requestId: "tr_read_2" }))?.result?.publishedAt).toBeTruthy();

  const eventsAfterRes = await fetch(`${base}/v1/sessions/${sessionRes.id}/events`);
  const toolResultsAfter = ((await eventsAfterRes.json()) as { data: Array<{ type: string; tool_use_id?: string }> })
    .data.filter((e) => e.type === "user.tool_result");
  expect(toolResultsAfter.map((e) => e.tool_use_id)).toEqual(["tu_r1", "tu_r2"]);

  // End-to-end: runNodeToolWorker executes queued tr_bash_3 via real HTTP against Node control plane
  const workerDir = join(root, "worker-cwd");
  await mkdir(workerDir, { recursive: true });
  await writeFile(join(workerDir, "seed.txt"), "seed", "utf8");
  await runNodeToolWorker({
    environment: {
      OPENMA_CONTROL_PLANE_URL: base,
      OPENMA_SESSION_ID: sessionRes.id,
      OPENMA_TOOL_WORKER_TOKEN: token,
      OPENMA_WORKSPACE_PATH: workerDir,
      OPENMA_TOOL_WORKER_IDLE_MS: "80",
      OPENMA_TOOL_WORKER_POLL_MS: "15",
    },
  });

  expect(await readFile(join(workerDir, "ok.txt"), "utf8")).toBe("pull-ok\n");
  const finalBash = await store.find({ requestId: "tr_bash_3" });
  expect(finalBash?.state).toBe("completed");
  expect(finalBash?.result?.content).toBe("exit=0\npull-ok\n");
  expect(finalBash?.result?.publishedAt).toBeTruthy();
  expect((await store.find({ requestId: "tr_host" }))?.state).toBe("queued");
});
