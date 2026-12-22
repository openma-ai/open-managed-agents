import { describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import { buildSessionRoutes } from "@open-managed-agents/managed-agents-api";
import {
  MemoryWorkspaceUsageSource,
  SessionsApplicationService,
  type Agent,
  type Environment,
} from "@open-managed-agents/managed-agents-application";
import { MemorySessionStore } from "@open-managed-agents/session-store-memory";
import { errorEnvelopeMiddleware } from "../src/lib/error-envelope";
import {
  cfSandboxCredentialSubstitutes,
  cfSessionCreateAdmission,
} from "../src/lib/cf-session-create-admission";

const input = {
  workspaceId: "tenant_01",
  agentId: "agent_01",
  environmentId: "env_01",
  isLocalRuntime: false,
};

function kv() {
  const data = new Map<string, string>();
  return {
    data,
    get: async (key: string) => data.get(key) ?? null,
    put: async (key: string, value: string) => { data.set(key, value); },
  } as never as { data: Map<string, string> } & Parameters<typeof cfSessionCreateAdmission>[1];
}

describe("cfSessionCreateAdmission", () => {
  it("maps USAGE_METER refusal to payment_required", async () => {
    const env = {
      USAGE_METER: {
        canStartSandbox: vi.fn(async () => ({ ok: false, reason: "Insufficient balance", balance_cents: 0 })),
      },
    };
    await expect(cfSessionCreateAdmission(env as never, kv()).admit(input)).resolves.toEqual({
      type: "payment_required",
      message: "Insufficient balance",
      balanceCents: 0,
    });
    expect(env.USAGE_METER.canStartSandbox).toHaveBeenCalledWith({ tenantId: "tenant_01", agentId: "agent_01" });
  });

  it("maps the RL_SESSIONS_TENANT binding to rate_limited", async () => {
    const env = { RL_SESSIONS_TENANT: { limit: async () => ({ success: false }) } };
    await expect(cfSessionCreateAdmission(env as never, kv()).admit(input)).resolves.toMatchObject({
      type: "rate_limited",
    });
  });

  it("uses the KV daily cap key and skips the meter for local runtimes", async () => {
    const store = kv();
    const canStartSandbox = vi.fn();
    const env = { SESSION_DAILY_CAP_PER_TENANT: "3", USAGE_METER: { canStartSandbox } };
    await expect(
      cfSessionCreateAdmission(env as never, store).admit({ ...input, isLocalRuntime: true }),
    ).resolves.toEqual({ type: "admitted" });
    expect(canStartSandbox).not.toHaveBeenCalled();
    expect([...store.data.entries()]).toEqual([
      [`quota:sessions:tenant_01:${new Date().toISOString().slice(0, 10)}`, "1"],
    ]);
  });

  it("fails open when USAGE_METER throws", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const env = { USAGE_METER: { canStartSandbox: async () => { throw new Error("rpc down"); } } };
    await expect(cfSessionCreateAdmission(env as never, kv()).admit(input)).resolves.toEqual({ type: "admitted" });
    error.mockRestore();
  });

  it("evaluates Cloudflare / E2B Vault egress substitution capability fail-closed", () => {
    expect(cfSandboxCredentialSubstitutes({ PLATFORM_ROOT_SECRET: undefined })).toBe(false);
    expect(cfSandboxCredentialSubstitutes({ PLATFORM_ROOT_SECRET: "secret", SANDBOX_ADAPTER: "cloudflare" })).toBe(true);
    expect(cfSandboxCredentialSubstitutes({ PLATFORM_ROOT_SECRET: "secret" })).toBe(true);
    expect(cfSandboxCredentialSubstitutes({
      PLATFORM_ROOT_SECRET: "secret",
      SANDBOX_ADAPTER: "e2b",
      PUBLIC_BASE_URL: "https://oma.example.com",
    })).toBe(true);
    expect(cfSandboxCredentialSubstitutes({
      PLATFORM_ROOT_SECRET: "secret",
      SANDBOX_ADAPTER: "e2b",
      PUBLIC_BASE_URL: "http://localhost:8787",
    })).toBe(false);
    expect(cfSandboxCredentialSubstitutes({
      PLATFORM_ROOT_SECRET: "secret",
      SANDBOX_ADAPTER: "e2b",
      PUBLIC_BASE_URL: "https://oma.invalid",
    })).toBe(false);
  });

  it("enforces Vault egress fail-closed and plain-env name conflicts on create and vault_ids update", async () => {
    const env = { PLATFORM_ROOT_SECRET: "secret", SANDBOX_ADAPTER: "cloudflare" };
    const admission = cfSessionCreateAdmission(env as never, kv(), {
      credentialIds: async () => ["cred_1"],
      envNames: async () => ["GITHUB_TOKEN", "API_KEY"],
    });

    await expect(
      admission.admit({
        ...input,
        vaultIds: ["vlt_1"],
        environmentPlainEnv: { NODE_ENV: "prod", API_KEY: "plain-leak" },
      }),
    ).resolves.toMatchObject({
      type: "invalid_request",
      message: expect.stringContaining("API_KEY"),
    });

    await expect(
      admission.admit({
        ...input,
        vaultIds: ["vlt_1"],
        environmentPlainEnv: { NODE_ENV: "prod" },
      }),
    ).resolves.toEqual({ type: "admitted" });

    await expect(
      admission.admitVaultUpdate!({
        workspaceId: "tenant_01",
        environmentId: "env_01",
        isLocalRuntime: false,
        vaultIds: ["vlt_1"],
        environmentPlainEnv: { GITHUB_TOKEN: "plain-conflict" },
      }),
    ).resolves.toMatchObject({
      type: "invalid_request",
      message: expect.stringContaining("GITHUB_TOKEN"),
    });

    const unconfiguredE2b = cfSessionCreateAdmission(
      { PLATFORM_ROOT_SECRET: "secret", SANDBOX_ADAPTER: "e2b", PUBLIC_BASE_URL: "http://localhost:8787" } as never,
      kv(),
      {
        credentialIds: async () => ["cred_1"],
        envNames: async () => ["API_KEY"],
      },
    );
    await expect(
      unconfiguredE2b.admit({ ...input, vaultIds: ["vlt_1"] }),
    ).resolves.toMatchObject({
      type: "invalid_request",
      message: expect.stringContaining("cred_1"),
    });
  });

  it("enforces OMA_WORKSPACE_QUOTA + OMA_VIRTUAL_UNIT_PRICES without any wallet or USAGE_METER and preserves admitVaultUpdate", async () => {
    const store = kv();
    const usageSource = new MemoryWorkspaceUsageSource([
      {
        workspaceId: "tenant_01",
        recordedAtMs: Date.parse("2026-11-15T06:00:00.000Z"),
        modelListCostPico: 500_000_000_000n, // $0.50
        virtualUnits: { sandbox_active_seconds: 600 }, // 10 min * $0.06/min = $0.60 -> $1.10 total
      },
    ]);
    const customVaultUpdate = vi.fn(async () => ({ type: "admitted" as const }));
    const env = {
      PLATFORM_ROOT_SECRET: "secret",
      SANDBOX_ADAPTER: "cloudflare",
      SESSION_DAILY_CAP_PER_TENANT: "5",
      OMA_VIRTUAL_UNIT_PRICES: JSON.stringify({
        version: 1,
        currency: "USD",
        units: { sandbox_active_seconds: { usd_per_units: "0.06", unit_quantity: 60 } },
      }),
      OMA_WORKSPACE_QUOTA: JSON.stringify({
        window: "calendar_day_utc",
        default_limits: { max_total_spend_usd: "1.00" },
        deny_response: {
          status: 429,
          error_type: "workspace_quota_exceeded",
          code: "cf_daily_spend_cap",
          message: "Workspace daily spend limit reached",
          extra: { retry_after_seconds: 900 },
        },
      }),
    };

    const admission = cfSessionCreateAdmission(
      env as never,
      store,
      {
        credentialIds: async () => ["cred_1"],
        envNames: async () => ["API_KEY"],
      },
      {
        workspaceUsageSource: usageSource,
        clock: { now: () => new Date("2026-11-15T12:00:00.000Z") },
        customAdmission: {
          admit: async () => ({ type: "admitted" }),
          admitVaultUpdate: customVaultUpdate,
        },
      },
    );

    // Over-quota create refuses cleanly without burning the KV daily counter
    const denied = await admission.admit(input);
    expect(denied).toMatchObject({
      type: "admission_denied",
      status: 429,
      code: "cf_daily_spend_cap",
      message: "Workspace daily spend limit reached",
      body: {
        type: "error",
        error: {
          type: "workspace_quota_exceeded",
          code: "cf_daily_spend_cap",
          message: "Workspace daily spend limit reached",
        },
        quota: {
          model_list_cost_pico: "500000000000",
          virtual_units_cost_pico: "600000000000",
          total_cost_pico: "1100000000000",
          total_cost_usd: "1.1",
        },
        retry_after_seconds: 900,
      },
    });
    expect(store.data.size).toBe(0);

    // admitVaultUpdate still enforces SandboxCredentialAdmission and forwards to customAdmission
    await expect(
      admission.admitVaultUpdate!({
        workspaceId: "tenant_01",
        environmentId: "env_01",
        isLocalRuntime: false,
        vaultIds: ["vlt_1"],
        environmentPlainEnv: { API_KEY: "plain" },
      }),
    ).resolves.toMatchObject({ type: "invalid_request" });
    expect(customVaultUpdate).not.toHaveBeenCalled();

    await expect(
      admission.admitVaultUpdate!({
        workspaceId: "tenant_01",
        environmentId: "env_01",
        isLocalRuntime: false,
        vaultIds: ["vlt_1"],
        environmentPlainEnv: { OTHER: "safe" },
      }),
    ).resolves.toEqual({ type: "admitted" });
    expect(customVaultUpdate).toHaveBeenCalledTimes(1);
  });

  it("fails closed with 500 when OMA_WORKSPACE_QUOTA is malformed JSON", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const admission = cfSessionCreateAdmission(
        { OMA_WORKSPACE_QUOTA: "{not-json" } as never,
        kv(),
      );
      await expect(admission.admit(input)).resolves.toMatchObject({
        type: "admission_denied",
        status: 500,
        code: "invalid_workspace_quota_config",
      });
    } finally {
      errorSpy.mockRestore();
    }
  });

  it("preserves configured HTTP status, error envelope, quota breakdown, and extra fields through CF errorEnvelopeMiddleware", async () => {
    const usageSource = new MemoryWorkspaceUsageSource();
    const env = {
      OMA_WORKSPACE_QUOTA: JSON.stringify({
        window: "total",
        default_limits: { max_virtual_units: { sessions_created: 1 } },
        deny_response: {
          status: 402,
          error_type: "workspace_quota_exceeded",
          code: "session_count_cap",
          message: "Session limit reached for workspace",
          extra: { quota_docs: "https://example.test/docs/quotas" },
        },
      }),
    };
    const admission = cfSessionCreateAdmission(env as never, kv(), undefined, {
      workspaceUsageSource: usageSource,
      clock: { now: () => new Date("2026-11-15T12:00:00.000Z") },
    });

    const testAgent: Agent = {
      id: "agent_01",
      archivedAt: null,
      createdAt: "2026-11-15T00:00:00.000Z",
      description: null,
      mcpServers: [],
      metadata: {},
      model: { id: "claude-sonnet-4-6" },
      multiagent: null,
      name: "Agent",
      skills: [],
      system: null,
      tools: [],
      updatedAt: "2026-11-15T00:00:00.000Z",
      version: 1,
    };
    const testEnv: Environment = {
      id: "env_01",
      archivedAt: null,
      config: {
        type: "cloud",
        networking: { type: "unrestricted" },
        packages: { apt: [], cargo: [], gem: [], go: [], npm: [], pip: [] },
      },
      createdAt: "2026-11-15T00:00:00.000Z",
      description: null,
      metadata: {},
      name: "Cloud",
      updatedAt: "2026-11-15T00:00:00.000Z",
    };

    const sessionsService = new SessionsApplicationService({
      workspaceId: "tenant_01",
      store: new MemorySessionStore(),
      agents: {
        findCurrent: async () => structuredClone(testAgent),
        findVersion: async () => structuredClone(testAgent),
      },
      environments: { find: async () => structuredClone(testEnv) },
      resources: { resolve: async () => ({ type: "resolved", resources: [], secrets: [] }) },
      lifecycle: { sessionStarted: async () => {}, sessionStopped: async () => {} },
      admission,
      clock: { now: () => new Date("2026-11-15T12:00:00.000Z") },
      ids: { nextSessionId: () => `sess_${Math.random().toString(36).slice(2, 8)}` },
    });

    const app = new Hono();
    app.use("*", errorEnvelopeMiddleware);
    app.route("/v1/sessions", buildSessionRoutes(sessionsService));

    // Under quota -> 201
    const okResponse = await app.request("/v1/sessions", {
      method: "POST",
      headers: { "content-type": "application/json", "anthropic-beta": "managed-agents-2026-04-01" },
      body: JSON.stringify({ agent: "agent_01", environment_id: "env_01" }),
    });
    expect(okResponse.status).toBe(201);

    // Record 1 session created -> over quota -> 402 with full JSON body intact
    usageSource.record({
      workspaceId: "tenant_01",
      recordedAtMs: Date.parse("2026-11-15T11:00:00.000Z"),
      virtualUnits: { sessions_created: 1 },
    });
    const deniedResponse = await app.request("/v1/sessions", {
      method: "POST",
      headers: { "content-type": "application/json", "anthropic-beta": "managed-agents-2026-04-01" },
      body: JSON.stringify({ agent: "agent_01", environment_id: "env_01" }),
    });
    expect(deniedResponse.status).toBe(402);
    await expect(deniedResponse.json()).resolves.toMatchObject({
      type: "error",
      error: {
        type: "workspace_quota_exceeded",
        code: "session_count_cap",
        message: "Session limit reached for workspace",
      },
      quota: {
        breaches: [
          {
            metric: "virtual_unit",
            unit: "sessions_created",
            observed: "1",
            limit: "1",
          },
        ],
      },
      quota_docs: "https://example.test/docs/quotas",
    });
  });
});
