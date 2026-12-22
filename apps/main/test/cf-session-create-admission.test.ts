import { describe, expect, it, vi } from "vitest";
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
});
