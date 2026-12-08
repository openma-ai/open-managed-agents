import { describe, expect, it } from "vitest";
import {
  ENVIRONMENT_WORK_TOKEN_LENGTH,
  ENVIRONMENT_WORK_TOKEN_PREFIX,
  environmentWorkTokenSha256Hex,
  type ResolvedEnvironmentWorkTokenRecord,
} from "@open-managed-agents/domain/environment-work";
import {
  authenticateEnvironmentWorkSessionBearer,
  authenticateWorkStartupFailureBearer,
  environmentWorkBearerCodec,
  EnvironmentWorkSessionTokenIssuer,
  EnvironmentWorkTokenCache,
  OpaqueEnvironmentWorkSessionCredentialIssuer,
  SealedEnvironmentWorkSessionCredentialIssuer,
} from "../src";

const environment = {
  id: "env_self_01",
  archivedAt: null,
  config: { type: "self_hosted" as const },
  createdAt: "2026-08-26T09:00:00.000Z",
  description: null,
  metadata: {},
  name: "Self hosted",
  updatedAt: "2026-08-26T09:00:00.000Z",
};

const session = {
  id: "session_01",
  agent: {
    id: "agent_01",
    description: null,
    mcpServers: [],
    model: { id: "claude-opus-5" },
    multiagent: null,
    name: "Agent",
    skills: [
      { skillId: "skill_allowed", type: "custom" as const, version: "3" },
      { skillId: "skill_latest", type: "custom" as const, version: "latest" },
    ],
    system: null,
    tools: [],
    version: 1,
  },
  archivedAt: null,
  budget: null,
  createdAt: "2026-08-26T09:20:00.000Z",
  environmentId: "env_self_01",
  metadata: {},
  outcomeEvaluations: [],
  resources: [
    {
      id: "resource_file_allowed",
      type: "file" as const,
      createdAt: "2026-08-26T09:20:00.000Z",
      fileId: "file_allowed",
      mountPath: "/mnt/session/uploads/file_allowed",
      updatedAt: "2026-08-26T09:20:00.000Z",
    },
    {
      type: "memory_store" as const,
      memoryStoreId: "mem_read_only",
      access: "read_only" as const,
    },
    {
      type: "memory_store" as const,
      memoryStoreId: "mem_read_write",
      access: "read_write" as const,
    },
  ],
  stats: {},
  status: "running" as const,
  title: null,
  updatedAt: "2026-08-26T09:20:00.000Z",
  usage: {},
  vaultIds: [],
};

describe("Environment Work Session credential issuer", () => {
  it("issues the structured runner secret without wire encoding", async () => {
    const issuer = new OpaqueEnvironmentWorkSessionCredentialIssuer({
      nextToken: () => "credential_01",
      apiBaseUrl: "https://openma.test",
    });

    await expect(
      issuer.issue({
        workspaceId: "workspace_01",
        environment,
        session,
        workId: "work_01",
      }),
    ).resolves.toEqual({
      type: "issued",
      secret: {
        sessionsToken: "sk-ant-req-credential_01",
        apiBaseUrl: "https://openma.test",
      },
    });
  });

  it("issues a sealed per-work token and authorizes only its worker resource paths", async () => {
    const sealed = new Map<string, string>();
    let counter = 0;
    const crypto = {
      encrypt: async (plaintext: string) => {
        const ciphertext = `cipher_${++counter}`;
        sealed.set(ciphertext, plaintext);
        return ciphertext;
      },
      decrypt: async (ciphertext: string) => {
        const plaintext = sealed.get(ciphertext);
        if (plaintext === undefined) throw new Error("invalid ciphertext");
        return plaintext;
      },
    };
    const now = new Date("2026-09-03T04:00:00.000Z");
    const issuer = new SealedEnvironmentWorkSessionCredentialIssuer({
      crypto,
      now: () => now,
      ttlMs: 60_000,
      apiBaseUrl: "https://openma.test",
    });
    const issued = await issuer.issue({
      workspaceId: "workspace_01",
      environment,
      session,
      workId: "work_01",
    });
    if (issued.type !== "issued") throw new Error("expected issued credential");
    expect(issued.secret.apiBaseUrl).toBe("https://openma.test");
    expect(issued.secret.sessionsToken).toMatch(/^sk-ant-req-v1\./);
    const bound = await issuer.bindToClaim({
      secret: issued.secret,
      claimedAt: "2026-09-03T04:00:00.000Z",
      generation: 1,
    });

    const authorize = (method: string, path: string, at = now) =>
      authenticateEnvironmentWorkSessionBearer({
        token: bound.secret.sessionsToken,
        method,
        path,
        crypto,
        now: () => at,
      });

    for (const [method, path] of [
      ["POST", "/v1/environments/env_self_01/work/work_01/ack"],
      ["POST", "/v1/environments/env_self_01/work/work_01/heartbeat"],
      ["POST", "/v1/environments/env_self_01/work/work_01/stop"],
      ["GET", "/v1/sessions/session_01"],
      ["GET", "/v1/sessions/session_01/events"],
      ["POST", "/v1/sessions/session_01/events"],
      ["GET", "/v1/sessions/session_01/events/stream"],
      ["POST", "/v1/oma/sessions/session_01/runtime-events"],
      ["GET", "/v1/skills/skill_allowed/versions/3"],
      ["GET", "/v1/skills/skill_allowed/versions/3/content"],
      ["GET", "/v1/skills/skill_latest/versions"],
      ["GET", "/v1/skills/skill_latest/versions/1759178010641129"],
      ["GET", "/v1/skills/skill_latest/versions/1759178010641129/content"],
      ["GET", "/v1/files/file_allowed"],
      ["GET", "/v1/files/file_allowed/content"],
      ["GET", "/v1/memory_stores/mem_read_only/memories"],
      ["POST", "/v1/memory_stores/mem_read_write/memories"],
      ["DELETE", "/v1/memory_stores/mem_read_write/memories/memory_01"],
    ] as const) {
      await expect(authorize(method, path)).resolves.toEqual({
        claimedAt: "2026-09-03T04:00:00.000Z",
        environmentId: "env_self_01",
        generation: 1,
        sessionId: "session_01",
        workId: "work_01",
        workspaceId: "workspace_01",
      });
    }

    for (const [method, path] of [
      ["GET", "/v1/oma/mcp-proxy/session_01/linear"],
      ["POST", "/v1/oma/mcp-proxy/session_01/linear"],
      ["DELETE", "/v1/oma/mcp-proxy/session_01/linear"],
      ["POST", "/v1/oma/inference-proxy/session_01/v1/responses"],
      ["GET", "/v1/oma/inference-proxy/session_01/v1/models"],
      ["POST", "/v1/environments/env_self_01/work/work_other/ack"],
      ["POST", "/v1/environments/env_other/work/work_01/ack"],
      ["GET", "/v1/environments/env_self_01/work/work_01/ack"],
      ["POST", "/v1/environments/env_self_01/work/work_01/ack/extra"],
      ["POST", "/v1/environments/env_self_01/work/work_other/heartbeat"],
      ["GET", "/v1/sessions/session_other"],
      ["POST", "/v1/oma/mcp-proxy/session_other/linear"],
      ["POST", "/v1/oma/mcp-proxy/session_01"],
      ["POST", "/v1/oma/inference-proxy/session_other/v1/responses"],
      ["POST", "/v1/oma/inference-proxy/session_01"],
      ["POST", "/v1/sessions/session_01"],
      ["GET", "/v1/oma/sessions/session_01/runtime-events"],
      ["POST", "/v1/oma/sessions/session_other/runtime-events"],
      ["POST", "/v1/oma/sessions/session_01/runtime-events/extra"],
      ["GET", "/v1/skills/skill_other/versions/3/content"],
      ["GET", "/v1/skills/skill_allowed/versions/4/content"],
      ["GET", "/v1/skills/skill_latest/versions/not-a-concrete-version/content"],
      ["GET", "/v1/files"],
      ["GET", "/v1/files/file_other/content"],
      ["POST", "/v1/files/file_allowed"],
      ["DELETE", "/v1/files/file_allowed"],
      ["POST", "/v1/memory_stores/mem_read_only/memories"],
      ["GET", "/v1/memory_stores/mem_other/memories"],
      ["GET", "/v1/agents"],
    ] as const) {
      await expect(authorize(method, path)).resolves.toBeNull();
    }
    await expect(
      authorize("GET", "/v1/sessions/session_01", new Date(now.getTime() + 60_001)),
    ).resolves.toBeNull();
    await expect(
      authenticateEnvironmentWorkSessionBearer({
        token: `${bound.secret.sessionsToken}tampered`,
        method: "GET",
        path: "/v1/sessions/session_01",
        crypto,
        now: () => now,
      }),
    ).resolves.toBeNull();
  });

  it("rotates the sessions token for every claimed generation and consults the current lease", async () => {
    const sealed = new Map<string, string>();
    let counter = 0;
    const crypto = {
      encrypt: async (plaintext: string) => {
        const ciphertext = `claim_cipher_${++counter}`;
        sealed.set(ciphertext, plaintext);
        return ciphertext;
      },
      decrypt: async (ciphertext: string) => {
        const plaintext = sealed.get(ciphertext);
        if (plaintext === undefined) throw new Error("invalid ciphertext");
        return plaintext;
      },
    };
    const now = new Date("2026-09-03T04:00:00.000Z");
    const issuer = new SealedEnvironmentWorkSessionCredentialIssuer({
      crypto,
      now: () => now,
      ttlMs: 60_000,
    });
    const issued = await issuer.issue({
      workspaceId: "workspace_01",
      environment,
      session,
      workId: "work_01",
    });
    if (issued.type !== "issued") throw new Error("expected issued credential");

    const first = await issuer.bindToClaim({
      secret: issued.secret,
      claimedAt: "2026-09-03T04:00:01.000Z",
      generation: 1,
    });
    const second = await issuer.bindToClaim({
      secret: first.secret,
      claimedAt: "2026-09-03T04:00:02.000Z",
      generation: 2,
    });

    expect(first.secret.sessionsToken).not.toBe(issued.secret.sessionsToken);
    expect(second.secret.sessionsToken).not.toBe(first.secret.sessionsToken);
    const currentChecks: object[] = [];
    await expect(authenticateEnvironmentWorkSessionBearer({
      token: first.secret.sessionsToken,
      method: "POST",
      path: "/v1/sessions/session_01/events",
      crypto,
      now: () => now,
      isCurrent: async (claim) => {
        currentChecks.push(claim);
        return false;
      },
    })).resolves.toBeNull();
    expect(currentChecks).toEqual([
      expect.objectContaining({
        workspaceId: "workspace_01",
        environmentId: "env_self_01",
        sessionId: "session_01",
        workId: "work_01",
        claimedAt: "2026-09-03T04:00:01.000Z",
        generation: 1,
      }),
    ]);
  });

  it("issues constant-length (<= 64 chars) opaque v2 handles regardless of attached skills, files, and memory stores", async () => {
    const now = new Date("2026-09-03T04:00:00.000Z");
    const issuer = new EnvironmentWorkSessionTokenIssuer({
      now: () => now,
      ttlMs: 60_000,
      apiBaseUrl: "https://openma.test",
    });

    const heavySession = {
      ...session,
      agent: {
        ...session.agent,
        skills: Array.from({ length: 10 }, (_, idx) => ({
          skillId: `skill_heavy_${idx}`,
          type: "custom" as const,
          version: `${idx + 1}`,
        })),
      },
      resources: [
        ...Array.from({ length: 10 }, (_, idx) => ({
          id: `resource_file_${idx}`,
          type: "file" as const,
          createdAt: "2026-08-26T09:20:00.000Z",
          fileId: `file_heavy_${idx}`,
          mountPath: `/mnt/session/uploads/file_${idx}`,
          updatedAt: "2026-08-26T09:20:00.000Z",
        })),
        ...Array.from({ length: 3 }, (_, idx) => ({
          type: "memory_store" as const,
          memoryStoreId: `mem_heavy_${idx}`,
          access: idx === 0 ? ("read_only" as const) : ("read_write" as const),
        })),
      ],
    };

    const issued = await issuer.issue({
      workspaceId: "workspace_01",
      environment,
      session: heavySession,
      workId: "work_01",
    });
    if (issued.type !== "issued") throw new Error("expected issued credential");

    expect(issued.secret.sessionsToken.startsWith(ENVIRONMENT_WORK_TOKEN_PREFIX)).toBe(true);
    expect(issued.secret.sessionsToken.length).toBe(ENVIRONMENT_WORK_TOKEN_LENGTH);
    expect(issued.secret.sessionsToken.length).toBeLessThanOrEqual(64);
    expect(issued.secret.tokenHash).toBe(await environmentWorkTokenSha256Hex(issued.secret.sessionsToken));
    expect(issued.secret.tokenExpiresAt).toBe(new Date(now.getTime() + 60_000).toISOString());
    expect(issued.secret.apiBaseUrl).toBe("https://openma.test");

    // bindToClaim rotates to a fresh constant-length opaque handle without re-sealing ciphertext
    const first = await issuer.bindToClaim({
      secret: issued.secret,
      claimedAt: "2026-09-03T04:00:01.000Z",
      generation: 1,
    });
    const second = await issuer.bindToClaim({
      secret: { ...first.secret, sessionsToken: "" }, // works even when DB dropped plaintext
      claimedAt: "2026-09-03T04:00:02.000Z",
      generation: 2,
    });

    expect(first.secret.sessionsToken).not.toBe(issued.secret.sessionsToken);
    expect(second.secret.sessionsToken).not.toBe(first.secret.sessionsToken);
    expect(first.secret.sessionsToken.length).toBe(ENVIRONMENT_WORK_TOKEN_LENGTH);
    expect(second.secret.sessionsToken.length).toBe(ENVIRONMENT_WORK_TOKEN_LENGTH);
    expect(first.secret.claimGeneration).toBe(1);
    expect(second.secret.claimGeneration).toBe(2);
    expect(second.secret.tokenHash).toBe(await environmentWorkTokenSha256Hex(second.secret.sessionsToken));
    expect(second.secret.tokenHash).not.toBe(first.secret.tokenHash);
  });

  it("caches positive opaque token resolutions (<= 1 store read per TTL), rejects negatives without caching, and evaluates live Session resources", async () => {
    let nowMs = Date.parse("2026-09-03T04:00:00.000Z");
    const clock = () => new Date(nowMs);
    const issuer = new EnvironmentWorkSessionTokenIssuer({
      now: clock,
      ttlMs: 120_000,
      apiBaseUrl: "https://openma.test",
    });
    const issued = await issuer.issue({
      workspaceId: "workspace_01",
      environment,
      session,
      workId: "work_01",
    });
    if (issued.type !== "issued") throw new Error("expected issued");
    const bound = await issuer.bindToClaim({
      secret: issued.secret,
      claimedAt: new Date(nowMs).toISOString(),
      generation: 1,
    });
    const token = bound.secret.sessionsToken;
    const tokenHash = bound.secret.tokenHash!;

    let record: ResolvedEnvironmentWorkTokenRecord | null = {
      workspaceId: "workspace_01",
      environmentId: "env_self_01",
      sessionId: "session_01",
      workId: "work_01",
      state: "active",
      tokenHash,
      expiresAt: bound.secret.tokenExpiresAt!,
      claim: { workerId: "worker_01", generation: 1, claimedAt: new Date(nowMs).toISOString() },
      heartbeatTtlSeconds: 90,
      session: {
        archivedAt: null,
        environmentId: "env_self_01",
        skills: [{ skillId: "skill_allowed", version: "3" }],
        files: [{ fileId: "file_allowed" }],
        memoryStores: [{ memoryStoreId: "mem_read_only", access: "read_only" }],
      },
    };

    let storeReads = 0;
    const resolveByTokenHash = async (hash: string) => {
      storeReads += 1;
      return record !== null && record.tokenHash === hash ? structuredClone(record) : null;
    };
    const cache = new EnvironmentWorkTokenCache({ ttlMs: 30_000, maxEntries: 2 });
    const codec = environmentWorkBearerCodec({ resolveByTokenHash, cache, now: clock });

    // Corrupt / bad-CRC opaque token never even hits the store (0 DB reads)
    const tampered = `${token.slice(0, -1)}${token.endsWith("A") ? "B" : "A"}`;
    await expect(codec.open({ token: tampered, method: "GET", path: "/v1/sessions/session_01" }, async () => true)).resolves.toBeNull();
    expect(storeReads).toBe(0);

    // 10 repeated hot-path requests hit the store at most ONCE per TTL
    const hotPaths: ReadonlyArray<[string, string]> = [
      ["GET", "/v1/sessions/session_01"],
      ["GET", "/v1/sessions/session_01/events"],
      ["POST", "/v1/sessions/session_01/events"],
      ["GET", "/v1/sessions/session_01/events/stream"],
      ["POST", "/v1/oma/sessions/session_01/runtime-events"],
      ["GET", "/v1/skills/skill_allowed/versions/3/content"],
      ["GET", "/v1/files/file_allowed/content"],
      ["GET", "/v1/memory_stores/mem_read_only/memories"],
      ["GET", "/v1/sessions/session_01"],
      ["GET", "/v1/files/file_allowed"],
    ];
    for (const [method, path] of hotPaths) {
      await expect(codec.open({ token, method, path }, async () => true)).resolves.toEqual({
        workspaceId: "workspace_01",
        environmentId: "env_self_01",
        sessionId: "session_01",
        workId: "work_01",
        claimedAt: "2026-09-03T04:00:00.000Z",
        generation: 1,
      });
    }
    expect(storeReads).toBe(1);

    // MCP proxy and inference proxy are always rejected (work bearer is protocol-only)
    await expect(codec.open({ token, method: "POST", path: "/v1/oma/mcp-proxy/session_01/linear" }, async () => true)).resolves.toBeNull();
    await expect(codec.open({ token, method: "POST", path: "/v1/oma/inference-proxy/session_01/v1/responses" }, async () => true)).resolves.toBeNull();

    // Mid-session memory store attach: even with warm cache, resource-route miss refreshes once and succeeds immediately!
    record.session.memoryStores = [
      ...record.session.memoryStores,
      { memoryStoreId: "mem_attached_mid_session", access: "read_write" },
    ];
    await expect(
      codec.open({ token, method: "POST", path: "/v1/memory_stores/mem_attached_mid_session/memories" }, async () => true),
    ).resolves.toMatchObject({ sessionId: "session_01", workId: "work_01" });
    expect(storeReads).toBe(2);
    // Subsequent calls for the newly attached store hit the refreshed cache (no additional DB read)
    await expect(
      codec.open({ token, method: "DELETE", path: "/v1/memory_stores/mem_attached_mid_session/memories/m1" }, async () => true),
    ).resolves.toMatchObject({ sessionId: "session_01", workId: "work_01" });
    expect(storeReads).toBe(2);

    // Mid-session memory store detach + local invalidation -> rejected immediately
    record.session.memoryStores = record.session.memoryStores.filter((m) => m.memoryStoreId !== "mem_attached_mid_session");
    cache.invalidateSession("workspace_01", "session_01");
    await expect(
      codec.open({ token, method: "POST", path: "/v1/memory_stores/mem_attached_mid_session/memories" }, async () => true),
    ).resolves.toBeNull();
    expect(storeReads).toBe(3);

    // Re-warm cache, then test TTL-bounded expiry when mutated externally without local invalidation
    await expect(codec.open({ token, method: "GET", path: "/v1/memory_stores/mem_read_only/memories" }, async () => true)).resolves.not.toBeNull();
    expect(storeReads).toBe(4);
    record.session.memoryStores = [];
    nowMs += 30_001; // past 30s TTL
    await expect(codec.open({ token, method: "GET", path: "/v1/memory_stores/mem_read_only/memories" }, async () => true)).resolves.toBeNull();
    expect(storeReads).toBe(5);

    // Work control endpoints (/heartbeat, /stop, /ack) ALWAYS bypass cache
    record.session.memoryStores = [{ memoryStoreId: "mem_read_only", access: "read_only" }];
    await expect(codec.open({ token, method: "GET", path: "/v1/sessions/session_01" }, async () => true)).resolves.not.toBeNull();
    expect(storeReads).toBe(6);
    await expect(codec.open({ token, method: "POST", path: "/v1/environments/env_self_01/work/work_01/heartbeat" }, async () => true)).resolves.not.toBeNull();
    expect(storeReads).toBe(7);

    // Archived Session immediately rejected once invalidated (and never cached negatively)
    record.session.archivedAt = new Date(nowMs).toISOString();
    cache.invalidateSession("workspace_01", "session_01");
    await expect(codec.open({ token, method: "GET", path: "/v1/sessions/session_01" }, async () => true)).resolves.toBeNull();
    expect(storeReads).toBe(8);
    // Un-archiving works on next call (proves negative result was NOT cached)
    record.session.archivedAt = null;
    await expect(codec.open({ token, method: "GET", path: "/v1/sessions/session_01" }, async () => true)).resolves.not.toBeNull();
    expect(storeReads).toBe(9);

    // Stopped Work rejected on hot path, allowed on startup-failed replay only
    record.state = "stopped";
    cache.invalidateWork("workspace_01", "work_01");
    await expect(codec.open({ token, method: "GET", path: "/v1/sessions/session_01" }, async () => true)).resolves.toBeNull();
    await expect(
      authenticateWorkStartupFailureBearer({
        token,
        path: "/v1/oma/sessions/session_01/startup-failed",
        resolveByTokenHash,
        now: clock,
      }),
    ).resolves.toMatchObject({ sessionId: "session_01", workId: "work_01", generation: 1 });

    // Queued Work only permits exact /ack (not Session read) and is never cached positively
    record.state = "queued";
    await expect(codec.open({ token, method: "GET", path: "/v1/sessions/session_01" }, async () => true)).resolves.toBeNull();
    await expect(codec.open({ token, method: "POST", path: "/v1/environments/env_self_01/work/work_01/ack" }, async () => true)).resolves.not.toBeNull();
    expect(cache.size).toBe(0);

    // DB lookup errors propagate (never swallowed into null/401)
    const dbErr = new Error("d1 unavailable");
    await expect(
      authenticateEnvironmentWorkSessionBearer({
        token,
        method: "GET",
        path: "/v1/sessions/session_01",
        resolveByTokenHash: async () => { throw dbErr; },
        now: clock,
      }),
    ).rejects.toBe(dbErr);
  });

  it("evicts oldest entries from EnvironmentWorkTokenCache when maxEntries is exceeded", () => {
    const cache = new EnvironmentWorkTokenCache({ ttlMs: 30_000, maxEntries: 2 });
    const nowMs = Date.parse("2026-09-03T04:00:00.000Z");
    const makeRecord = (i: number): ResolvedEnvironmentWorkTokenRecord => ({
      workspaceId: "ws",
      environmentId: "env",
      sessionId: `s_${i}`,
      workId: `w_${i}`,
      state: "active",
      tokenHash: String(i).repeat(64).slice(0, 64),
      expiresAt: new Date(nowMs + 60_000).toISOString(),
      claim: { workerId: "worker", generation: 1, claimedAt: new Date(nowMs).toISOString() },
      heartbeatTtlSeconds: 90,
      session: { archivedAt: null, environmentId: "env", skills: [], files: [], memoryStores: [] },
    });
    const r1 = makeRecord(1);
    const r2 = makeRecord(2);
    const r3 = makeRecord(3);
    cache.set(r1, nowMs);
    cache.set(r2, nowMs);
    // Touch r1 so r2 becomes least-recently-used
    expect(cache.get(r1.tokenHash, nowMs)).not.toBeNull();
    cache.set(r3, nowMs);
    expect(cache.size).toBe(2);
    expect(cache.get(r1.tokenHash, nowMs)).not.toBeNull();
    expect(cache.get(r2.tokenHash, nowMs)).toBeNull();
    expect(cache.get(r3.tokenHash, nowMs)).not.toBeNull();
  });
});
