/**
 * Node self-hosted sandbox networking enforcement integration & unit tests (#295):
 * - In-sandbox local-relay (HTTP + HTTPS CONNECT, policyOnly & credential relay modes)
 * - Node egress gateway (/v1/oma/egress/resolve, /forward, /sign) with live Environment networking
 * - NodeSessionSandboxes wiring (MCP hosts, PACKAGE_HOSTS, repositoryChannels, enforced vs unsupported providers)
 * - Control-plane Session create admission rejecting limited networking on unsupported providers (local-subprocess)
 */
import { createServer as createHttpServer, request as httpRequest } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { connect as tcpConnect, type AddressInfo } from "node:net";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, it } from "vitest";
import {
  CMA_PACKAGE_MANAGER_HOSTS,
  compileSandboxEgressNetworkingPolicy,
  formatBlockedEgressMessage,
} from "../../../packages/managed-agents-domain/src/networking";
import {
  LimitedNetworkingUnsupportedError,
  type FirewallRules,
  type SandboxAdapterPort,
} from "../../../packages/sandbox-port-kit/src/index";
import { startLocalRelay, type RelayEgressAuditEvent } from "../../../packages/sandbox-egress/src/local-relay";
import { createCredentialEgressCore, createCredentialEgressRelay, createEgressSignRateLimiter } from "../../../packages/managed-credential-resolver/src/relay";
import { createNodeEgressNetworkingPolicyResolver } from "../../../packages/control-plane-node/src/lib/node-session-networking";
import { NodeSessionSandboxes, type NodeSessionSandboxOptions } from "../../../packages/control-plane-node/src/lib/node-session-sandbox";
import { createNodeControlPlane, type NodeControlPlane } from "../src/control-plane";
import { loadNodeConfig } from "../src/config";
import { nodeDefaults } from "../src/components";
import { createTestTlsAuthority } from "./helpers/test-tls-ca";

const cleanup: Array<() => Promise<unknown> | void> = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
});

function rawProxyConnect(proxyPort: number, targetAuthority: string): Promise<{ status: number; body: string }> {
  return new Promise((resolvePromise, reject) => {
    const socket = tcpConnect({ host: "127.0.0.1", port: proxyPort }, () => {
      socket.write(`CONNECT ${targetAuthority} HTTP/1.1\r\nHost: ${targetAuthority}\r\n\r\n`);
    });
    let raw = "";
    socket.on("data", (chunk) => {
      raw += chunk.toString("utf8");
      const sep = raw.indexOf("\r\n\r\n");
      if (sep !== -1) {
        const headerPart = raw.slice(0, sep);
        const bodyPart = raw.slice(sep + 4);
        const status = Number(/^HTTP\/1\.1\s+(\d+)/u.exec(headerPart)?.[1] ?? 0);
        const clMatch = /content-length:\s*(\d+)/iu.exec(headerPart);
        const expectedLen = clMatch ? Number(clMatch[1]) : 0;
        if (Buffer.byteLength(bodyPart, "utf8") >= expectedLen) {
          socket.destroy();
          resolvePromise({ status, body: bodyPart });
        }
      }
    });
    socket.on("error", reject);
  });
}

function proxyHttpGet(proxyPort: number, targetUrl: string): Promise<{ status: number; body: string }> {
  return new Promise((resolvePromise, reject) => {
    const req = httpRequest(
      { host: "127.0.0.1", port: proxyPort, method: "GET", path: targetUrl, headers: { host: new URL(targetUrl).host } },
      (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => { body += chunk; });
        res.on("end", () => resolvePromise({ status: res.statusCode ?? 0, body }));
      },
    );
    req.on("error", reject);
    req.end();
  });
}

describe("in-sandbox local-relay networking enforcement (HTTP & HTTPS CONNECT)", () => {
  it("returns HTTP 403 naming the blocked host and emits deterministic session-scoped audit logs", async () => {
    const hits: string[] = [];
    const upstreamHttp = createHttpServer((req, res) => {
      hits.push(`http:${req.url}`);
      res.writeHead(200);
      res.end("ok-http");
    });
    await new Promise<void>((r) => upstreamHttp.listen(0, "127.0.0.1", r));
    cleanup.push(() => new Promise<void>((r) => upstreamHttp.close(() => r())));
    const httpPort = (upstreamHttp.address() as AddressInfo).port;

    const ca = await createTestTlsAuthority();
    const upstreamHttps = createHttpsServer(await ca.leafFor("localhost"), (req, res) => {
      hits.push(`https:${req.url}`);
      res.writeHead(200);
      res.end("ok-https");
    });
    await new Promise<void>((r) => upstreamHttps.listen(0, "127.0.0.1", r));
    cleanup.push(() => new Promise<void>((r) => upstreamHttps.close(() => r())));
    const httpsPort = (upstreamHttps.address() as AddressInfo).port;

    const audits: RelayEgressAuditEvent[] = [];
    const relay = await startLocalRelay(
      () => ({
        port: 0,
        endpoint: "",
        sessionId: "sess_relay_net",
        token: "",
        egressCaCert: "",
        directory: tmpdir(),
        policyOnly: true,
        networking: {
          type: "limited",
          allowedHosts: ["localhost", "*.allowed.example"],
          packageHosts: [...CMA_PACKAGE_MANAGER_HOSTS],
          mcpHosts: ["mcp.internal.example"],
          channelHosts: ["git.corp.example"],
        },
      }),
      { exiting: () => false },
      (event) => audits.push(event),
    );
    cleanup.push(() => relay.close());

    // Allowed plain HTTP (localhost)
    const okHttp = await proxyHttpGet(relay.port, `http://localhost:${httpPort}/ping`);
    expect(okHttp).toEqual({ status: 200, body: "ok-http" });

    // Blocked plain HTTP (evil.example)
    const blockedHttp = await proxyHttpGet(relay.port, "http://evil.example/steal");
    expect(blockedHttp.status).toBe(403);
    expect(blockedHttp.body).toBe(formatBlockedEgressMessage("evil.example"));

    // Blocked HTTPS CONNECT (apex of wildcard *.allowed.example must NOT match)
    const blockedApex = await rawProxyConnect(relay.port, "allowed.example:443");
    expect(blockedApex.status).toBe(403);
    expect(blockedApex.body).toBe(formatBlockedEgressMessage("allowed.example"));

    // Blocked HTTPS CONNECT (arbitrary domain)
    const blockedHttps = await rawProxyConnect(relay.port, "exfil.bad.example:443");
    expect(blockedHttps.status).toBe(403);
    expect(blockedHttps.body).toBe(formatBlockedEgressMessage("exfil.bad.example"));

    // Allowed HTTPS CONNECT (localhost)
    const okConnect = await rawProxyConnect(relay.port, `localhost:${httpsPort}`);
    expect(okConnect.status).toBe(200);

    expect(hits).toEqual(["http:/ping"]);
    expect(audits).toEqual([
      expect.objectContaining({ op: "sandbox.egress.decision", sessionId: "sess_relay_net", host: "localhost", decision: "allow", rule: "allowed_host", protocol: "http" }),
      expect.objectContaining({ op: "sandbox.egress.decision", sessionId: "sess_relay_net", host: "evil.example", decision: "deny", rule: "networking_limited", protocol: "http" }),
      expect.objectContaining({ op: "sandbox.egress.decision", sessionId: "sess_relay_net", host: "allowed.example", decision: "deny", rule: "networking_limited", protocol: "https" }),
      expect.objectContaining({ op: "sandbox.egress.decision", sessionId: "sess_relay_net", host: "exfil.bad.example", decision: "deny", rule: "networking_limited", protocol: "https" }),
      expect.objectContaining({ op: "sandbox.egress.decision", sessionId: "sess_relay_net", host: "localhost", decision: "allow", rule: "allowed_host", protocol: "https" }),
    ]);
  });

  it("air-gaps every HTTP and HTTPS host when limited has empty lists", async () => {
    const audits: RelayEgressAuditEvent[] = [];
    const relay = await startLocalRelay(
      () => ({
        port: 0,
        endpoint: "",
        sessionId: "sess_airgap_relay",
        token: "",
        egressCaCert: "",
        directory: tmpdir(),
        policyOnly: true,
        networking: {
          type: "limited",
          allowedHosts: [],
          packageHosts: [],
          mcpHosts: [],
          channelHosts: [],
        },
      }),
      { exiting: () => false },
      (event) => audits.push(event),
    );
    cleanup.push(() => relay.close());

    const r1 = await proxyHttpGet(relay.port, "http://pypi.org/simple/");
    expect(r1).toEqual({ status: 403, body: formatBlockedEgressMessage("pypi.org") });
    const r2 = await rawProxyConnect(relay.port, "github.com:443");
    expect(r2).toEqual({ status: 403, body: formatBlockedEgressMessage("github.com") });
    expect(audits.every((e) => e.decision === "deny" && e.sessionId === "sess_airgap_relay")).toBe(true);
  });
});

describe("Node egress gateway (/v1/oma/egress/resolve & /forward) networking policy", () => {
  it("enforces allowed_hosts, allow_package_managers, allow_mcp_servers, and github_repository channels with 403 + audit logs", async () => {
    const audits: Array<{ level: "info" | "warn"; fields: Record<string, unknown> }> = [];
    const lookups: string[] = [];
    const resolver = createNodeEgressNetworkingPolicyResolver({
      findExecutionContext: async () => ({
        session: {
          agent: {
            mcpServers: [{ type: "url", name: "docs", url: "https://mcp.docs.example/sse" }],
            multiagent: null,
          } as never,
          resources: [{ type: "github_repository", url: "https://git.internal.example/acme/app.git" }] as never,
        },
        environment: {
          id: "env_1",
          config: {
            type: "cloud",
            networking: {
              type: "limited",
              allowedHosts: ["api.allowed.example", "*.sub.allowed.example"],
              allowPackageManagers: true,
              allowMcpServers: true,
            },
            packages: { apt: [], cargo: [], gem: [], go: [], npm: [], pip: [] },
          },
        } as never,
      }),
    });

    const core = createCredentialEgressCore({
      credentials: {
        outboundTarget: async (_scope, hostname) => {
          lookups.push(hostname);
          return hostname === "api.allowed.example"
            ? { upstreamUrl: "https://api.allowed.example", upstreamToken: "tok" } as never
            : null;
        },
        forward: async (_ws, target, send) => ({ response: await send((target as { upstreamToken: string }).upstreamToken) }),
      } as never,
      networkingPolicy: resolver,
      send: async () => new Response("upstream-ok", { status: 200 }),
      log: {
        info: (fields) => audits.push({ level: "info", fields }),
        warn: (fields) => audits.push({ level: "warn", fields }),
      },
    });
    const scope = { workspaceId: "ws_1", sessionId: "sess_gw_1", vaultIds: ["v1"] };

    // Blocked host returns 403 naming host BEFORE Vault lookup
    const blocked = await core.resolve(scope, "https://blocked.example.net/");
    expect(blocked.status).toBe(403);
    expect(await blocked.text()).toBe(formatBlockedEgressMessage("blocked.example.net"));
    expect(lookups).toEqual([]);

    // Forward to blocked host ALSO returns 403 naming host
    const blockedForward = await core.forward(scope, {
      target: "https://blocked.example.net/api",
      method: "GET",
      headers: new Headers(),
      body: null,
    });
    expect(blockedForward.status).toBe(403);
    expect(await blockedForward.text()).toBe(formatBlockedEgressMessage("blocked.example.net"));

    // Allowed host, wildcard subdomain, package manager, MCP server, and attached repository channel all resolve
    expect((await core.resolve(scope, "https://api.allowed.example/")).status).toBe(200);
    expect((await core.resolve(scope, "https://a.sub.allowed.example/")).status).toBe(200);
    expect((await core.resolve(scope, "https://sub.allowed.example/")).status).toBe(403);
    expect((await core.resolve(scope, "https://pypi.org/simple/")).status).toBe(200);
    expect((await core.resolve(scope, "https://mcp.docs.example/sse")).status).toBe(200);
    expect((await core.resolve(scope, "https://git.internal.example/acme/app")).status).toBe(200);

    expect(audits.filter((a) => a.fields.op === "sandbox.egress.decision")).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ level: "warn", fields: expect.objectContaining({ sessionId: "sess_gw_1", host: "blocked.example.net", decision: "deny", rule: "networking_limited" }) }),
        expect.objectContaining({ level: "info", fields: expect.objectContaining({ sessionId: "sess_gw_1", host: "api.allowed.example", decision: "allow", rule: "allowed_host" }) }),
        expect.objectContaining({ level: "info", fields: expect.objectContaining({ sessionId: "sess_gw_1", host: "pypi.org", decision: "allow", rule: "package_manager" }) }),
        expect.objectContaining({ level: "info", fields: expect.objectContaining({ sessionId: "sess_gw_1", host: "mcp.docs.example", decision: "allow", rule: "mcp_server" }) }),
        expect.objectContaining({ level: "info", fields: expect.objectContaining({ sessionId: "sess_gw_1", host: "git.internal.example", decision: "allow", rule: "platform_channel" }) }),
      ]),
    );

    // Relay wrapper preserves networking enforcement
    const relay = createCredentialEgressRelay({
      credentials: { outboundTarget: async () => null, forward: async () => ({ response: new Response() }) } as never,
      networkingPolicy: async () => compileSandboxEgressNetworkingPolicy({ networking: { type: "limited", allowed_hosts: [] } }),
      authenticate: async () => ({ type: "accepted", scope }),
      signRateLimit: createEgressSignRateLimiter(),
      send: async () => new Response("ok"),
    });
    const relayBlocked = await relay.handle("resolve", new Request("https://cp/v1/oma/egress/resolve", {
      method: "POST",
      headers: { authorization: "Basic ok", "x-oma-egress-target": "https://denied.example/" },
    }));
    expect(relayBlocked.status).toBe(403);
    expect(await relayBlocked.text()).toBe(formatBlockedEgressMessage("denied.example"));
  });
});

describe("NodeSessionSandboxes & Node control plane unsupported-provider handling (#295)", () => {
  const limitedContext = {
    workspaceId: "ws_1",
    session: {
      id: "sess_1",
      agent: {
        id: "agent_1",
        mcpServers: [{ type: "url", name: "docs", url: "https://mcp.docs.example/sse" }],
        multiagent: null,
        openma: undefined,
      },
      resources: [{ type: "github_repository", url: "https://github.com/acme/repo.git" }],
      vaultIds: [],
    },
    environment: {
      id: "env_limited",
      config: {
        type: "cloud",
        networking: {
          type: "limited",
          allowedHosts: ["api.example.com"],
          allowPackageManagers: true,
          allowMcpServers: true,
        },
        packages: { apt: [], cargo: [], gem: [], go: [], npm: [], pip: [] },
      },
    },
  } as unknown as Parameters<NodeSessionSandboxes["build"]>[0];

  const baseSandbox = () => ({
    exec: async () => "exit=0\n",
    readFile: async () => "",
    writeFile: async (p: string) => p,
    setEnvVars: async () => {},
    destroy: async () => {},
  });

  const makeFakeAdapter = (
    name: string,
    applyFirewall?: (runtime: ReturnType<typeof baseSandbox>, rules: FirewallRules) => Promise<void>,
  ): SandboxAdapterPort<ReturnType<typeof baseSandbox>> => {
    const runtime = baseSandbox();
    return {
      name,
      lifecycle: {
        handle: "changes",
        maxLifetimeMs: null,
        acquire: async () => ({ runtime, handle: { provider: name, runtimeId: "rt_1" } }),
        attach: async () => "gone",
        keepAlive: async () => "alive",
        checkpoint: async () => ({ provider: name, ref: "rt_1", kind: "self" }),
        pause: async () => ({ provider: name, ref: "rt_1", kind: "self" }),
        resume: async () => "gone",
        release: async () => {},
        discard: async () => {},
        list: async () => [],
      },
      vendor: {
        exec: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
        readFile: async () => null,
        writeFile: async () => {},
        setEnv: async () => {},
        ...(applyFirewall === undefined ? {} : { applyFirewall }),
      },
    };
  };

  const makeOptions = (overrides: Partial<NodeSessionSandboxOptions> = {}): NodeSessionSandboxOptions => ({
    adapter: { adapter: makeFakeAdapter("fake-unsupported"), image: () => "img", keepAliveMs: 30_000 },
    storage: { attach: async () => {}, synchronize: async () => {} },
    substitutions: async () => [],
    token: async () => "oma_sbx_tok",
    relay: () => null,
    isFenceActive: async () => true,
    idlePauseMs: 60_000,
    warn: () => {},
    relayForLimitedNetworking: false,
    ...overrides,
  });

  it("wires allowed_hosts, PACKAGE_HOSTS, allow_mcp_servers MCP hosts, and repositoryChannels into an enforced v2 adapter", async () => {
    const applied: FirewallRules[] = [];
    const adapter = makeFakeAdapter("fake-enforced", async (_r, rules) => { applied.push(rules); });
    const sandboxes = new NodeSessionSandboxes(makeOptions({
      adapter: { adapter, image: () => "img", keepAliveMs: 30_000 },
    }));
    expect(sandboxes.networkEnforcement()).toBe("enforced");
    const sb = sandboxes.build(limitedContext);
    await sb.open();
    expect(applied).toHaveLength(1);
    expect(applied[0]!.mode).toBe("allowlist");
    expect(applied[0]!.allowHosts).toEqual(expect.arrayContaining([
      "api.example.com",
      "mcp.docs.example",
      "github.com",
      "pypi.org",
      "repo1.maven.org",
      "packagist.org",
      "registry-1.docker.io",
    ]));
  });

  it("fails closed by default on unsupported providers, and emits explicit sessionWarning in warn_advisory mode", async () => {
    const strict = new NodeSessionSandboxes(makeOptions());
    expect(strict.networkEnforcement()).toBe("unsupported");
    await expect(strict.build(limitedContext).open()).rejects.toThrow(LimitedNetworkingUnsupportedError);

    const logWarnings: string[] = [];
    const sessionWarnings: Array<{ source: string; message: string }> = [];
    const advisory = new NodeSessionSandboxes(makeOptions({
      unsupportedLimitedNetworking: "warn_advisory",
      warn: (msg) => { logWarnings.push(msg); },
      sessionWarning: async (_ctx, source, message) => { sessionWarnings.push({ source, message }); },
    }));
    await advisory.build(limitedContext).open();
    expect(logWarnings).toEqual([expect.stringContaining("sandbox_networking_advisory")]);
    expect(sessionWarnings).toEqual([
      {
        source: "sandbox_networking",
        message: expect.stringMatching(/does not enforce limited networking/u),
      },
    ]);
  });

  it("rejects POST /v1/sessions with 400 when limited networking is requested on local-subprocess", async () => {
    const root = resolve(".test-artifacts");
    mkdirSync(root, { recursive: true });
    const dir = mkdtempSync(join(root, "net-admission-"));
    const KEY = "node-net-admission-key";
    const BETA = "managed-agents-2026-04-01";
    const config = loadNodeConfig({
      NODE_ENV: "test",
      AUTH_DISABLED: "1",
      MEMORY_QUEUE: "disabled",
      API_KEY: KEY,
      PLATFORM_ROOT_SECRET: "node-net-admission-root-secret-0123456789",
      OPENMA_TEST_SANDBOX_PROVIDER: "local-subprocess",
      DATABASE_PATH: join(dir, "oma.db"),
      AUTH_DATABASE_PATH: join(dir, "auth.db"),
      SANDBOX_WORKDIR: join(dir, "sandboxes"),
      MEMORY_BLOB_DIR: join(dir, "memories"),
      FILES_BLOB_DIR: join(dir, "files"),
      SESSION_OUTPUTS_DIR: join(dir, "outputs"),
    });
    const cp: NodeControlPlane = await createNodeControlPlane(await nodeDefaults(config, {
      auth: {
        description: "test",
        handler: () => new Response("not found", { status: 404 }),
        resolveSession: async () => null,
        findUser: async () => null,
      },
    }));
    cleanup.push(async () => {
      await cp.stop("test");
      rmSync(dir, { recursive: true, force: true });
    });

    const post = async (path: string, body: unknown) => {
      const res = await cp.fetch(new Request(`http://cp${path}`, {
        method: "POST",
        headers: { "x-api-key": KEY, "anthropic-beta": BETA, "content-type": "application/json" },
        body: JSON.stringify(body),
      }));
      return { status: res.status, json: await res.json() as Record<string, unknown> };
    };

    const agent = await post("/v1/agents", { name: "eval-agent", model: "claude-sonnet-4-6", system: "test", tools: [] });
    const limitedEnv = await post("/v1/environments", {
      name: "airgap-env",
      config: { type: "cloud", networking: { type: "limited", allowed_hosts: [] } },
    });
    const unrestrictedEnv = await post("/v1/environments", {
      name: "open-env",
      config: { type: "cloud", networking: { type: "unrestricted" } },
    });
    expect([agent.status, limitedEnv.status, unrestrictedEnv.status]).toEqual([201, 201, 201]);

    // Limited networking on local-subprocess is refused with 400 (no silent pass-through!)
    const rejected = await post("/v1/sessions", {
      agent: agent.json.id,
      environment_id: limitedEnv.json.id,
    });
    expect(rejected.status).toBe(400);
    expect(JSON.stringify(rejected.json)).toMatch(/local-subprocess.*cannot enforce limited environment networking/u);

    // Unrestricted environment still creates normally
    const admitted = await post("/v1/sessions", {
      agent: agent.json.id,
      environment_id: unrestrictedEnv.json.id,
    });
    expect(admitted.status).toBe(201);
  });
});
