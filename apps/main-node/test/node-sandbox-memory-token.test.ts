// #572 acceptance coverage on the real Node HTTP control plane:
//   - Two Sessions sharing one Memory Store observe each other's writes through
//     the per-attempt `oma_sbx_` sandbox token (no S3/R2 credentials in sandbox);
//   - `read_only` Memory Stores are enforced server-side (GET allowed, writes
//     and deletes rejected);
//   - A memory write after the execution attempt ends is rejected with 401.

import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { loadNodeConfig } from "../src/config";
import { createNodeControlPlane, type NodeControlPlane } from "../src/control-plane";
import { nodeDefaults } from "../src/components";
import { SqlSessionExecutionCoordinator } from "@open-managed-agents/session-runtime-sql/coordination";
import { createSqlSandboxTokenStore } from "../../../packages/sandbox-gateway-sql/src/index";
import { issueSandboxToken, sandboxBasicCredential } from "../../../packages/sandbox-gateway/src/index";

const ADMIN_KEY = "test-admin-api-key";
const BETA = { "anthropic-beta": "managed-agents-2026-04-01" };

const created: NodeControlPlane[] = [];
const dirs: string[] = [];

afterEach(async () => {
  await Promise.all(created.splice(0).map((cp) => cp.stop("test")));
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("Node HTTP memory store access via per-attempt sandbox token (#572)", () => {
  it("shares edits across two sessions, enforces read_only server-side, and rejects writes with 401 after attempt ends", async () => {
    const dir = mkdtempSync(join(tmpdir(), "oma-node-mem-token-"));
    dirs.push(dir);
    const config = loadNodeConfig({
      NODE_ENV: "test",
      API_KEY: ADMIN_KEY,
      BETTER_AUTH_SECRET: "test-better-auth-secret-padded-to-thirtytwo-bytes",
      PLATFORM_ROOT_SECRET: "test-platform-root-secret-padded-to-thirtytwo-bytes",
      OPENMA_TEST_SANDBOX_PROVIDER: "local-subprocess",
      MEMORY_QUEUE: "disabled",
      DATABASE_PATH: join(dir, "oma.db"),
      AUTH_DATABASE_PATH: join(dir, "auth.db"),
      SANDBOX_WORKDIR: join(dir, "sandboxes"),
      MEMORY_BLOB_DIR: join(dir, "memories"),
      FILES_BLOB_DIR: join(dir, "files"),
      SESSION_OUTPUTS_DIR: join(dir, "outputs"),
      ANTHROPIC_API_KEY: "unused",
    });
    const components = await nodeDefaults(config);
    const cp = await createNodeControlPlane(components);
    created.push(cp);

    const admin = async (path: string, body?: unknown, method = body === undefined ? "GET" : "POST") => {
      const response = await cp.fetch(new Request(`http://cp${path}`, {
        method,
        headers: {
          "x-api-key": ADMIN_KEY,
          ...BETA,
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }));
      expect(response.ok, `${method} ${path} -> ${response.status}: ${await response.clone().text()}`).toBe(true);
      return response.json() as Promise<Record<string, unknown>>;
    };

    const environment = await admin("/v1/environments", { name: "mem-token-env", config: { type: "cloud" } });
    const agent = await admin("/v1/agents", {
      name: "mem-token-agent",
      model: "claude-sonnet-4-6",
      system: "test",
    });
    const rwStore = await admin("/v1/memory_stores", { name: "shared-notes" });
    const roStore = await admin("/v1/memory_stores", { name: "readonly-policy" });
    const seededRo = await admin(`/v1/memory_stores/${roStore.id}/memories`, {
      path: "/policy.md",
      content: "immutable policy",
    });

    const sessionA = await admin("/v1/sessions", {
      agent: agent.id,
      environment_id: environment.id,
      resources: [
        { type: "memory_store", memory_store_id: rwStore.id, access: "read_write" },
        { type: "memory_store", memory_store_id: roStore.id, access: "read_only" },
      ],
    });
    const sessionB = await admin("/v1/sessions", {
      agent: agent.id,
      environment_id: environment.id,
      resources: [
        { type: "memory_store", memory_store_id: rwStore.id, access: "read_write" },
      ],
    });

    const sql = components.database.sql;
    const executions = new SqlSessionExecutionCoordinator(sql);
    const tokenStore = createSqlSandboxTokenStore(sql);

    const claimAndIssue = async (sessionId: string, suffix: string) => {
      const now = new Date().toISOString();
      await executions.admit({
        execution: {
          id: `exe_${suffix}`,
          workspaceId: "default",
          sessionId,
          admittedAt: now,
          events: [{ id: `evt_${suffix}`, type: "user.message", content: [], processedAt: now }],
        },
      });
      const claimed = await executions.claim({
        workspaceId: "default",
        sessionId,
        ownerId: `owner_${suffix}`,
        attemptId: `attempt_${suffix}`,
        claimedAt: now,
        leaseTtlMs: 60_000,
      });
      if (claimed.type !== "claimed") throw new Error("expected claim");
      const token = await issueSandboxToken(tokenStore, claimed.fence, { scope: "all" });
      return { fence: claimed.fence, token };
    };

    const attemptA = await claimAndIssue(String(sessionA.id), "a");
    const attemptB = await claimAndIssue(String(sessionB.id), "b");

    const asSandbox = (sessionId: string, token: string, path: string, init: RequestInit = {}) =>
      cp.fetch(new Request(`http://cp${path}`, {
        ...init,
        headers: {
          authorization: sandboxBasicCredential(sessionId, token),
          ...BETA,
          ...(init.body === undefined ? {} : { "content-type": "application/json" }),
          ...(init.headers ?? {}),
        },
      }));

    // 1. Session A writes a memory; Session B observes it and updates it; Session A observes Session B's edit.
    const createdByA = await asSandbox(String(sessionA.id), attemptA.token, `/v1/memory_stores/${rwStore.id}/memories`, {
      method: "POST",
      body: JSON.stringify({ path: "/shared.md", content: "from session A" }),
    });
    expect(createdByA.status).toBe(201);
    const memA = await createdByA.json() as { id: string; content?: string };

    const bRead = await asSandbox(String(sessionB.id), attemptB.token, `/v1/memory_stores/${rwStore.id}/memories/${memA.id}?view=full`);
    expect(bRead.status).toBe(200);
    expect((await bRead.json() as { content: string }).content).toBe("from session A");

    const updatedByB = await asSandbox(String(sessionB.id), attemptB.token, `/v1/memory_stores/${rwStore.id}/memories/${memA.id}`, {
      method: "POST",
      body: JSON.stringify({ content: "updated by session B" }),
    });
    expect(updatedByB.status).toBe(200);

    const aRead = await asSandbox(String(sessionA.id), attemptA.token, `/v1/memory_stores/${rwStore.id}/memories/${memA.id}?view=full`);
    expect(aRead.status).toBe(200);
    expect((await aRead.json() as { content: string }).content).toBe("updated by session B");

    // 2. Server-side read_only enforcement: GET allowed; POST create/update and DELETE rejected.
    const roRead = await asSandbox(String(sessionA.id), attemptA.token, `/v1/memory_stores/${roStore.id}/memories/${seededRo.id}?view=full`);
    expect(roRead.status).toBe(200);
    expect((await roRead.json() as { content: string }).content).toBe("immutable policy");

    expect((await asSandbox(String(sessionA.id), attemptA.token, `/v1/memory_stores/${roStore.id}/memories`, {
      method: "POST",
      body: JSON.stringify({ path: "/tamper.md", content: "denied" }),
    })).status).toBe(401);
    expect((await asSandbox(String(sessionA.id), attemptA.token, `/v1/memory_stores/${roStore.id}/memories/${seededRo.id}`, {
      method: "POST",
      body: JSON.stringify({ content: "overwritten" }),
    })).status).toBe(401);
    expect((await asSandbox(String(sessionA.id), attemptA.token, `/v1/memory_stores/${roStore.id}/memories/${seededRo.id}`, {
      method: "DELETE",
    })).status).toBe(401);
    // Session B does not have roStore attached: even GET is refused.
    expect((await asSandbox(String(sessionB.id), attemptB.token, `/v1/memory_stores/${roStore.id}/memories`)).status).toBe(401);

    // 3. End Session A's execution attempt: memory write/delete/read with its token is rejected with 401.
    await executions.settle({ fence: attemptA.fence, settledAt: new Date().toISOString(), outcome: "completed" });
    const writeAfterEnd = await asSandbox(String(sessionA.id), attemptA.token, `/v1/memory_stores/${rwStore.id}/memories`, {
      method: "POST",
      body: JSON.stringify({ path: "/after-end.md", content: "must fail" }),
    });
    expect(writeAfterEnd.status).toBe(401);
    expect((await asSandbox(String(sessionA.id), attemptA.token, `/v1/memory_stores/${rwStore.id}/memories/${memA.id}`, {
      method: "DELETE",
    })).status).toBe(401);
    expect((await asSandbox(String(sessionA.id), attemptA.token, `/v1/memory_stores/${rwStore.id}/memories`)).status).toBe(401);

    // Confirm nothing was written after attempt end, and Session B's active attempt token still works.
    const listedByB = await asSandbox(String(sessionB.id), attemptB.token, `/v1/memory_stores/${rwStore.id}/memories`);
    expect(listedByB.status).toBe(200);
    const items = (await listedByB.json() as { data: Array<{ path: string }> }).data;
    expect(items.map((item) => item.path)).toEqual(["/shared.md"]);
  });
});
