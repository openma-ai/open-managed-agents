// POST /v1/sessions on the Node control plane with a Vault holding an
// environment_variable credential (design §0.7, §8.0): the only egress path
// is the in-sandbox forwarder to the HTTPS relay, so a deployment without
// one refuses the Session with 400 instead of creating it (e2e
// session__ie7dakcwG71DL90IVY3t was created and leaked the placeholder).
import { afterEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { createNodeControlPlane, type NodeControlPlane } from "../src/control-plane";
import { loadNodeConfig } from "../src/config";
import { nodeDefaults } from "../src/components";

const KEY = "node-vault-admission-key";
const BETA = "managed-agents-2026-04-01";
const opened: Array<{ cp: NodeControlPlane; dir: string }> = [];
afterEach(async () => {
  for (const { cp, dir } of opened.splice(0)) { await cp.stop("test"); rmSync(dir, { recursive: true, force: true }); }
});

async function controlPlane(publicBaseUrl: string | undefined) {
  const root = resolve(".test-artifacts");
  mkdirSync(root, { recursive: true });
  const dir = mkdtempSync(join(root, "vault-admission-"));
  const config = loadNodeConfig({
    NODE_ENV: "test", AUTH_DISABLED: "1", MEMORY_QUEUE: "disabled", API_KEY: KEY,
    PLATFORM_ROOT_SECRET: "node-vault-admission-root-secret-0123456789",
    ...(publicBaseUrl === undefined ? {} : { PUBLIC_BASE_URL: publicBaseUrl }),
    OPENMA_TEST_SANDBOX_PROVIDER: "local-subprocess",
    DATABASE_PATH: join(dir, "oma.db"), AUTH_DATABASE_PATH: join(dir, "auth.db"),
    SANDBOX_WORKDIR: join(dir, "sandboxes"), MEMORY_BLOB_DIR: join(dir, "memories"),
    FILES_BLOB_DIR: join(dir, "files"), SESSION_OUTPUTS_DIR: join(dir, "outputs"),
  });
  const cp = await createNodeControlPlane(await nodeDefaults(config, {
    auth: { description: "test", handler: () => new Response("not found", { status: 404 }),
      resolveSession: async () => null, findUser: async () => null },
  }));
  opened.push({ cp, dir });
  const call = async (path: string, body: unknown) => {
    const response = await cp.fetch(new Request(`http://cp${path}`, {
      method: "POST", headers: { "x-api-key": KEY, "anthropic-beta": BETA, "content-type": "application/json" }, body: JSON.stringify(body),
    }));
    return { status: response.status, json: await response.json() as Record<string, unknown> };
  };
  return call;
}

async function sessionWithVaultCredential(
  call: Awaited<ReturnType<typeof controlPlane>>,
  options: { environmentEnv?: Record<string, string>; secretName?: string } = {},
) {
  const agent = await call("/v1/agents", { name: "vault-admission", model: "claude-sonnet-4-6", system: "test", tools: [] });
  const environment = await call("/v1/environments", {
    name: "vault-admission",
    config: { type: "cloud", networking: { type: "unrestricted" } },
    ...(options.environmentEnv !== undefined ? { _oma: { env: options.environmentEnv } } : {}),
  });
  const vault = await call("/v1/vaults", { display_name: "vault-admission" });
  const credential = await call(`/v1/vaults/${vault.json.id}/credentials`, { display_name: "envvar", auth: {
    type: "environment_variable", secret_name: options.secretName ?? "API_SECRET", secret_value: "not-a-real-secret",
    networking: { type: "limited", allowed_hosts: ["httpbin.org"] },
  } });
  expect([agent.status, environment.status, vault.status, credential.status]).toEqual([201, 201, 201, 201]);
  const session = await call("/v1/sessions", { agent: agent.json.id, environment_id: environment.json.id, vault_ids: [vault.json.id] });
  return { agent, environment, vault, credential, session };
}

describe("Node Session create with Vault sandbox credentials", () => {
  it.each([
    { name: "no PUBLIC_BASE_URL", url: undefined },
    { name: "a plain-HTTP PUBLIC_BASE_URL", url: "http://localhost:8787" },
  ])("is refused with 400 when the deployment has no egress path ($name)", async ({ url }) => {
    const { session } = await sessionWithVaultCredential(await controlPlane(url));
    expect(session.status).toBe(400);
    expect(JSON.stringify(session.json)).toMatch(/does not support sandbox credentials/u);
  });

  it("is created when the forwarder relay has an HTTPS origin", async () => {
    const { session } = await sessionWithVaultCredential(await controlPlane("https://oma.example"), {
      environmentEnv: { APP_ENV: "staging" },
    });
    expect(session.status).toBe(201);
  });

  it("rejects reserved Vault environment_variable secret_name values with 400", async () => {
    const call = await controlPlane("https://oma.example");
    const vault = await call("/v1/vaults", { display_name: "reserved-secret" });
    expect(vault.status).toBe(201);
    for (const secretName of ["OMA_SECRET", "PATH", "CODEX_API_KEY", "OPENAI_API_KEY", "HTTPS_PROXY", "SSL_CERT_FILE"]) {
      const response = await call(`/v1/vaults/${vault.json.id}/credentials`, {
        display_name: `reserved-${secretName}`,
        auth: {
          type: "environment_variable",
          secret_name: secretName,
          secret_value: "not-a-real-secret",
          networking: { type: "limited", allowed_hosts: ["httpbin.org"] },
        },
      });
      expect(response.status, `expected 400 for ${secretName}`).toBe(400);
      expect(JSON.stringify(response.json)).toContain(secretName);
    }
  });

  it("rejects Session create and vault_ids update when Environment _oma.env collides with Vault environment_variable or cap_cli env names", async () => {
    const call = await controlPlane("https://oma.example");
    const collision = await sessionWithVaultCredential(call, {
      environmentEnv: { APP_ENV: "staging", API_SECRET: "plain-leak" },
      secretName: "API_SECRET",
    });
    expect(collision.session.status).toBe(400);
    expect(JSON.stringify(collision.session.json)).toContain("API_SECRET");

    // Start without colliding Vault, then attempt to attach colliding Vault via session update.
    const cleanSession = await call("/v1/sessions", {
      agent: collision.agent.json.id,
      environment_id: collision.environment.json.id,
      vault_ids: [],
    });
    expect(cleanSession.status).toBe(201);

    const updateConflict = await call(`/v1/sessions/${cleanSession.json.id}`, {
      vault_ids: [collision.vault.json.id],
    });
    expect(updateConflict.status).toBe(400);
    expect(JSON.stringify(updateConflict.json)).toContain("API_SECRET");

    // Also reject collision against cap_cli bootstrap env name (gh -> GH_TOKEN / GITHUB_TOKEN).
    const capVault = await call("/v1/vaults", { display_name: "cap-gh" });
    const capCred = await call(`/v1/vaults/${capVault.json.id}/credentials`, {
      display_name: "gh-cli",
      auth: { type: "cap_cli", cli_id: "gh", token: "gho_test_token" },
    });
    const ghEnv = await call("/v1/environments", {
      name: "gh-plain-conflict",
      config: { type: "cloud", networking: { type: "unrestricted" } },
      _oma: { env: { GITHUB_TOKEN: "plain-gh-token" } },
    });
    expect([capVault.status, capCred.status, ghEnv.status]).toEqual([201, 201, 201]);
    const capConflict = await call("/v1/sessions", {
      agent: collision.agent.json.id,
      environment_id: ghEnv.json.id,
      vault_ids: [capVault.json.id],
    });
    expect(capConflict.status).toBe(400);
    expect(JSON.stringify(capConflict.json)).toContain("GITHUB_TOKEN");
  });
});
