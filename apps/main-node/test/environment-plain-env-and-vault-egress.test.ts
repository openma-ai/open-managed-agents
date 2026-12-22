// End-to-end Node runtime verification (#518):
// - Environment plain `_oma.env` enters the sandbox as real string values,
//   defensively strips reserved keys, and clears removed keys on warm reuse.
// - Vault `environment_variable` credentials continue to enter as opaque
//   `oma_vault_*` placeholders substituted only at the egress relay on allowed
//   hosts and refused with 403 `credential_host_mismatch` on mismatched hosts.
// - OpenAI Agents API `POST /v1/agents/sessions` (`openai_hosted`) maps
//   `environment.env` into the native Environment `_oma.env`, rejects reserved
//   names, and rejects collisions against attached Vault `environment_variable`.
import { createServer } from "node:https";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { Readable } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { Hono } from "hono";
import { LocalSubprocessSandbox } from "../../../packages/sandbox/src/adapters/local-subprocess";
import { prepareSandboxEgress } from "../../../packages/sandbox-egress/src/install";
import { createCredentialEgressRelay, createEgressSignRateLimiter } from "../../../packages/managed-credential-resolver/src/relay";
import { memorySandboxTokens } from "../../../packages/sandbox-gateway/test/memory-sandbox-token-store";
import { ManagedCredentialResolver } from "../../../packages/managed-credential-resolver/src/resolver";
import { createVaultPlaceholders } from "../../../packages/sandbox-gateway/src/vault-substitution";
import { builtinSpecs, createSpecRegistry } from "../../../packages/cap/src/index";
import type { CredentialStore, StoredCredential } from "../../../packages/credential-store/src/index";
import { buildCredentialEgressRoutes } from "../../../packages/managed-agents-adapters-http/src/credential-egress";
import { sendDirectHttps } from "../../../packages/sandbox-egress/src/direct-https";
import { applyEnvironmentPlainEnv } from "../../../packages/control-plane-node/src/lib/node-environment-env";
import { createNodeControlPlane, type NodeControlPlane } from "../src/control-plane";
import { loadNodeConfig } from "../src/config";
import { nodeDefaults } from "../src/components";
import { createTestTlsAuthority } from "./helpers/test-tls-ca";

const SECRET = "vault-real-secret-0123456789";
const OTHER_SECRET = "vault-other-secret-9876543210";
const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

async function listen(server: ReturnType<typeof createServer>): Promise<number> {
  await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  cleanup.push(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
  });
  return (server.address() as { port: number }).port;
}

describe("Environment plain _oma.env alongside Vault environment_variable egress", () => {
  it("injects plain _oma.env as real values while Vault credentials remain egress-substituted placeholders", async () => {
    const root = resolve(".test-artifacts");
    mkdirSync(root, { recursive: true });
    const dir = await mkdtemp(join(root, "plain-and-vault-"));
    cleanup.push(() => rm(dir, { recursive: true, force: true }));

    const upstreamCA = await createTestTlsAuthority();
    const seen: Array<{ secret: string; plain: string }> = [];
    const allowed = createServer(await upstreamCA.leafFor("localhost"), (req, res) => {
      seen.push({
        secret: String(req.headers["x-secret"] ?? ""),
        plain: String(req.headers["x-plain"] ?? ""),
      });
      res.end("ok");
    });
    const allowedPort = await listen(allowed);

    const rows: StoredCredential[] = [
      {
        revision: 1,
        credential: {
          id: "cred_api",
          vaultId: "vault",
          metadata: {},
          createdAt: "2026-01-01",
          updatedAt: "2026-01-01",
          archivedAt: null,
          auth: {
            type: "environment_variable",
            secretName: "API_SECRET",
            secretValue: SECRET,
            networking: { type: "limited", allowedHosts: ["localhost"] },
            injectionLocation: { header: true, body: false },
          },
        } as StoredCredential["credential"],
      },
      {
        revision: 1,
        credential: {
          id: "cred_other",
          vaultId: "vault",
          metadata: {},
          createdAt: "2026-01-01",
          updatedAt: "2026-01-01",
          archivedAt: null,
          auth: {
            type: "environment_variable",
            secretName: "OTHER_SECRET",
            secretValue: OTHER_SECRET,
            networking: { type: "limited", allowedHosts: ["other.example"] },
            injectionLocation: { header: true, body: false },
          },
        } as StoredCredential["credential"],
      },
    ];
    const credentials: CredentialStore = {
      list: async ({ vaultId }) => (vaultId === "vault" ? rows : []),
      find: async ({ credentialId }) => rows.find((r) => r.credential.id === credentialId) ?? null,
      insert: async () => { throw new Error("unused"); },
      replace: async () => { throw new Error("unused"); },
      archive: async () => ({ type: "not_found" }),
      delete: async () => ({ type: "not_found" }),
    };
    const resolver = new ManagedCredentialResolver(
      {
        credentials,
        vaults: { find: async () => ({ vault: { archivedAt: null } }) },
        clock: { now: () => new Date() },
        log: { warn() {} },
        fetch: async () => new Response("unused", { status: 500 }),
        placeholders: createVaultPlaceholders("root"),
      },
      createSpecRegistry(builtinSpecs),
    );
    const tokens = memorySandboxTokens();
    const relay = createCredentialEgressRelay({
      credentials: resolver,
      authenticate: tokens.authenticate,
      egressCaCipher: tokens.egressCaCipher,
      signRateLimit: createEgressSignRateLimiter(),
      send: (request) => sendDirectHttps(request, upstreamCA.certificatePem),
      log: { warn() {} },
    });
    const routes = new Hono().route("/v1/oma/egress", buildCredentialEgressRoutes(() => relay));
    const controlCA = await createTestTlsAuthority();
    const control = createServer(await controlCA.leafFor("localhost"), async (incoming, outgoing) => {
      const chunks: Buffer[] = [];
      for await (const chunk of incoming) chunks.push(chunk);
      const body = Buffer.concat(chunks);
      const response = await routes.fetch(
        new Request(`https://control.example${incoming.url}`, {
          method: incoming.method,
          headers: incoming.headers as Record<string, string>,
          body,
        }),
      );
      outgoing.writeHead(response.status, Object.fromEntries(response.headers));
      if (response.body) {
        Readable.fromWeb(response.body as unknown as import("node:stream/web").ReadableStream<Uint8Array>).pipe(outgoing);
      } else {
        outgoing.end();
      }
    });
    const controlPort = await listen(control);

    const sandbox = new LocalSubprocessSandbox({ workdir: join(dir, "sandbox") });
    cleanup.push(() => sandbox.destroy());

    // 1. Apply Environment plain `_oma.env` (with reserved keys injected to verify defensive stripping).
    await applyEnvironmentPlainEnv(sandbox, {
      openma: {
        env: {
          APP_ENV: "staging",
          LOG_LEVEL: "debug",
          OMA_FORGED: "should-strip",
          HTTPS_PROXY: "http://evil.invalid",
        },
      },
    });

    // 2. Prepare Vault egress placeholders alongside plain env.
    await prepareSandboxEgress({
      sandbox,
      scope: { workspaceId: "ws", sessionId: "session", vaultIds: ["vault"] },
      relay: {
        endpoint: `https://localhost:${controlPort}`,
        ca: controlCA.certificatePem,
        upstreamCa: upstreamCA.certificatePem,
      },
      issueToken: async () => {
        const cred = await tokens.issueCredential();
        return { token: cred.token, egressCaCert: cred.egressCaCertPem! };
      },
      placeholders: (s) => resolver.placeholderEnvironment(s),
    });

    // Plain env vars are visible as real values; reserved names were stripped; Vault var is a placeholder.
    expect(await sandbox.exec('printf "%s|%s|%s" "$APP_ENV" "$LOG_LEVEL" "${OMA_FORGED:-unset}"')).toBe(
      "staging|debug|unset",
    );
    const vaultInSandbox = await sandbox.exec('printf %s "$API_SECRET"');
    expect(vaultInSandbox).toMatch(/^oma_vault_[A-Za-z0-9_-]{43}$/u);
    expect(vaultInSandbox).not.toContain(SECRET);

    // Outbound request to allowed host carries plain env verbatim AND gets Vault secret substituted at egress.
    const okOut = await sandbox.exec(
      `curl -sS --noproxy '' -o /dev/null -w 'HTTP=%{http_code}' -H "x-secret: $API_SECRET" -H "x-plain: $APP_ENV" 'https://localhost:${allowedPort}/' 2>&1`,
    );
    expect(okOut).toContain("HTTP=200");
    expect(seen).toEqual([{ secret: SECRET, plain: "staging" }]);

    // Mismatched host for OTHER_SECRET is still refused with 403.
    const deniedOut = await sandbox.exec(
      `curl -sS --noproxy '' -o /dev/null -w 'HTTP=%{http_code}' -H "x-secret: $OTHER_SECRET" 'https://localhost:${allowedPort}/' 2>&1`,
    );
    expect(deniedOut).toContain("HTTP=403");

    // Warm sandbox reuse clears removed plain env keys without touching Vault placeholders.
    await applyEnvironmentPlainEnv(sandbox, {
      openma: { env: { APP_ENV: "production" } },
    });
    expect(await sandbox.exec('printf "%s|%s" "$APP_ENV" "${LOG_LEVEL:-empty}"')).toBe("production|empty");
    expect(await sandbox.exec('printf %s "$API_SECRET"')).toBe(vaultInSandbox);
  });

  it("enforces reserved names and Vault secret_name conflicts on OpenAI POST /v1/agents/sessions with environment.env", async () => {
    const root = resolve(".test-artifacts");
    mkdirSync(root, { recursive: true });
    const dir = mkdtempSync(join(root, "openai-plain-env-"));
    const key = "openai-plain-env-key";
    const config = loadNodeConfig({
      NODE_ENV: "test",
      AUTH_DISABLED: "1",
      MEMORY_QUEUE: "disabled",
      API_KEY: key,
      PLATFORM_ROOT_SECRET: "openai-plain-env-root-secret-0123456789",
      PUBLIC_BASE_URL: "https://oma.example",
      OPENMA_TEST_SANDBOX_PROVIDER: "local-subprocess",
      DATABASE_PATH: join(dir, "oma.db"),
      AUTH_DATABASE_PATH: join(dir, "auth.db"),
      SANDBOX_WORKDIR: join(dir, "sandboxes"),
      MEMORY_BLOB_DIR: join(dir, "memories"),
      FILES_BLOB_DIR: join(dir, "files"),
      SESSION_OUTPUTS_DIR: join(dir, "outputs"),
    });
    const cp: NodeControlPlane = await createNodeControlPlane(
      await nodeDefaults(config, {
        auth: {
          description: "test",
          handler: () => new Response("not found", { status: 404 }),
          resolveSession: async () => null,
          findUser: async () => null,
        },
      }),
    );
    cleanup.push(async () => {
      await cp.stop("test");
      rmSync(dir, { recursive: true, force: true });
    });

    const postCma = async (path: string, body: unknown) => {
      const response = await cp.fetch(
        new Request(`http://cp${path}`, {
          method: "POST",
          headers: {
            "x-api-key": key,
            "anthropic-beta": "managed-agents-2026-04-01",
            "content-type": "application/json",
          },
          body: JSON.stringify(body),
        }),
      );
      return { status: response.status, json: (await response.json()) as Record<string, unknown> };
    };
    const postOpenAi = async (path: string, body: unknown) => {
      const response = await cp.fetch(
        new Request(`http://cp${path}`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${key}`,
            "OpenAI-Beta": "agents=v1",
            "content-type": "application/json",
          },
          body: JSON.stringify(body),
        }),
      );
      return { status: response.status, json: (await response.json()) as Record<string, unknown> };
    };

    // Create a Vault with an environment_variable credential named API_SECRET.
    const vault = await postCma("/v1/vaults", { display_name: "oai-vault" });
    const cred = await postCma(`/v1/vaults/${vault.json.id}/credentials`, {
      display_name: "api-secret",
      auth: {
        type: "environment_variable",
        secret_name: "API_SECRET",
        secret_value: "super-secret",
        networking: { type: "limited", allowed_hosts: ["api.example.com"] },
      },
    });
    expect([vault.status, cred.status]).toEqual([201, 201]);

    // Reserved env name on OpenAI session fails with 400.
    const reserved = await postOpenAi("/openai/v1/agents/sessions", {
      agent: { model: "claude-sonnet-4-6" },
      environment: { type: "openai_hosted", env: { OMA_SECRET: "forged" } },
      input: "hi",
    });
    expect(reserved.status).toBe(400);
    expect(JSON.stringify(reserved.json)).toContain("OMA_SECRET");

    // Plain env colliding with attached Vault secret_name fails with 400.
    const conflict = await postOpenAi("/openai/v1/agents/sessions", {
      agent: { model: "claude-sonnet-4-6" },
      environment: { type: "openai_hosted", env: { API_SECRET: "plain-leak", APP_ENV: "dev" } },
      vault_ids: [vault.json.id],
      input: "hi",
    });
    expect(conflict.status).toBe(400);
    expect(JSON.stringify(conflict.json)).toContain("API_SECRET");
  });
});
