import { describe, expect, it, vi } from "vitest";
import { SandboxCredentialAdmission, admitAllSessionCreates, type SessionCreateAdmissionInput } from "../src/sessions/admission";

const input = (overrides: Partial<SessionCreateAdmissionInput> = {}): SessionCreateAdmissionInput => ({
  workspaceId: "ws", agentId: "agent", environmentId: "env", isLocalRuntime: false, vaultIds: ["vlt"], ...overrides,
});

describe("SandboxCredentialAdmission (design §8.0: 400, never plaintext)", () => {
  it("rejects Vault sandbox credentials with 400 when the deployment cannot substitute them", async () => {
    const credentialIds = vi.fn(async () => ["cred_env"]);
    const admission = new SandboxCredentialAdmission(admitAllSessionCreates, { substitutes: () => false, credentialIds });
    const decision = await admission.admit(input());
    expect(decision).toMatchObject({ type: "invalid_request" });
    expect(decision.type === "invalid_request" && decision.message).toContain("cred_env");
    expect(credentialIds).toHaveBeenCalledWith({ workspaceId: "ws", vaultIds: ["vlt"] });
  });

  it("admits when the deployment substitutes, the Vaults hold none, there are no Vaults, or the runtime is local", async () => {
    const credentialIds = vi.fn(async () => ["cred_env"]);
    expect(await new SandboxCredentialAdmission(admitAllSessionCreates, { substitutes: () => true, credentialIds }).admit(input())).toEqual({ type: "admitted" });
    expect(credentialIds).not.toHaveBeenCalled();
    const cannot = (ids: string[]) => new SandboxCredentialAdmission(admitAllSessionCreates, { substitutes: () => false, credentialIds: async () => ids });
    expect(await cannot([]).admit(input())).toEqual({ type: "admitted" });
    expect(await cannot(["x"]).admit(input({ vaultIds: [] }))).toEqual({ type: "admitted" });
    expect(await cannot(["x"]).admit(input({ vaultIds: undefined }))).toEqual({ type: "admitted" });
    expect(await cannot(["x"]).admit(input({ isLocalRuntime: true }))).toEqual({ type: "admitted" });
  });

  it("still runs the wrapped policy", async () => {
    const next = { admit: vi.fn(async () => ({ type: "rate_limited" as const, message: "slow down" })) };
    expect(await new SandboxCredentialAdmission(next, { substitutes: () => true, credentialIds: async () => [] }).admit(input())).toMatchObject({ type: "rate_limited" });
  });

  it("rejects Environment plain env keys colliding with Vault envNames even when egress substitution is available", async () => {
    const envNames = vi.fn(async () => ["GITHUB_TOKEN", "API_KEY"]);
    const admission = new SandboxCredentialAdmission(admitAllSessionCreates, {
      substitutes: () => true,
      credentialIds: async () => ["cred_env"],
      envNames,
    });

    const createDecision = await admission.admit(
      input({ environmentPlainEnv: { NODE_ENV: "prod", API_KEY: "plain-leak" } }),
    );
    expect(createDecision).toMatchObject({
      type: "invalid_request",
      message: expect.stringContaining("API_KEY"),
    });
    expect(envNames).toHaveBeenCalledWith({ workspaceId: "ws", vaultIds: ["vlt"] });

    // Non-colliding keys pass.
    await expect(
      admission.admit(input({ environmentPlainEnv: { NODE_ENV: "prod" } })),
    ).resolves.toEqual({ type: "admitted" });

    // Vault update checks both conflict and egress fail-closed.
    await expect(
      admission.admitVaultUpdate({
        workspaceId: "ws",
        environmentId: "env",
        isLocalRuntime: false,
        vaultIds: ["vlt"],
        environmentPlainEnv: { GITHUB_TOKEN: "plain-conflict" },
      }),
    ).resolves.toMatchObject({
      type: "invalid_request",
      message: expect.stringContaining("GITHUB_TOKEN"),
    });

    const noEgress = new SandboxCredentialAdmission(admitAllSessionCreates, {
      substitutes: () => false,
      credentialIds: async () => ["cred_env"],
      envNames: async () => ["API_KEY"],
    });
    await expect(
      noEgress.admitVaultUpdate({
        workspaceId: "ws",
        environmentId: "env",
        isLocalRuntime: false,
        vaultIds: ["vlt"],
        environmentPlainEnv: { NODE_ENV: "prod" },
      }),
    ).resolves.toMatchObject({
      type: "invalid_request",
      message: expect.stringContaining("cred_env"),
    });
  });
});
