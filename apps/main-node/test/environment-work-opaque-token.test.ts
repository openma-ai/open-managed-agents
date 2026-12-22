import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { SqlClient } from "@open-managed-agents/sql-client";
import {
  ENVIRONMENT_WORK_TOKEN_LENGTH,
  SealedEnvironmentWorkSessionCredentialIssuer,
} from "@open-managed-agents/managed-agents-adapters-runtime";
import { WebCryptoAesGcm } from "../../../packages/integrations-adapters-cf/src/index";
import { loadNodeConfig } from "../src/config";
import { nodeDefaults } from "../src/components";
import { createNodeControlPlane } from "../src/control-plane";
import { createFakeNodeSessionSandboxAdapter } from "./helpers/fake-v2-adapter";

const SKILL_MD = `---
name: skill-guide
description: Opaque token test skill
---
# Skill guide
`;

function decodeWorkSecret(secret: string): {
  sessions_token: string;
  api_base_url?: string;
  claim_generation?: number;
} {
  const normalized = secret.replaceAll("-", "+").replaceAll("_", "/");
  const padded = normalized + "=".repeat((4 - (normalized.length % 4)) % 4);
  return JSON.parse(Buffer.from(padded, "base64").toString("utf8"));
}

function wrapSqlWithCounter(inner: SqlClient) {
  let tokenHashLookups = 0;
  let failTokenHashLookup = false;
  const wrapped: SqlClient = new Proxy(inner, {
    get(target, prop, receiver) {
      if (prop === "prepare") {
        return (query: string) => {
          const stmt = target.prepare(query);
          if (!query.includes("work_token_hash = ?")) return stmt;
          const wrapStmt = (s: typeof stmt): typeof stmt => ({
            bind(...values: unknown[]) {
              return wrapStmt(s.bind(...values));
            },
            async first<T = Record<string, unknown>>() {
              tokenHashLookups += 1;
              if (failTokenHashLookup) throw new Error("injected SQL outage");
              return s.first<T>();
            },
            async all<T = Record<string, unknown>>() {
              tokenHashLookups += 1;
              if (failTokenHashLookup) throw new Error("injected SQL outage");
              return s.all<T>();
            },
            run<T = Record<string, unknown>>() {
              return s.run<T>();
            },
          });
          return wrapStmt(stmt);
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return {
    sql: wrapped,
    get tokenHashLookups() {
      return tokenHashLookups;
    },
    resetCounter() {
      tokenHashLookups = 0;
    },
    setFailLookup(fail: boolean) {
      failTokenHashLookup = fail;
    },
  };
}

describe("Node HTTP opaque Environment Work sessions_token (#561)", () => {
  it("issues constant <=64 char handles, stores SHA-256 hash only, caches hot-path lookups (<=1 DB read/TTL), authorizes live resources, enforces fencing, and preserves v1 compatibility", async () => {
    await mkdir(join(process.cwd(), ".test-artifacts"), { recursive: true });
    const root = await mkdtemp(join(process.cwd(), ".test-artifacts/opaque-work-token-"));
    const secretRoot = "test-opaque-work-token-root-secret-0123456789";
    const components = await nodeDefaults(
      loadNodeConfig({
        NODE_ENV: "test",
        AUTH_DISABLED: "0",
        API_KEY: "admin-key",
        PLATFORM_ROOT_SECRET: secretRoot,
        PUBLIC_BASE_URL: "https://control.test",
        MEMORY_QUEUE: "disabled",
        LOG_LEVEL: "silent",
        PROCESS_MODE: "api",
        DATABASE_PATH: join(root, "db.sqlite"),
        AUTH_DATABASE_PATH: join(root, "auth.sqlite"),
        SANDBOX_WORKDIR: join(root, "sandboxes"),
        MEMORY_BLOB_DIR: join(root, "memory"),
        FILES_BLOB_DIR: join(root, "files"),
        SESSION_OUTPUTS_DIR: join(root, "outputs"),
      }),
      {
        sessionSandboxAdapter: createFakeNodeSessionSandboxAdapter({
          create: async () => {
            throw new Error("No sandbox launch in HTTP auth test");
          },
        }),
      },
    );
    const rawSql = components.database.sql;
    const counter = wrapSqlWithCounter(rawSql);
    const cp = await createNodeControlPlane({
      ...components,
      database: { ...components.database, sql: counter.sql },
    });

    const api = (
      path: string,
      options: {
        method?: string;
        body?: unknown;
        bearer?: string;
        apiKey?: string;
        formData?: FormData;
      } = {},
    ) => {
      const headers: Record<string, string> = {};
      if (options.bearer !== undefined) {
        headers.authorization = `Bearer ${options.bearer}`;
      } else {
        headers["x-api-key"] = options.apiKey ?? "admin-key";
      }
      if (options.body !== undefined) {
        headers["content-type"] = "application/json";
      }
      return cp.fetch(
        new Request(`https://control.test${path}`, {
          method: options.method ?? "GET",
          headers,
          ...(options.body !== undefined
            ? { body: JSON.stringify(options.body) }
            : options.formData !== undefined
              ? { body: options.formData }
              : {}),
        }),
      );
    };

    try {
      // 1. Create a self-hosted Environment, 10 skills, 10 files, 3 memory stores
      const envRes = await api("/v1/environments", {
        method: "POST",
        body: { name: "self-hosted-opaque", config: { type: "self_hosted" } },
      });
      expect([200, 201]).toContain(envRes.status);
      const envObj = (await envRes.json()) as { id: string };

      const skillIds: string[] = [];
      for (let i = 0; i < 10; i++) {
        const fd = new FormData();
        fd.append("display_name", `Skill ${i}`);
        fd.append("files[]", new File([SKILL_MD], `skill-${i}/SKILL.md`, { type: "text/markdown" }));
        const res = await api("/v1/skills", { method: "POST", formData: fd });
        expect([200, 201]).toContain(res.status);
        const body = (await res.json()) as { id: string };
        skillIds.push(body.id);
      }

      const fileIds: string[] = [];
      for (let i = 0; i < 10; i++) {
        const fd = new FormData();
        fd.append("file", new File([`file-payload-${i}`], `input-${i}.txt`, { type: "text/plain" }));
        const res = await api("/v1/files", { method: "POST", formData: fd });
        expect([200, 201]).toContain(res.status);
        const body = (await res.json()) as { id: string };
        fileIds.push(body.id);
      }
      // Extra unattached file for mid-session attach test
      const lateFileFd = new FormData();
      lateFileFd.append("file", new File(["late-attached-file"], "late.txt", { type: "text/plain" }));
      const lateFileRes = await api("/v1/files", { method: "POST", formData: lateFileFd });
      expect([200, 201]).toContain(lateFileRes.status);
      const lateFile = (await lateFileRes.json()) as { id: string };

      const memoryStoreIds: string[] = [];
      for (let i = 0; i < 3; i++) {
        const res = await api("/v1/memory_stores", {
          method: "POST",
          body: { name: `store-${i}`, description: `Store ${i}` },
        });
        expect([200, 201]).toContain(res.status);
        memoryStoreIds.push(((await res.json()) as { id: string }).id);
      }
      const lateMsRes = await api("/v1/memory_stores", {
        method: "POST",
        body: { name: "store-late", description: "Attached mid-session" },
      });
      expect([200, 201]).toContain(lateMsRes.status);
      const lateMemoryStore = (await lateMsRes.json()) as { id: string };

      const agentRes = await api("/v1/agents", {
        method: "POST",
        body: {
          name: "Heavy Resource Agent",
          model: "claude-sonnet-4-6",
          skills: skillIds.map((skill_id) => ({ skill_id, type: "custom", version: "latest" })),
        },
      });
      expect([200, 201]).toContain(agentRes.status);
      const agentObj = (await agentRes.json()) as { id: string; version: number };

      const sessionRes = await api("/v1/sessions", {
        method: "POST",
        body: {
          agent: { id: agentObj.id, type: "agent", version: agentObj.version },
          environment_id: envObj.id,
          resources: [
            ...fileIds.map((file_id) => ({ type: "file", file_id })),
            { type: "memory_store", memory_store_id: memoryStoreIds[0]!, access: "read_only" },
            { type: "memory_store", memory_store_id: memoryStoreIds[1]!, access: "read_write" },
            { type: "memory_store", memory_store_id: memoryStoreIds[2]!, access: "read_write" },
          ],
        },
      });
      expect([200, 201]).toContain(sessionRes.status);
      const sessionObj = (await sessionRes.json()) as { id: string };

      // 2. Poll Work and assert constant <= 64 char opaque handle + hash-only persistence
      const pollRes = await api(`/v1/environments/${envObj.id}/work/poll`, {
        method: "GET",
      });
      expect(pollRes.status).toBe(200);
      const polled = (await pollRes.json()) as { id: string; secret: string };
      const decoded = decodeWorkSecret(polled.secret);
      const workToken = decoded.sessions_token;
      expect(workToken).toMatch(/^sk-ant-req-v2_[0-9A-Za-z]{49}$/);
      expect(workToken.length).toBe(ENVIRONMENT_WORK_TOKEN_LENGTH);
      expect(workToken.length).toBeLessThanOrEqual(64);

      const expectedHash = createHash("sha256").update(workToken).digest("hex");
      const dbRow = await rawSql
        .prepare("SELECT sealed_secret, work_token_hash, work_token_expires_at FROM managed_environment_work WHERE id = ?")
        .bind(polled.id)
        .first<{ sealed_secret: string; work_token_hash: string | null; work_token_expires_at: number | null }>();
      expect(dbRow).not.toBeNull();
      expect(dbRow!.work_token_hash).toBe(expectedHash);
      expect(dbRow!.work_token_expires_at).toBeGreaterThan(Date.now());
      const decryptedSecret = await new WebCryptoAesGcm(secretRoot, "managed.environment-work.secret").decrypt(dbRow!.sealed_secret);
      expect(decryptedSecret).not.toContain(workToken);
      expect(JSON.parse(decryptedSecret)).toMatchObject({ sessionsToken: "", tokenHash: expectedHash });

      // 3. Before ACK (state='queued'): Session read rejected, exact ACK succeeds
      expect((await api(`/v1/sessions/${sessionObj.id}`, { bearer: workToken })).status).toBe(401);
      expect((await api(`/v1/environments/${envObj.id}/work/${polled.id}/ack`, { method: "POST", bearer: workToken })).status).toBe(200);

      // 4. Hot-path positive cache: 10 repeated requests hit DB at most ONCE per TTL
      counter.resetCounter();
      expect((await api(`/v1/sessions/${sessionObj.id}`, { bearer: workToken })).status).toBe(200);
      expect((await api(`/v1/sessions/${sessionObj.id}/events`, { bearer: workToken })).status).toBe(200);
      expect((await api(`/v1/files/${fileIds[0]}`, { bearer: workToken })).status).toBe(200);
      expect((await api(`/v1/files/${fileIds[9]}/content`, { bearer: workToken })).status).toBe(200);
      expect((await api(`/v1/skills/${skillIds[0]}/versions`, { bearer: workToken })).status).toBe(200);
      expect((await api(`/v1/skills/${skillIds[9]}/versions`, { bearer: workToken })).status).toBe(200);
      expect((await api(`/v1/memory_stores/${memoryStoreIds[0]}/memories`, { bearer: workToken })).status).toBe(200);
      expect([200, 201]).toContain((await api(`/v1/memory_stores/${memoryStoreIds[1]}/memories`, { method: "POST", bearer: workToken, body: { path: "/notes.md", content: "hello" } })).status);
      expect((await api(`/v1/memory_stores/${memoryStoreIds[2]}/memories`, { bearer: workToken })).status).toBe(200);
      expect((await api(`/v1/sessions/${sessionObj.id}`, { bearer: workToken })).status).toBe(200);
      expect(counter.tokenHashLookups).toBe(1);

      // Corrupt CRC opaque token hits DB 0 times
      const badCrc = `${workToken.slice(0, -1)}${workToken.endsWith("A") ? "B" : "A"}`;
      expect((await api(`/v1/sessions/${sessionObj.id}`, { bearer: badCrc })).status).toBe(401);
      expect(counter.tokenHashLookups).toBe(1);

      // Write to read-only memory store is rejected
      expect((await api(`/v1/memory_stores/${memoryStoreIds[0]}/memories`, { method: "POST", bearer: workToken, body: { path: "/deny.md", content: "no" } })).status).toBe(401);

      // MCP proxy, inference proxy, and egress reject the Work token
      expect((await api(`/v1/oma/mcp-proxy/${sessionObj.id}/linear`, { method: "POST", bearer: workToken, body: {} })).status).toBe(401);
      expect((await api(`/v1/oma/inference-proxy/${sessionObj.id}/v1/messages`, { method: "POST", bearer: workToken, body: {} })).status).toBe(401);
      expect((await api(`/v1/oma/egress`, { method: "POST", bearer: workToken, body: {} })).status).toBe(401);

      // 5. Mid-session file attach via HTTP works immediately without re-issuing token; detach rejects immediately via local invalidation
      expect((await api(`/v1/files/${lateFile.id}/content`, { bearer: workToken })).status).toBe(401);
      const attachFileRes = await api(`/v1/sessions/${sessionObj.id}/resources`, {
        method: "POST",
        body: { type: "file", file_id: lateFile.id },
      });
      expect(attachFileRes.status).toBe(200);
      const attachedResource = (await attachFileRes.json()) as { id: string };
      expect((await api(`/v1/files/${lateFile.id}/content`, { bearer: workToken })).status).toBe(200);
      const detachFileRes = await api(`/v1/sessions/${sessionObj.id}/resources/${attachedResource.id}`, {
        method: "DELETE",
      });
      expect(detachFileRes.status).toBe(200);
      expect((await api(`/v1/files/${lateFile.id}/content`, { bearer: workToken })).status).toBe(401);

      // 6. Mid-session memory store attach works immediately (even with warm cache!) without re-issuing token
      expect((await api(`/v1/memory_stores/${lateMemoryStore.id}/memories`, { bearer: workToken })).status).toBe(401);
      const liveSessionRow = await rawSql
        .prepare("SELECT document FROM managed_sessions WHERE id = ?")
        .bind(sessionObj.id)
        .first<{ document: string }>();
      const sessionDoc = JSON.parse(liveSessionRow!.document) as { resources: Array<Record<string, unknown>> };
      sessionDoc.resources.push({ type: "memory_store", memoryStoreId: lateMemoryStore.id, access: "read_write" });
      await rawSql
        .prepare("UPDATE managed_sessions SET document = ? WHERE id = ?")
        .bind(JSON.stringify(sessionDoc), sessionObj.id)
        .run();
      expect([200, 201]).toContain((await api(`/v1/memory_stores/${lateMemoryStore.id}/memories`, {
        method: "POST",
        bearer: workToken,
        body: { path: "/live.md", content: "attached mid-session" },
      })).status);

      // 7. Archive Session via HTTP -> immediately invalidates cached token and rejects!
      expect((await api(`/v1/sessions/${sessionObj.id}/archive`, { method: "POST" })).status).toBe(200);
      expect((await api(`/v1/sessions/${sessionObj.id}`, { bearer: workToken })).status).toBe(401);

      // 8. Second Session: force-stop Work clears work_token_hash and rejects immediately
      const session2Res = await api("/v1/sessions", {
        method: "POST",
        body: { agent: { id: agentObj.id, type: "agent", version: agentObj.version }, environment_id: envObj.id },
      });
      const session2 = (await session2Res.json()) as { id: string };
      const poll2 = (await (await api(`/v1/environments/${envObj.id}/work/poll`)).json()) as { id: string; secret: string };
      const token2 = decodeWorkSecret(poll2.secret).sessions_token;
      expect((await api(`/v1/environments/${envObj.id}/work/${poll2.id}/ack`, { method: "POST", bearer: token2 })).status).toBe(200);
      expect((await api(`/v1/sessions/${session2.id}`, { bearer: token2 })).status).toBe(200);

      // DB outage while cache is cold returns 503 (never 401)
      expect((await api(`/v1/environments/${envObj.id}/work/${poll2.id}/stop`, { method: "POST", body: { force: true } })).status).toBe(200);
      expect((await api(`/v1/sessions/${session2.id}`, { bearer: token2 })).status).toBe(401);
      const stoppedRow = await rawSql
        .prepare("SELECT work_token_hash FROM managed_environment_work WHERE id = ?")
        .bind(poll2.id)
        .first<{ work_token_hash: string | null }>();
      expect(stoppedRow?.work_token_hash).toBeNull();

      // 9. Third Session: reclaim rotates generation & token; old generation rejected immediately; DB outage -> 503
      const session3 = (await (await api("/v1/sessions", {
        method: "POST",
        body: { agent: { id: agentObj.id, type: "agent", version: agentObj.version }, environment_id: envObj.id },
      })).json()) as { id: string };
      const poll3a = (await (await api(`/v1/environments/${envObj.id}/work/poll`)).json()) as { id: string; secret: string };
      const token3Gen1 = decodeWorkSecret(poll3a.secret).sessions_token;
      expect((await api(`/v1/environments/${envObj.id}/work/${poll3a.id}/ack`, { method: "POST", bearer: token3Gen1 })).status).toBe(200);
      expect((await api(`/v1/sessions/${session3.id}`, { bearer: token3Gen1 })).status).toBe(200);

      // Expire lease and reclaim as generation 2
      await rawSql
        .prepare("UPDATE managed_environment_work SET claim_at = ? WHERE id = ?")
        .bind(Date.now() - 120_000, poll3a.id)
        .run();
      const poll3b = (await (await api(`/v1/environments/${envObj.id}/work/poll`)).json()) as { id: string; secret: string };
      const token3Gen2 = decodeWorkSecret(poll3b.secret).sessions_token;
      expect(token3Gen2).not.toBe(token3Gen1);
      // Old generation 1 token is rejected immediately
      expect((await api(`/v1/sessions/${session3.id}`, { bearer: token3Gen1 })).status).toBe(401);
      // Ack generation 2 -> accepted
      expect((await api(`/v1/environments/${envObj.id}/work/${poll3b.id}/ack`, { method: "POST", bearer: token3Gen2 })).status).toBe(200);
      // Simulate DB outage before gen2 enters cache -> 503 (never 401)
      counter.setFailLookup(true);
      expect((await api(`/v1/sessions/${session3.id}`, { bearer: token3Gen2 })).status).toBe(503);
      counter.setFailLookup(false);
      expect((await api(`/v1/sessions/${session3.id}`, { bearer: token3Gen2 })).status).toBe(200);

      // 10. Backward compatibility: legacy sk-ant-req-v1. sealed token still verifies until expiry
      const session4 = (await (await api("/v1/sessions", {
        method: "POST",
        body: { agent: { id: agentObj.id, type: "agent", version: agentObj.version }, environment_id: envObj.id },
      })).json()) as { id: string };
      const poll4 = (await (await api(`/v1/environments/${envObj.id}/work/poll`)).json()) as { id: string; secret: string };
      const now = new Date();
      const v1Issuer = new SealedEnvironmentWorkSessionCredentialIssuer({
        crypto: new WebCryptoAesGcm(secretRoot, "managed.environment-work.session-token"),
        now: () => now,
        ttlMs: 60_000,
        apiBaseUrl: "https://control.test",
      });
      const v1Issued = await v1Issuer.issue({
        workspaceId: "default",
        environment: { id: envObj.id } as never,
        session: { id: session4.id, agent: { skills: [] }, resources: [] } as never,
        workId: poll4.id,
      });
      if (v1Issued.type !== "issued") throw new Error("expected v1 issued");
      const v1Bound = await v1Issuer.bindToClaim({
        secret: v1Issued.secret,
        claimedAt: now.toISOString(),
        generation: 1,
      });
      const v1SealedSecret = await new WebCryptoAesGcm(secretRoot, "managed.environment-work.secret").encrypt(
        JSON.stringify(v1Bound.secret),
      );
      await rawSql
        .prepare(
          `UPDATE managed_environment_work
              SET state = 'active', sealed_secret = ?, claim_at = ?, claim_generation = 1,
                  work_token_hash = NULL, work_token_expires_at = NULL
            WHERE id = ?`,
        )
        .bind(v1SealedSecret, now.getTime(), poll4.id)
        .run();
      expect(v1Bound.secret.sessionsToken).toMatch(/^sk-ant-req-v1\./);
      expect((await api(`/v1/sessions/${session4.id}`, { bearer: v1Bound.secret.sessionsToken })).status).toBe(200);

      // Expired v1 token is rejected
      const expiredIssuer = new SealedEnvironmentWorkSessionCredentialIssuer({
        crypto: new WebCryptoAesGcm(secretRoot, "managed.environment-work.session-token"),
        now: () => new Date(now.getTime() - 120_000),
        ttlMs: 60_000,
      });
      const v1ExpIssued = await expiredIssuer.issue({
        workspaceId: "default",
        environment: { id: envObj.id } as never,
        session: { id: session4.id, agent: { skills: [] }, resources: [] } as never,
        workId: poll4.id,
      });
      if (v1ExpIssued.type !== "issued") throw new Error("expected v1 issued");
      const v1ExpBound = await expiredIssuer.bindToClaim({
        secret: v1ExpIssued.secret,
        claimedAt: now.toISOString(),
        generation: 1,
      });
      expect((await api(`/v1/sessions/${session4.id}`, { bearer: v1ExpBound.secret.sessionsToken })).status).toBe(401);
    } finally {
      await cp.stop();
      await rm(root, { recursive: true, force: true });
    }
  }, 60_000);
});
