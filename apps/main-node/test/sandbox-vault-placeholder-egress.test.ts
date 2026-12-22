// Vault environment_variable placeholders through the in-sandbox relay (#590,
// design §8.4 rules 2 and 6):
// - Allowed credential host (`inject === true`): MITM via gateway `/sign` +
//   `/forward`, real secret substituted.
// - Different credential's host (`inject === true` for another credential):
//   refused with 403 `credential_host_mismatch` and never dialed.
// - Plaintext HTTP carrying a placeholder: refused with 403 `plaintext_http`.
// - Non-inject HTTPS host (`inject === false`): tunneled directly WITHOUT MITM
//   (resolving the §8.4b conflict — never asks `/sign`, never sends real secret).
import { createServer as createHttpServer } from "node:http";
import { createServer } from "node:https";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
import { createTestTlsAuthority } from "./helpers/test-tls-ca";

const SECRET = "real-value-0123456789";
const OTHER_SECRET = "other-value-9876543210";
const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });

async function listen(server: ReturnType<typeof createServer> | ReturnType<typeof createHttpServer>): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanup.push(async () => { server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve())); });
  return (server.address() as { port: number }).port;
}

async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), "oma-vault-relay-"));
  cleanup.push(() => rm(dir, { recursive: true, force: true }));
  const upstreamCA = await createTestTlsAuthority();
  const seen: Array<{ host: string; value: string }> = [];
  const record = (host: string, value: unknown) => seen.push({ host, value: String(value) });
  // "localhost" is allowed for OMA_SECRET (and NOT for OTHER_SECRET, which is scoped to other.example).
  // "127.0.0.1" is an uncredentialed non-inject HTTPS host.
  const allowed = createServer(await upstreamCA.leafFor("localhost"), (request, response) => { record("allowed", request.headers["x-secret"]); response.end("ok"); });
  const other = createServer(await upstreamCA.leafFor("127.0.0.1"), (request, response) => { record("other", request.headers["x-secret"]); response.end("ok"); });
  const plain = createHttpServer((request, response) => { record("plain", request.headers["x-secret"]); response.end("ok"); });
  const ports = { allowed: await listen(allowed), other: await listen(other), plain: await listen(plain) };
  const rows: StoredCredential[] = [
    { revision: 1, credential: {
      id: "cred_env", vaultId: "vault", metadata: {}, createdAt: "2026-01-01", updatedAt: "2026-01-01", archivedAt: null,
      auth: { type: "environment_variable", secretName: "OMA_SECRET", secretValue: SECRET, networking: { type: "limited", allowedHosts: ["localhost"] }, injectionLocation: { header: true, body: false } },
    } as StoredCredential["credential"] },
    { revision: 1, credential: {
      id: "cred_other", vaultId: "vault", metadata: {}, createdAt: "2026-01-01", updatedAt: "2026-01-01", archivedAt: null,
      auth: { type: "environment_variable", secretName: "OTHER_SECRET", secretValue: OTHER_SECRET, networking: { type: "limited", allowedHosts: ["other.example"] }, injectionLocation: { header: true, body: false } },
    } as StoredCredential["credential"] },
  ];
  const credentials: CredentialStore = {
    list: async ({ vaultId }) => vaultId === "vault" ? rows : [],
    find: async ({ credentialId }) => rows.find((r) => r.credential.id === credentialId) ?? null,
    insert: async () => { throw new Error("unused"); }, replace: async () => { throw new Error("unused"); },
    archive: async () => ({ type: "not_found" }), delete: async () => ({ type: "not_found" }),
  };
  const refused: Array<Record<string, unknown>> = [];
  const signedHosts: string[] = [];
  const resolver = new ManagedCredentialResolver({
    credentials, vaults: { find: async () => ({ vault: { archivedAt: null } }) }, clock: { now: () => new Date() },
    log: { warn() {} }, fetch: async () => new Response("unused", { status: 500 }), placeholders: createVaultPlaceholders("root"),
  }, createSpecRegistry(builtinSpecs));
  const tokens = memorySandboxTokens();
  const relay = createCredentialEgressRelay({
    credentials: resolver,
    authenticate: tokens.authenticate,
    egressCaCipher: tokens.egressCaCipher,
    signRateLimit: createEgressSignRateLimiter(),
    send: (request) => sendDirectHttps(request, upstreamCA.certificatePem),
    log: { warn: (fields) => { refused.push(fields); } },
  });
  const routes = new Hono().route("/v1/oma/egress", buildCredentialEgressRoutes(() => relay));
  const controlCA = await createTestTlsAuthority();
  const control = createServer(await controlCA.leafFor("localhost"), async (incoming, outgoing) => {
    const chunks: Buffer[] = []; for await (const chunk of incoming) chunks.push(chunk);
    const body = Buffer.concat(chunks);
    if (incoming.url === "/v1/oma/egress/sign") {
      try { signedHosts.push(String((JSON.parse(body.toString("utf8")) as { hostname?: unknown }).hostname)); } catch {}
    }
    const response = await routes.fetch(new Request(`https://control.example${incoming.url}`, { method: incoming.method, headers: incoming.headers as Record<string, string>, body }));
    outgoing.writeHead(response.status, Object.fromEntries(response.headers));
    if (response.body) Readable.fromWeb(response.body as unknown as import("node:stream/web").ReadableStream<Uint8Array>).pipe(outgoing);
    else outgoing.end();
  });
  const controlPort = await listen(control);
  const sandbox = new LocalSubprocessSandbox({ workdir: join(dir, "sandbox") });
  cleanup.push(() => sandbox.destroy());
  const scope = { workspaceId: "ws", sessionId: "session", vaultIds: ["vault"] };
  await prepareSandboxEgress({
    sandbox, scope,
    relay: { endpoint: `https://localhost:${controlPort}`, ca: controlCA.certificatePem, upstreamCa: upstreamCA.certificatePem },
    issueToken: async () => {
      const cred = await tokens.issueCredential();
      return { token: cred.token, egressCaCert: cred.egressCaCertPem! };
    },
    placeholders: (s) => resolver.placeholderEnvironment(s),
  });
  const upstreamTrust = await sandbox.writeFile("upstream-trust.crt", upstreamCA.certificatePem);
  const curl = (url: string, header: string, extra = "") => sandbox.exec(`curl -sS --noproxy '' ${extra} -o /dev/null -w 'HTTP=%{http_code}' -H "${header}" '${url}' 2>&1`);
  return { sandbox, ports, seen, refused, signedHosts, upstreamTrust, curl };
}

describe("Vault environment_variable placeholders at sandbox egress", () => {
  it("holds only placeholders in the sandbox env and never stores ca.key", async () => {
    const f = await fixture();
    const env = await f.sandbox.exec('printf %s "$OMA_SECRET"');
    expect(env).toMatch(/^oma_vault_[A-Za-z0-9_-]{43}$/u);
    expect(env).not.toContain(SECRET);
    expect(await f.sandbox.exec("test -e .oma-egress/ca.key && echo HAS_KEY || echo NO_KEY")).toBe("NO_KEY");
  });

  it("substitutes the real value on the credential's allowed host via gateway-signed leaf", async () => {
    const f = await fixture();
    expect(await f.curl(`https://localhost:${f.ports.allowed}/`, "x-secret: $OMA_SECRET")).toContain("HTTP=200");
    expect(f.seen).toEqual([{ host: "allowed", value: SECRET }]);
    expect(f.signedHosts).toEqual(["localhost"]);
  });

  it("refuses a mismatched placeholder on an intercepted host and refuses plaintext HTTP placeholders with 403", async () => {
    const f = await fixture();
    // OTHER_SECRET is scoped to other.example, NOT localhost -> refused on gateway with 403 credential_host_mismatch.
    expect(await f.curl(`https://localhost:${f.ports.allowed}/`, "x-secret: $OTHER_SECRET")).toContain("HTTP=403");
    // Plaintext HTTP carrying any placeholder is refused with 403 plaintext_http.
    expect(await f.curl(`http://127.0.0.1:${f.ports.plain}/`, "x-secret: $OMA_SECRET")).toContain("HTTP=403");
    expect(f.seen).toEqual([]);
    expect(f.refused).toEqual([expect.objectContaining({ op: "credential_egress.placeholder_refused", rule: "credential_host_mismatch", host: "localhost" })]);
  });

  it("tunnels non-inject HTTPS hosts directly without MITM or calling /sign (resolving §8.4b)", async () => {
    const f = await fixture();
    // Direct tunnel to 127.0.0.1 verifies against the real upstream cert (NOT the relay CA) and never calls /sign.
    expect(await f.curl(`https://127.0.0.1:${f.ports.other}/`, "x-secret: plain", `--cacert '${f.upstreamTrust}'`)).toContain("HTTP=200");
    expect(await f.curl(`http://127.0.0.1:${f.ports.plain}/`, "x-secret: plain")).toContain("HTTP=200");
    expect(f.signedHosts).toEqual([]);
    expect(f.seen).toEqual([{ host: "other", value: "plain" }, { host: "plain", value: "plain" }]);
  });
});
