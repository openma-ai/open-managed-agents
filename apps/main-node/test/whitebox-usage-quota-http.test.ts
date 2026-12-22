import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  MemoryWorkspaceUsageSource,
  type SessionCreateAdmissionPort,
} from "@open-managed-agents/managed-agents-application";

import { loadNodeConfig, type NodeConfig } from "../src/config";
import { createNodeControlPlane, type NodeControlPlane } from "../src/control-plane";
import { nodeDefaults, type NodeComponentOverrides } from "../src/components";

const created: NodeControlPlane[] = [];
const dirs: string[] = [];

afterEach(async () => {
  await Promise.all(created.splice(0).map((cp) => cp.stop("test")));
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const v1Headers = {
  "anthropic-beta": "managed-agents-2026-04-01",
  "content-type": "application/json",
};

function testConfig(overrides: Record<string, string | undefined> = {}): NodeConfig {
  const dir = mkdtempSync(join(tmpdir(), "oma-whitebox-quota-"));
  dirs.push(dir);
  return loadNodeConfig({
    NODE_ENV: "test",
    AUTH_DISABLED: "1",
    OPENMA_TEST_SANDBOX_PROVIDER: "local-subprocess",
    MEMORY_QUEUE: "disabled",
    DATABASE_PATH: join(dir, "oma.db"),
    AUTH_DATABASE_PATH: join(dir, "auth.db"),
    SANDBOX_WORKDIR: join(dir, "sandboxes"),
    MEMORY_BLOB_DIR: join(dir, "memories"),
    FILES_BLOB_DIR: join(dir, "files"),
    SESSION_OUTPUTS_DIR: join(dir, "outputs"),
    PLATFORM_ROOT_SECRET: "test-platform-root-secret-0123456789",
    ...overrides,
  });
}

async function boot(
  envOverrides: Record<string, string | undefined> = {},
  componentOverrides: NodeComponentOverrides = {},
): Promise<NodeControlPlane> {
  const config = testConfig(envOverrides);
  const cp = await createNodeControlPlane(await nodeDefaults(config, componentOverrides));
  created.push(cp);
  return cp;
}

async function createAgentAndEnvironment(
  cp: NodeControlPlane,
  options: { plainEnv?: Record<string, string> } = {},
): Promise<{ agentId: string; environmentId: string }> {
  const agentRes = await cp.fetch(
    new Request("http://localhost/v1/agents", {
      method: "POST",
      headers: v1Headers,
      body: JSON.stringify({
        name: "Quota Test Agent",
        model: "claude-sonnet-4-6",
        system: "Be concise.",
      }),
    }),
  );
  expect(agentRes.status).toBe(201);
  const agent = (await agentRes.json()) as { id: string };

  const envRes = await cp.fetch(
    new Request("http://localhost/v1/environments", {
      method: "POST",
      headers: v1Headers,
      body: JSON.stringify({
        name: "Quota Test Env",
        config: { type: "cloud", networking: { type: "unrestricted" } },
        ...(options.plainEnv !== undefined && { _oma: { env: options.plainEnv } }),
      }),
    }),
  );
  expect(envRes.status).toBe(201);
  const environment = (await envRes.json()) as { id: string };

  return { agentId: agent.id, environmentId: environment.id };
}

describe("Node HTTP white-box usage pricing, workspace quota, and custom admission hooks", () => {
  it("defaults to admit-all when no workspace quota is configured", async () => {
    const cp = await boot();
    const { agentId, environmentId } = await createAgentAndEnvironment(cp);

    const res = await cp.fetch(
      new Request("http://localhost/v1/sessions", {
        method: "POST",
        headers: v1Headers,
        body: JSON.stringify({ agent: agentId, environment_id: environmentId }),
      }),
    );
    expect(res.status).toBe(201);
  });

  it("enforces OMA_WORKSPACE_QUOTA + OMA_VIRTUAL_UNIT_PRICES over real SQLite usage with custom HTTP status/body", async () => {
    const cp = await boot({
      OMA_VIRTUAL_UNIT_PRICES: JSON.stringify({
        version: 1,
        currency: "USD",
        units: {
          sandbox_active_seconds: { usd_per_units: "0.06", unit_quantity: 60 }, // $0.001/sec
        },
      }),
      OMA_WORKSPACE_QUOTA: JSON.stringify({
        window: "total",
        default_limits: {
          max_total_spend_usd: "1.00",
        },
        deny_response: {
          status: 402,
          error_type: "workspace_quota_exceeded",
          code: "selfhost_budget_cap",
          message: "Workspace white-box budget exceeded",
          extra: { docs_url: "https://selfhost.example/usage-quotas" },
        },
      }),
    });

    const { agentId, environmentId } = await createAgentAndEnvironment(cp);

    // 1. Within quota ($0 spent) -> 201 Created
    const firstRes = await cp.fetch(
      new Request("http://localhost/v1/sessions", {
        method: "POST",
        headers: v1Headers,
        body: JSON.stringify({ agent: agentId, environment_id: environmentId }),
      }),
    );
    expect(firstRes.status).toBe(201);
    const firstSession = (await firstRes.json()) as { id: string };

    // 2. Record $0.60 model list cost on the persisted session + 500s sandbox ($0.50) in usage_events => $1.10 total
    const sql = cp.components.database.sql;
    const row = await sql
      .prepare("SELECT document FROM managed_sessions WHERE workspace_id = ? AND id = ?")
      .bind("default", firstSession.id)
      .first<{ document: string }>();
    const doc = JSON.parse(row!.document) as Record<string, unknown>;
    doc.usage = { list_cost_pico: "600000000000", inputTokens: 200_000 };
    await sql
      .prepare("UPDATE managed_sessions SET document = ? WHERE workspace_id = ? AND id = ?")
      .bind(JSON.stringify(doc), "default", firstSession.id)
      .run();

    await sql
      .prepare(
        `INSERT INTO usage_events (tenant_id, session_id, agent_id, kind, value, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .bind("default", firstSession.id, agentId, "sandbox_active_seconds", 500, Date.now())
      .run();

    // 3. Over quota -> 402 with configured JSON body, and no second session persisted
    const deniedRes = await cp.fetch(
      new Request("http://localhost/v1/sessions", {
        method: "POST",
        headers: v1Headers,
        body: JSON.stringify({ agent: agentId, environment_id: environmentId }),
      }),
    );
    expect(deniedRes.status).toBe(402);
    await expect(deniedRes.json()).resolves.toMatchObject({
      type: "error",
      error: {
        type: "workspace_quota_exceeded",
        code: "selfhost_budget_cap",
        message: "Workspace white-box budget exceeded",
      },
      quota: {
        model_list_cost_pico: "600000000000",
        virtual_units_cost_pico: "500000000000",
        total_cost_pico: "1100000000000",
        total_cost_usd: "1.1",
      },
      docs_url: "https://selfhost.example/usage-quotas",
    });

    const listRes = await cp.fetch(
      new Request("http://localhost/v1/sessions", { headers: v1Headers }),
    );
    const listBody = (await listRes.json()) as { data: Array<{ id: string }> };
    expect(listBody.data.map((s) => s.id)).toEqual([firstSession.id]);
  });

  it("supports custom workspaceUsageSource overrides via nodeDefaults for arbitrary virtual units", async () => {
    const usageSource = new MemoryWorkspaceUsageSource();
    const cp = await boot(
      {
        OMA_WORKSPACE_QUOTA: JSON.stringify({
          window: "total",
          default_limits: { max_virtual_units: { tool_invocations: 100 } },
          deny_response: {
            status: 429,
            code: "tool_quota_exceeded",
            message: "Tool invocation cap reached",
          },
        }),
      },
      { workspaceUsageSource: usageSource },
    );

    const { agentId, environmentId } = await createAgentAndEnvironment(cp);

    const okRes = await cp.fetch(
      new Request("http://localhost/v1/sessions", {
        method: "POST",
        headers: v1Headers,
        body: JSON.stringify({ agent: agentId, environment_id: environmentId }),
      }),
    );
    expect(okRes.status).toBe(201);

    usageSource.record({
      workspaceId: "default",
      recordedAtMs: Date.now(),
      virtualUnits: { tool_invocations: 100 },
    });

    const deniedRes = await cp.fetch(
      new Request("http://localhost/v1/sessions", {
        method: "POST",
        headers: v1Headers,
        body: JSON.stringify({ agent: agentId, environment_id: environmentId }),
      }),
    );
    expect(deniedRes.status).toBe(429);
    await expect(deniedRes.json()).resolves.toMatchObject({
      type: "error",
      error: {
        type: "workspace_quota_exceeded",
        code: "tool_quota_exceeded",
        message: "Tool invocation cap reached",
      },
    });
  });

  it("composes custom sessionCreateAdmission hooks via nodeDefaults while preserving SandboxCredentialAdmission and admitVaultUpdate", async () => {
    let allowCreate = true;
    const customVaultUpdate = vi.fn(async () => ({ type: "admitted" as const }));
    const customAdmission: SessionCreateAdmissionPort = {
      admit: async ({ workspaceId }) =>
        allowCreate
          ? { type: "admitted" }
          : {
              type: "admission_denied",
              status: 403,
              code: "hosted_policy_denied",
              message: `External policy blocked ${workspaceId}`,
              body: {
                type: "error",
                error: {
                  type: "permission_error",
                  code: "hosted_policy_denied",
                  message: `External policy blocked ${workspaceId}`,
                },
                policy_source: "external-hook",
              },
            },
      admitVaultUpdate: customVaultUpdate,
    };

    const cp = await boot(
      { PUBLIC_BASE_URL: "https://oma.example.test" },
      { sessionCreateAdmission: customAdmission },
    );
    const { agentId, environmentId } = await createAgentAndEnvironment(cp, {
      plainEnv: { SHARED_KEY: "plain-value" },
    });

    // Create a Vault with a colliding environment_variable credential name
    const vaultRes = await cp.fetch(
      new Request("http://localhost/v1/vaults", {
        method: "POST",
        headers: v1Headers,
        body: JSON.stringify({ display_name: "Test Vault" }),
      }),
    );
    expect(vaultRes.status).toBe(201);
    const vault = (await vaultRes.json()) as { id: string };

    const credRes = await cp.fetch(
      new Request(`http://localhost/v1/vaults/${vault.id}/credentials`, {
        method: "POST",
        headers: v1Headers,
        body: JSON.stringify({
          display_name: "Shared Key",
          auth: {
            type: "environment_variable",
            networking: { type: "limited", allowed_hosts: ["api.example.com"] },
            secret_name: "SHARED_KEY",
            secret_value: "secret-value",
          },
        }),
      }),
    );
    expect(credRes.status).toBe(201);

    // 1. Custom hook admits session creation without colliding vault
    const createdRes = await cp.fetch(
      new Request("http://localhost/v1/sessions", {
        method: "POST",
        headers: v1Headers,
        body: JSON.stringify({ agent: agentId, environment_id: environmentId }),
      }),
    );
    expect(createdRes.status).toBe(201);
    const createdSession = (await createdRes.json()) as { id: string };

    // 2. Updating vault_ids with colliding env name is STILL rejected by SandboxCredentialAdmission (400)
    const conflictRes = await cp.fetch(
      new Request(`http://localhost/v1/sessions/${createdSession.id}`, {
        method: "POST",
        headers: v1Headers,
        body: JSON.stringify({ vault_ids: [vault.id] }),
      }),
    );
    expect(conflictRes.status).toBe(400);
    await expect(conflictRes.json()).resolves.toMatchObject({
      type: "error",
      error: {
        type: "invalid_request_error",
        message: expect.stringContaining("SHARED_KEY"),
      },
    });
    expect(customVaultUpdate).not.toHaveBeenCalled();

    // 3. Updating vault_ids to a non-colliding vault forwards admitVaultUpdate to the custom hook
    const cleanVaultRes = await cp.fetch(
      new Request("http://localhost/v1/vaults", {
        method: "POST",
        headers: v1Headers,
        body: JSON.stringify({ display_name: "Clean Vault" }),
      }),
    );
    const cleanVault = (await cleanVaultRes.json()) as { id: string };
    const updateOkRes = await cp.fetch(
      new Request(`http://localhost/v1/sessions/${createdSession.id}`, {
        method: "POST",
        headers: v1Headers,
        body: JSON.stringify({ vault_ids: [cleanVault.id] }),
      }),
    );
    expect(updateOkRes.status).toBe(200);
    expect(customVaultUpdate).toHaveBeenCalledTimes(1);

    // 4. Custom hook denies new creates with its own HTTP status & JSON body
    allowCreate = false;
    const blockedRes = await cp.fetch(
      new Request("http://localhost/v1/sessions", {
        method: "POST",
        headers: v1Headers,
        body: JSON.stringify({ agent: agentId, environment_id: environmentId }),
      }),
    );
    expect(blockedRes.status).toBe(403);
    await expect(blockedRes.json()).resolves.toEqual({
      type: "error",
      error: {
        type: "permission_error",
        code: "hosted_policy_denied",
        message: "External policy blocked default",
      },
      policy_source: "external-hook",
    });
  });
});
