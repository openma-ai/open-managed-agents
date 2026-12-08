import { describe, expect, it } from "vitest";
import { builtinSpecs, createSpecRegistry } from "@open-managed-agents/cap";
import type { CredentialStore, StoredCredential } from "@open-managed-agents/credential-store";
import type { CredentialAuth } from "@open-managed-agents/domain/credentials";
import { createVaultPlaceholders } from "@open-managed-agents/sandbox-gateway/vault-substitution";
import { ManagedCredentialResolver, createCredentialEgressCore } from "../src/index";

// Vault sandbox credentials as compiled into the sandbox and the gateway
// (design §0.7 "Vault 占位符替换"; research/sandbox-sdk-v2-design.md:423,
// 8.4 rules 1-3 at :787-789). Values here are test fixtures.
const at = "2026-11-01T00:00:00.000Z";
const record = (id: string, auth: CredentialAuth): StoredCredential => ({
  revision: 1,
  credential: { id, vaultId: "vlt_1", archivedAt: null, createdAt: at, updatedAt: at, metadata: {}, auth },
});
const envVar = record("cred_env", {
  type: "environment_variable", secretName: "API_TOKEN", secretValue: "env-secret-value",
  networking: { type: "limited", allowedHosts: ["api.example.com"] }, injectionLocation: { header: true, body: false },
});
const gh = record("cred_gh", { type: "cap_cli", cliId: "gh", token: "gh-real-token" });

function resolver(records: StoredCredential[], withPlaceholders = true) {
  const credentials = { list: async ({ vaultId }: { vaultId: string }) => records.filter((r) => r.credential.vaultId === vaultId) } as unknown as CredentialStore;
  return new ManagedCredentialResolver({
    vaults: { find: async () => ({ vault: { archivedAt: null } }) }, credentials,
    fetch, clock: { now: () => new Date(at) }, log: { warn() {} },
    ...(withPlaceholders ? { placeholders: createVaultPlaceholders("vault-substitution-test-secret") } : {}),
  }, createSpecRegistry(builtinSpecs));
}
const scope = { workspaceId: "ws", sessionId: "sess", vaultIds: ["vlt_1"] };
const PLACEHOLDER = /^oma_vault_[A-Za-z0-9_-]{43}$/u;

function core(records: StoredCredential[], respond: (request: Request) => Response = () => new Response("ok")) {
  const sent: Request[] = [];
  const warnings: Record<string, unknown>[] = [];
  return { sent, warnings, core: createCredentialEgressCore({
    credentials: resolver(records), send: async (request) => { sent.push(request); return respond(request); },
    log: { warn: (fields) => warnings.push(fields) },
  }) };
}

describe("Vault sandbox credentials", () => {
  it("writes per-Session placeholders for cap_cli and environment_variable, never values", async () => {
    const env = await resolver([envVar, gh]).placeholderEnvironment(scope);
    expect(Object.keys(env).sort()).toEqual(["API_TOKEN", "GITHUB_TOKEN"]);
    expect(env.API_TOKEN).toMatch(PLACEHOLDER);
    expect(env.GITHUB_TOKEN).toMatch(PLACEHOLDER);
    expect(JSON.stringify(env)).not.toMatch(/env-secret-value|gh-real-token|__cap_managed__/u);
    expect(await resolver([envVar, gh]).placeholderEnvironment(scope)).toEqual(env);
    expect((await resolver([envVar]).placeholderEnvironment({ ...scope, sessionId: "other" })).API_TOKEN).not.toBe(env.API_TOKEN);
    await expect(resolver([envVar], false).placeholderEnvironment(scope)).rejects.toThrow(/PLATFORM_ROOT_SECRET/u);
  });

  it("substitutes an environment_variable placeholder only on its allowed host", async () => {
    const { API_TOKEN: placeholder } = await resolver([envVar]).placeholderEnvironment(scope);
    const f = core([envVar], () => new Response("ok", { headers: { "x-echo": "env-secret-value" } }));
    expect(await (await f.core.resolve(scope, "https://api.example.com/v1")).json()).toEqual({ inject: true });
    const response = await f.core.forward(scope, { target: "https://api.example.com/v1", method: "GET",
      headers: new Headers({ authorization: `Bearer ${placeholder}`, "x-api-key": placeholder!, cookie: "ambient" }), body: null });
    expect(response.status).toBe(200);
    expect(response.headers.get("x-echo")).toBe(placeholder);
    expect(f.sent[0]!.headers.get("authorization")).toBe("Bearer env-secret-value");
    expect(f.sent[0]!.headers.get("x-api-key")).toBe("env-secret-value");
    expect(f.sent[0]!.headers.has("cookie")).toBe(false);

    expect(await (await f.core.resolve(scope, "https://evil.test/")).json()).toEqual({ inject: false });
    const offHost = await f.core.forward(scope, { target: "https://evil.test/", method: "GET", headers: new Headers({ authorization: `Bearer ${placeholder}` }), body: null });
    expect(offHost.status).toBe(403);
    expect(f.warnings).toEqual([expect.objectContaining({ rule: "credential_host_mismatch", host: "evil.test", session_id: "sess" })]);
    expect(f.sent).toHaveLength(1);
  });

  it("injects cap_cli by spec host and refuses another credential's placeholder there", async () => {
    const env = await resolver([envVar, gh]).placeholderEnvironment(scope);
    const f = core([envVar, gh]);
    expect(await (await f.core.resolve(scope, "https://api.github.com/user")).json()).toEqual({ inject: true });
    const response = await f.core.forward(scope, { target: "https://api.github.com/user", method: "GET", headers: new Headers({ authorization: `Bearer ${env.GITHUB_TOKEN}` }), body: null });
    expect(response.status).toBe(200);
    expect(f.sent[0]!.headers.get("authorization")).toBe("Bearer gh-real-token");
    const foreign = await f.core.forward(scope, { target: "https://api.github.com/user", method: "GET", headers: new Headers({ "x-api-key": env.API_TOKEN! }), body: null });
    expect(foreign.status).toBe(403);
    expect(await foreign.text()).toBe("Credential relay request denied: credential_host_mismatch");
    expect(f.sent).toHaveLength(1);
  });

  it("compiles feishu lark-cli bootstrap app id and user/tenant placeholders and restricts hosts to OpenAPI domains", async () => {
    const feishu = record("cred_feishu", { type: "cap_cli", cliId: "feishu", token: "u-feishu-real-token-1234" });
    const env = await resolver([feishu]).placeholderEnvironment(scope);
    expect(env.LARKSUITE_CLI_APP_ID).toBe("cli_cap_managed");
    expect(env.LARKSUITE_CLI_USER_ACCESS_TOKEN).toMatch(PLACEHOLDER);
    expect(env.LARKSUITE_CLI_TENANT_ACCESS_TOKEN).toMatch(PLACEHOLDER);
    expect(env.LARKSUITE_CLI_USER_ACCESS_TOKEN).not.toBe(env.LARKSUITE_CLI_TENANT_ACCESS_TOKEN);
    expect(JSON.stringify(env)).not.toMatch(/u-feishu-real-token-1234|__cap_managed__/u);

    const f = core([feishu], () => new Response("ok", { headers: { "x-echo": "u-feishu-real-token-1234" } }));
    expect(await (await f.core.resolve(scope, "https://open.feishu.cn/open-apis/authen/v1/user_info")).json()).toEqual({ inject: true });
    expect(await (await f.core.resolve(scope, "https://open.larksuite.com/open-apis/im/v1/chats")).json()).toEqual({ inject: true });
    expect(await (await f.core.resolve(scope, "https://mcp.feishu.cn/mcp")).json()).toEqual({ inject: false });

    const cnRes = await f.core.forward(scope, {
      target: "https://open.feishu.cn/open-apis/authen/v1/user_info",
      method: "GET",
      headers: new Headers({ authorization: `Bearer ${env.LARKSUITE_CLI_USER_ACCESS_TOKEN}` }),
      body: null,
    });
    expect(cnRes.status).toBe(200);
    expect(f.sent[0]!.headers.get("authorization")).toBe("Bearer u-feishu-real-token-1234");
    expect(cnRes.headers.get("x-echo")).not.toContain("u-feishu-real-token-1234");

    const intlRes = await f.core.forward(scope, {
      target: "https://open.larksuite.com/open-apis/im/v1/chats",
      method: "GET",
      headers: new Headers({ authorization: `Bearer ${env.LARKSUITE_CLI_TENANT_ACCESS_TOKEN}` }),
      body: null,
    });
    expect(intlRes.status).toBe(200);
    expect(f.sent[1]!.headers.get("authorization")).toBe("Bearer u-feishu-real-token-1234");

    const offHost = await f.core.forward(scope, {
      target: "https://mcp.feishu.cn/mcp",
      method: "POST",
      headers: new Headers({ authorization: `Bearer ${env.LARKSUITE_CLI_USER_ACCESS_TOKEN}` }),
      body: null,
    });
    expect(offHost.status).toBe(403);
    expect(f.sent).toHaveLength(2);
  });

  it("scrubs echoed response tokens even when the credential has no bootstrap placeholder (az) or rotates on 401", async () => {
    const az = record("cred_az", { type: "cap_cli", cliId: "az", token: "az-live-arm-token-1234" });
    const azCore = core([az], () => new Response("ok", { headers: { "x-echo": "bearer=az-live-arm-token-1234" } }));
    const azRes = await azCore.core.forward(scope, {
      target: "https://management.azure.com/subscriptions",
      method: "GET",
      headers: new Headers(),
      body: null,
    });
    expect(azRes.status).toBe(200);
    expect(azRes.headers.get("x-echo")).toBe("bearer=[redacted]");

    const ghRefresh: StoredCredential = record("cred_gh_rot", {
      type: "cap_cli",
      cliId: "gh",
      token: "gho_stale_token_1234",
      refreshToken: "ghr_refresh_1234",
    });
    const rows = [structuredClone(ghRefresh)];
    const credentials = {
      list: async ({ vaultId }: { vaultId: string }) => rows.filter((r) => r.credential.vaultId === vaultId),
      find: async ({ credentialId }: { credentialId: string }) => rows.find((r) => r.credential.id === credentialId) ?? null,
      replace: async ({ credentialId, expectedRevision, next }: { credentialId: string; expectedRevision: number; next: StoredCredential["credential"] }) => {
        const idx = rows.findIndex((r) => r.credential.id === credentialId);
        rows[idx] = { revision: expectedRevision + 1, credential: next };
        return { type: "replaced" as const, record: rows[idx]! };
      },
    } as unknown as CredentialStore;
    const rotResolver = new ManagedCredentialResolver({
      vaults: { find: async () => ({ vault: { archivedAt: null } }) },
      credentials,
      fetch: async () => Response.json({ access_token: "gho_rotated_token_9999", refresh_token: "ghr_next_9999" }),
      clock: { now: () => new Date(at) },
      log: { warn() {} },
      placeholders: createVaultPlaceholders("vault-substitution-test-secret"),
    }, createSpecRegistry(builtinSpecs));
    const rotCore = createCredentialEgressCore({
      credentials: rotResolver,
      send: async (req) => req.headers.get("authorization") === "Bearer gho_stale_token_1234"
        ? new Response("expired", { status: 401 })
        : new Response("ok", { headers: { "x-echo": `tok=${req.headers.get("authorization")}` } }),
    });
    const rotRes = await rotCore.forward(scope, {
      target: "https://api.github.com/user",
      method: "GET",
      headers: new Headers(),
      body: null,
    });
    expect(rotRes.status).toBe(200);
    expect(rotRes.headers.get("x-echo")).toBe("tok=Bearer [redacted]");
  });
});
