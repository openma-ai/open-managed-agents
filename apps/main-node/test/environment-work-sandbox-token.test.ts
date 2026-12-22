// Self-hosted lane (ADR 0005): the sandbox token lives and dies with the
// protocol Environment Work claim. Drives the real control-plane Work
// application (poll / ack / heartbeat / stop) over SQLite and checks the
// token through Node's sandbox token capability with its default store (both
// token lanes) behind the shared auth middleware, so "rejected" is a real 401.
import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import { createBetterSqlite3SqlClient, type SqlClient } from "@open-managed-agents/sql-client";
import { ensureSessionExecutionCoordinatorSchema, SqlSessionExecutionCoordinator } from "@open-managed-agents/session-runtime-sql/coordination";
import { createAuthMiddleware } from "../../../packages/auth/src/index";
import { createNodeManagedAcpCapabilities } from "../../../packages/control-plane-node/src/lib/node-managed-acp-capability";
import { isCurrentEnvironmentWorkClaim } from "../../../packages/environment-work-store/src/index";
import { SqlEnvironmentWorkStore } from "../../../packages/environment-work-store-sql/src/index";
import { EnvironmentWorkApplicationService } from "../../../packages/managed-agents-application/src/environment-work/application";
import { authenticateSandboxEgress, issueSandboxCredential, issueSandboxToken } from "../../../packages/sandbox-gateway/src/index";
import { memoryEgressCaCipher } from "../../../packages/sandbox-gateway/test/memory-sandbox-token-store";
import {
  createSqlEnvironmentWorkSandboxTokenStore,
  createSqlGatewaySandboxTokenStore,
  environmentWorkSandboxTokenRef,
  isToolRequestSandboxFenceActive,
  toolRequestSandboxTokenRef,
} from "../../../packages/sandbox-gateway-sql/src/index";
import { managedToolRequestSchema, SqlToolRequestStore } from "../../../packages/managed-agents-adapters-sql/src/tool-dispatch-sql";
import { seedSandboxGatewaySessionRows } from "../../../packages/sandbox-gateway/test/gateway-store-conformance";

const workspaceId = "ws_self_hosted";
const environmentId = "env_self_hosted";
const sessionId = "sess_self_hosted";
const workId = "work_self_hosted";
const mcp = `/v1/oma/mcp-proxy/${sessionId}/server`;

async function database(): Promise<SqlClient> {
  const sql = await createBetterSqlite3SqlClient(":memory:");
  await ensureSessionExecutionCoordinatorSchema(sql);
  await sql.exec(managedToolRequestSchema);
  await sql.exec(`CREATE TABLE managed_sessions (
      workspace_id text NOT NULL, id text NOT NULL, document text NOT NULL, revision integer NOT NULL,
      agent_id text NOT NULL, agent_version integer NOT NULL, environment_id text NOT NULL, status text NOT NULL,
      created_at integer NOT NULL, updated_at integer NOT NULL, archived_at integer, PRIMARY KEY (workspace_id, id));
    CREATE TABLE managed_environments (
      workspace_id text NOT NULL, id text NOT NULL, document text NOT NULL, revision integer NOT NULL,
      created_at integer NOT NULL, updated_at integer NOT NULL, archived_at integer, PRIMARY KEY (workspace_id, id));
    CREATE TABLE managed_environment_work (
      workspace_id text NOT NULL, environment_id text NOT NULL, id text NOT NULL, session_id text,
      document text NOT NULL, sealed_secret text NOT NULL, claim_at integer, claim_worker_id text,
      claim_generation integer NOT NULL DEFAULT 0, heartbeat_ttl_seconds integer NOT NULL,
      revision integer NOT NULL, state text NOT NULL, created_at integer NOT NULL,
      runtime_publication_json text, sandbox_token_hashes text, sealed_egress_ca text, work_token_hash text, work_token_expires_at integer, PRIMARY KEY (workspace_id, id));
    CREATE TABLE managed_environment_work_workers (
      workspace_id text NOT NULL, environment_id text NOT NULL, worker_id text NOT NULL,
      last_polled_at integer NOT NULL, PRIMARY KEY (workspace_id, environment_id, worker_id));`);
  return sql;
}

async function fixture() {
  const sql = await database();
  const clock = { now: Date.UTC(2026, 10, 9, 12, 0, 0) };
  const now = () => new Date(clock.now);
  const store = new SqlEnvironmentWorkStore(sql, {
    seal: async ({ plaintext }) => ({ ciphertext: plaintext }),
    open: async ({ ciphertext }) => ({ plaintext: ciphertext }),
  });
  const work = new EnvironmentWorkApplicationService({
    workspaceId,
    environments: { find: async () => ({ id: environmentId, archivedAt: null }) },
    store,
    availability: { wait: async () => {} },
    credentials: {
      issue: async () => { throw new Error("unused"); },
      bindToClaim: async ({ secret }: { secret: { sessionsToken: string } }) => ({ secret }),
    },
    clock: { now },
  } as never);
  await seedSandboxGatewaySessionRows(sql, workspaceId, {
    id: sessionId, environmentId, vaultIds: [], agent: { id: "agent", version: 1 }, archivedAt: null,
  });
  await store.insert({
    workspaceId,
    record: {
      work: {
        id: workId, acknowledgedAt: null, createdAt: now().toISOString(), data: { type: "session", id: sessionId },
        environmentId, latestHeartbeatAt: null, metadata: {}, startedAt: null, state: "queued",
        stopRequestedAt: null, stoppedAt: null,
      },
      secret: { sessionsToken: "work-bearer" },
      claim: null,
      heartbeatTtlSeconds: 90,
    },
  });
  const tokens = createSqlEnvironmentWorkSandboxTokenStore(sql);
  const egressCaCipher = memoryEgressCaCipher(workspaceId);
  // Verification exactly as Node wires it: the default store over `sql`.
  const capabilities = createNodeManagedAcpCapabilities({ gatewayBaseUrl: "https://service.test", now: () => new Date(clock.now), sql, egressCaCipher });
  const hono = new Hono();
  hono.use("*", createAuthMiddleware({
    disabled: false,
    resolveSession: async () => null,
    resolveApiKey: async () => null,
    resolveBearerToken: async () => null,
    resolveSandboxToken: (request: { headers: Headers; method: string; path: string }) => capabilities.authenticateToken(request),
    defaultTenantForUser: async () => null,
    hasMembership: async () => true,
    ensureTenantForUser: async () => workspaceId,
  } as never));
  hono.all("*", (c) => c.json({ credential: c.get("auth_credential" as never) ?? null }));
  const status = async (token: string) =>
    (await hono.request(mcp, { method: "POST", headers: { authorization: `Bearer ${token}` } })).status;
  const claim = async (workerId = "worker") => {
    const polled = await work.pollEnvironmentWork({ environmentId, reclaimOlderThanMilliseconds: 0, workerId });
    if (polled.type !== "work") throw new Error("expected a claim");
    const stored = (await store.find({ workspaceId, environmentId, workId }))!;
    return stored.claim!.generation;
  };
  const issue = (generation: number) => issueSandboxToken(
    tokens,
    environmentWorkSandboxTokenRef({ workspaceId, environmentId, sessionId, workId, generation }),
    { scope: "all", now: () => clock.now },
  );
  const ack = async () => expect(await work.acknowledgeEnvironmentWork({ environmentId, workId })).toMatchObject({ type: "acknowledged" });
  return { sql, clock, work, store, status, claim, issue, ack, capabilities };
}

describe("self-hosted sandbox token follows the Environment Work claim", () => {
  it("Node's shared holder issues against Work, reuses one physical sandbox, and rotates only on replacement or reclaim", async () => {
    const f = await fixture();
    const first = await f.claim();
    const claim = { workspaceId, environmentId, sessionId, workId, generation: first };
    const firstCred = await f.capabilities.issueWorkCredential(claim, "acp-sandbox", "box-a");
    const token = firstCred.token;
    expect(firstCred.egressCaCertPem).toContain("-----BEGIN CERTIFICATE-----");
    expect(await f.capabilities.issueWork(claim, "acp-sandbox", "box-a")).toBe(token);
    await f.ack();
    expect(await f.status(token)).toBe(200);
    await expect(f.capabilities.issueWork(claim, null, "box-a")).rejects.toThrow(/scope/);
    const replacementCred = await f.capabilities.issueWorkCredential(claim, "acp-sandbox", "box-b");
    const replacement = replacementCred.token;
    expect(replacement).not.toBe(token);
    // Rotating token within the SAME Work claim preserves the attempt's egress CA!
    expect(replacementCred.egressCaCertPem).toBe(firstCred.egressCaCertPem);
    expect(await f.status(token)).toBe(401);
    expect(await f.status(replacement)).toBe(200);
    const row = await f.sql.prepare("SELECT sandbox_token_hashes, sealed_egress_ca FROM managed_environment_work WHERE id = ?").bind(workId).first<{sandbox_token_hashes:string; sealed_egress_ca:string | null}>();
    expect(JSON.parse(row!.sandbox_token_hashes)).toHaveLength(1);
    expect(row!.sealed_egress_ca).not.toBeNull();
    expect(row!.sealed_egress_ca).not.toContain("PRIVATE KEY");
    f.clock.now += 90_001;
    const next = await f.claim();
    // Claiming a new generation clears both sandbox_token_hashes and sealed_egress_ca atomically!
    const clearedOnClaim = await f.sql.prepare("SELECT sandbox_token_hashes, sealed_egress_ca FROM managed_environment_work WHERE id = ?").bind(workId).first<{sandbox_token_hashes:string | null; sealed_egress_ca:string | null}>();
    expect(clearedOnClaim).toEqual({ sandbox_token_hashes: null, sealed_egress_ca: null });
    await expect(f.capabilities.issueWork(claim, "acp-sandbox", "box-b")).rejects.toThrow(/stale/);
    const currentCred = await f.capabilities.issueWorkCredential({ ...claim, generation: next }, "acp-sandbox", "box-b");
    const current = currentCred.token;
    expect(currentCred.egressCaCertPem).not.toBe(firstCred.egressCaCertPem);
    await f.ack();
    expect(await f.status(current)).toBe(200);
    expect(await f.status(replacement)).toBe(401);
    expect(await f.sql.prepare("SELECT COUNT(*) AS count FROM managed_session_executions").first()).toEqual({count:0});
  });
  it("a rebuilt host revokes the old holder and a cached delivery cannot revive its hash", async () => {
    const f = await fixture();
    const generation = await f.claim();
    const claim = { workspaceId, environmentId, sessionId, workId, generation };
    const old = await f.capabilities.issueWork(claim, "acp-sandbox", "box-a");
    await f.ack();
    const rebuilt = createNodeManagedAcpCapabilities({ gatewayBaseUrl: "https://service.test", now: () => new Date(f.clock.now), sql: f.sql });
    const current = await rebuilt.issueWork(claim, "acp-sandbox", "box-a");
    expect(current).not.toBe(old);
    await expect(f.capabilities.issueWork(claim, "acp-sandbox", "box-a")).rejects.toThrow(/stale/);
    expect(await f.status(old)).toBe(401);
    expect(await f.status(current)).toBe(200);
  });

  it("verifies only once acknowledged and survives heartbeats inside the lease", async () => {
    const f = await fixture();
    const generation = await f.claim();
    const token = await f.issue(generation);
    expect(await f.status(token)).toBe(401); // queued: not running yet
    await f.ack();
    expect(await f.status(token)).toBe(200);
    f.clock.now += 60_000;
    await expect(f.work.heartbeatEnvironmentWork({ environmentId, workId })).resolves.toMatchObject({ type: "recorded" });
    f.clock.now += 60_000;
    expect(await f.status(token)).toBe(200); // the heartbeat extended the claim's lease
  });

  it("returns 401 for the token once the Work heartbeat answers 412 (lease expired); the re-claim signs a working token", async () => {
    const f = await fixture();
    const first = await f.claim();
    const old = await f.issue(first);
    await f.ack();
    expect(await f.status(old)).toBe(200);
    f.clock.now += 90_000;
    await expect(f.work.heartbeatEnvironmentWork({ environmentId, workId }))
      .resolves.toMatchObject({ type: "precondition_failed" });
    expect(await f.status(old)).toBe(401);
    const second = await f.claim("worker-b");
    expect(second).toBe(first + 1);
    await expect(f.issue(first)).rejects.toThrow(/stale/u);
    const current = await f.issue(second);
    await f.ack();
    expect(await f.status(current)).toBe(200);
    expect(await f.status(old)).toBe(401);
  });

  it("returns 401 for the old token after another worker reclaims; the new claim signs a new token", async () => {
    const f = await fixture();
    const first = await f.claim("worker-a");
    const old = await f.issue(first);
    await f.ack();
    f.clock.now += 90_001;
    const second = await f.claim("worker-b");
    expect(second).toBe(first + 1);
    expect((await f.store.find({ workspaceId, environmentId, workId }))!.claim!.workerId).toBe("worker-b");
    // Rewind inside the old lease window: the reclaim alone revokes it.
    f.clock.now -= 60_000;
    expect(await f.status(old)).toBe(401);
    // The previous holder's Work bearer is fenced from the Work API as well.
    await expect(isCurrentEnvironmentWorkClaim({ store: f.store, now: () => new Date(f.clock.now) }, {
      workspaceId, environmentId, sessionId, workId, claimedAt: "", generation: first, token: "work-bearer",
      method: "POST", path: `/v1/environments/${environmentId}/work/${workId}/heartbeat`,
    })).resolves.toBe(false);
    await expect(f.issue(first)).rejects.toThrow(/stale/u);
    const current = await f.issue(second);
    await f.ack();
    expect(await f.status(current)).toBe(200);
    expect(await f.status(old)).toBe(401);
  });

  it.each([
    ["force stop", true],
    ["graceful stop", false],
  ] as const)("returns 401 once the Work ends (%s)", async (_name, force) => {
    const f = await fixture();
    const token = await f.issue(await f.claim());
    await f.ack();
    expect(await f.status(token)).toBe(200);
    await expect(f.work.stopEnvironmentWork({ environmentId, workId, force })).resolves.toMatchObject({ type: "stopped" });
    expect(await f.status(token)).toBe(401);
  });

  it("issues only for the claim's own environment and claim reference", async () => {
    const f = await fixture();
    const generation = await f.claim();
    const tokens = createSqlEnvironmentWorkSandboxTokenStore(f.sql);
    const ref = environmentWorkSandboxTokenRef({ workspaceId, environmentId, sessionId, workId, generation });
    const options = { scope: "all" as const, now: () => f.clock.now };
    for (const wrong of [
      { ...ref, ownerId: "env_other" },
      { ...ref, attemptId: "attempt_1" },
      { ...ref, generation: generation + 1 },
      { ...ref, sessionId: "sess_other" },
    ]) {
      await expect(issueSandboxToken(tokens, wrong, options)).rejects.toThrow(/stale|not found/u);
    }
    await expect(issueSandboxToken(tokens, ref, options)).resolves.toMatch(/^oma_sbx_/u);
  });
});

describe("Node verifies a Session's sandbox token on either lane through one store", () => {
  it("accepts the Work claim's token and an execution attempt's token of the same Session; a hash held by both is 503, never a pick", async () => {
    const f = await fixture();
    const work = await f.issue(await f.claim());
    await f.ack();
    const executions = new SqlSessionExecutionCoordinator(f.sql);
    const at = new Date(f.clock.now).toISOString();
    await executions.admit({ execution: { id: "exec", workspaceId, sessionId, admittedAt: at, events: [{ id: "evt", type: "user.message", content: [], processedAt: at }] } });
    const claimed = await executions.claim({ workspaceId, sessionId, ownerId: "owner", attemptId: "attempt", claimedAt: at, leaseTtlMs: 60_000 });
    if (claimed.type !== "claimed") throw new Error("expected an execution claim");
    const attempt = await f.capabilities.issueEgress(claimed.fence, "acp-sandbox");
    expect(await f.status(work)).toBe(200);
    expect(await f.status(attempt)).toBe(200);
    // Broken invariant: the attempt's hash also on the Work claim.
    await f.sql.prepare(`UPDATE managed_environment_work SET sandbox_token_hashes =
        (SELECT sandbox_token_hashes FROM managed_session_executions WHERE workspace_id = ? AND id = ?)
      WHERE workspace_id = ? AND id = ?`).bind(workspaceId, claimed.fence.executionId, workspaceId, workId).run();
    expect(await f.status(attempt)).toBe(503);
  });

  it("issues egress-only sandbox tokens bound to active durable tool-request leases and revokes them on complete/cancel", async () => {
    const f = await fixture();
    const store = new SqlToolRequestStore(f.sql, { dialect: "sqlite" });
    const gatewayTokens = createSqlGatewaySandboxTokenStore(f.sql);
    const nowIso = new Date(f.clock.now).toISOString();
    await store.enqueue({
      id: "treq_egress_1",
      idempotencyKey: "idem_egress_1",
      workspaceId,
      sessionId,
      toolUseId: "tu_egress_1",
      toolName: "bash",
      args: { command: "curl https://api.github.com" },
      concurrency: "exclusive",
      createdAt: nowIso,
    });
    const polled = await store.poll({ workerId: "worker-egress", now: nowIso, leaseTtlMs: 60_000, workspaceId, sessionId });
    expect(polled.type).toBe("claimed");
    if (polled.type !== "claimed") return;
    const ref = toolRequestSandboxTokenRef(polled.leases[0]!.fence);
    expect(await isToolRequestSandboxFenceActive(f.sql, ref, f.clock.now)).toBe(true);

    // Durable tool-worker tokens are strictly egress-only (scope "all" is rejected).
    await expect(issueSandboxToken(gatewayTokens, ref, { scope: "all", now: () => f.clock.now }))
      .rejects.toThrow(/scope/u);

    const token = await f.capabilities.issueEgress(ref, "default");
    const toolRow = await f.sql.prepare("SELECT sealed_egress_ca FROM managed_tool_requests WHERE id = ?").bind("treq_egress_1").first<{ sealed_egress_ca: string | null }>();
    expect(toolRow?.sealed_egress_ca).not.toBeNull();
    expect(toolRow?.sealed_egress_ca).not.toContain("PRIVATE KEY");
    const basicAuth = `Basic ${Buffer.from(`${sessionId}:${token}`).toString("base64")}`;
    // Accepted on the egress channel, rejected on MCP/model ("all") channels.
    const egressDecision = await authenticateSandboxEgress(gatewayTokens, basicAuth, { now: () => f.clock.now });
    expect(egressDecision.type).toBe("accepted");
    if (egressDecision.type === "accepted") expect(egressDecision.attempt.sealedEgressCa).toBe(toolRow!.sealed_egress_ca);
    expect(await f.status(token)).toBe(401);

    // Completing the tool request clears both sandbox_token_hashes and sealed_egress_ca and immediately revokes egress.
    await store.complete({
      fence: polled.leases[0]!.fence,
      result: { status: "succeeded", isError: false, content: "ok", completedAt: new Date(f.clock.now + 1_000).toISOString() },
    });
    const completedToolRow = await f.sql.prepare("SELECT sandbox_token_hashes, sealed_egress_ca FROM managed_tool_requests WHERE id = ?").bind("treq_egress_1").first<{ sandbox_token_hashes: string | null; sealed_egress_ca: string | null }>();
    expect(completedToolRow).toEqual({ sandbox_token_hashes: null, sealed_egress_ca: null });
    expect(await isToolRequestSandboxFenceActive(f.sql, ref, f.clock.now + 1_000)).toBe(false);
    const afterComplete = await authenticateSandboxEgress(gatewayTokens, basicAuth, { now: () => f.clock.now + 1_000 });
    expect(afterComplete.type).toBe("rejected");
  });
});
