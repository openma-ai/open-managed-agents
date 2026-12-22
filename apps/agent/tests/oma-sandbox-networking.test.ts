import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CMA_PACKAGE_MANAGER_HOSTS,
  type SandboxEgressAuditEvent,
} from "@open-managed-agents/domain/networking";
import {
  githubAuthHandler,
  handleCredentialEgressRequest,
  handleOpenmaControlPlaneRequest,
  type OutboundContextParams,
} from "../src/oma-sandbox";
import {
  outboundNetworkingFromEgressPolicy,
  setCloudflareEgressAuditObserverForTest,
} from "../src/runtime/cf-outbound-networking";
import { executionEgress } from "../src/runtime/cloudflare-session-sandbox";
import { CloudflareSandbox, setCloudflareSandboxForTest } from "../src/runtime/sandbox";
import { generateSandboxToken, sandboxTokenSha256 } from "@open-managed-agents/sandbox-gateway";

describe("Cloudflare OmaSandbox environment networking enforcement (#295)", () => {
  const audits: SandboxEgressAuditEvent[] = [];
  const fetched: Request[] = [];
  const credentialEgressCalls: Array<{ action: string; url: string }> = [];

  beforeEach(() => {
    audits.length = 0;
    fetched.length = 0;
    credentialEgressCalls.length = 0;
    setCloudflareEgressAuditObserverForTest((event) => audits.push(event));
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const req = input instanceof Request ? input : new Request(input);
        fetched.push(req);
        return new Response(`ok:${new URL(req.url).hostname}`, { status: 200 });
      }),
    );
  });

  afterEach(() => {
    setCloudflareEgressAuditObserverForTest(null);
    setCloudflareSandboxForTest(undefined);
    vi.unstubAllGlobals();
  });

  const makeEnv = (opts: { githubCred?: { scheme: "Basic" | "Bearer"; token: string; slug: string } | null } = {}) => ({
    MAIN_MCP: {
      credentialEgress: vi.fn(async (_bound: unknown, action: string, req: Request) => {
        credentialEgressCalls.push({ action, url: req.url });
        return action === "resolve"
          ? Response.json({ inject: false })
          : new Response("forwarded", { status: 200 });
      }),
      lookupGithubCredential: vi.fn(async () => opts.githubCred ?? null),
    },
  });

  const ctx = (params: OutboundContextParams) => ({
    containerId: "ctr_1",
    className: "OmaSandbox",
    params,
  });

  it("keeps unrestricted networking unchanged and records session-scoped audit logs", async () => {
    const res = await handleCredentialEgressRequest(
      new Request("https://anything.example.com/data"),
      makeEnv(),
      ctx({ tenantId: "ws_1", sessionId: "sess_unrestricted" }),
    );
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("ok:anything.example.com");
    expect(fetched).toHaveLength(1);
    expect(audits).toEqual([
      expect.objectContaining({
        op: "sandbox.egress.decision",
        sessionId: "sess_unrestricted",
        workspaceId: "ws_1",
        host: "anything.example.com",
        decision: "allow",
        rule: "unrestricted",
      }),
    ]);
  });

  it("blocks ALL HTTP and HTTPS hosts with 403 naming the host when limited is air-gapped, BEFORE Vault lookup", async () => {
    const env = makeEnv();
    const airGapped: OutboundContextParams = {
      tenantId: "ws_1",
      sessionId: "sess_airgap",
      tokenSha256: "a".repeat(64),
      networking: {
        type: "limited",
        allowedHosts: [],
        packageHosts: [],
        mcpHosts: [],
        channelHosts: [],
      },
    };

    const httpsRes = await handleCredentialEgressRequest(
      new Request("https://exfil.example.com/secret"),
      env,
      ctx(airGapped),
    );
    expect(httpsRes.status).toBe(403);
    expect(await httpsRes.text()).toBe(
      'Outbound request to host "exfil.example.com" blocked by environment networking policy',
    );

    const httpRes = await handleCredentialEgressRequest(
      new Request("http://plain.example.com/leak"),
      env,
      ctx(airGapped),
    );
    expect(httpRes.status).toBe(403);
    expect(await httpRes.text()).toBe(
      'Outbound request to host "plain.example.com" blocked by environment networking policy',
    );

    // Neither fetch nor Vault credentialEgress was contacted
    expect(fetched).toHaveLength(0);
    expect(credentialEgressCalls).toHaveLength(0);
    expect(audits).toEqual([
      expect.objectContaining({ sessionId: "sess_airgap", host: "exfil.example.com", decision: "deny", rule: "networking_limited", protocol: "https" }),
      expect.objectContaining({ sessionId: "sess_airgap", host: "plain.example.com", decision: "deny", rule: "networking_limited", protocol: "http" }),
    ]);

    // Control-plane capability route stays usable even when air-gapped
    const cpRes = await handleOpenmaControlPlaneRequest(
      new Request("https://cp.example.com/v1/oma/mcp-proxy/sess_airgap/github", {
        headers: { authorization: "Bearer oma_sbx_testtoken" },
      }),
      env,
      ctx({
        ...airGapped,
        controlPlaneOrigin: "https://cp.example.com",
      }),
    );
    expect(cpRes.status).toBe(200);
  });

  it("enforces exact allowed_hosts and *.subdomain wildcards without matching apex", async () => {
    const params: OutboundContextParams = {
      tenantId: "ws_1",
      sessionId: "sess_hosts",
      networking: {
        type: "limited",
        allowedHosts: ["api.example.com", "*.cdn.example.org"],
        packageHosts: [],
        mcpHosts: [],
        channelHosts: [],
      },
    };

    expect((await handleCredentialEgressRequest(new Request("https://api.example.com/v1"), makeEnv(), ctx(params))).status).toBe(200);
    expect((await handleCredentialEgressRequest(new Request("https://img.cdn.example.org/a.png"), makeEnv(), ctx(params))).status).toBe(200);

    const subOfExact = await handleCredentialEgressRequest(new Request("https://sub.api.example.com/v1"), makeEnv(), ctx(params));
    expect(subOfExact.status).toBe(403);
    expect(await subOfExact.text()).toContain("sub.api.example.com");

    const apexOfWildcard = await handleCredentialEgressRequest(new Request("https://cdn.example.org/"), makeEnv(), ctx(params));
    expect(apexOfWildcard.status).toBe(403);
    expect(await apexOfWildcard.text()).toContain("cdn.example.org");
  });

  it("allows CMA package managers when allow_package_managers is enabled and MCP servers when allow_mcp_servers is enabled", async () => {
    const params: OutboundContextParams = {
      tenantId: "ws_1",
      sessionId: "sess_pkg_mcp",
      networking: {
        type: "limited",
        allowedHosts: [],
        packageHosts: [...CMA_PACKAGE_MANAGER_HOSTS],
        mcpHosts: ["mcp.acme.example"],
        channelHosts: [],
      },
    };

    for (const url of [
      "https://pypi.org/simple/numpy/",
      "https://registry.npmjs.org/zod",
      "https://repo1.maven.org/maven2/",
      "https://packagist.org/packages.json",
      "https://registry-1.docker.io/v2/",
      "https://mcp.acme.example/sse",
    ]) {
      const res = await handleCredentialEgressRequest(new Request(url), makeEnv(), ctx(params));
      expect(res.status, url).toBe(200);
    }

    const denied = await handleCredentialEgressRequest(new Request("https://random.example.net/"), makeEnv(), ctx(params));
    expect(denied.status).toBe(403);
    expect(await denied.text()).toContain("random.example.net");
    expect(audits.find((e) => e.host === "pypi.org")?.rule).toBe("package_manager");
    expect(audits.find((e) => e.host === "mcp.acme.example")?.rule).toBe("mcp_server");
    expect(audits.find((e) => e.host === "random.example.net")).toMatchObject({
      sessionId: "sess_pkg_mcp",
      decision: "deny",
      rule: "networking_limited",
    });
  });

  it("allows attached github_repository channels under limited networking while blocking unattached github.com", async () => {
    const airGapParams: OutboundContextParams = {
      tenantId: "ws_1",
      sessionId: "sess_gh",
      tokenSha256: "b".repeat(64),
      networking: {
        type: "limited",
        allowedHosts: [],
        packageHosts: [],
        mcpHosts: [],
        channelHosts: [],
      },
    };

    // Unattached github_repository (lookupGithubCredential -> null) falls through and is blocked with 403
    const blockedGh = await githubAuthHandler(
      new Request("https://github.com/org/private.git"),
      makeEnv({ githubCred: null }),
      ctx(airGapParams),
    );
    expect(blockedGh.status).toBe(403);
    expect(await blockedGh.text()).toContain("github.com");

    // Attached github_repository (lookupGithubCredential returns scoped repo token) is allowed as platform_channel
    const allowedGh = await githubAuthHandler(
      new Request("https://github.com/org/attached.git/info/refs"),
      makeEnv({ githubCred: { scheme: "Basic", token: "ghs_scoped", slug: "org/attached" } }),
      ctx({
        ...airGapParams,
        networking: { ...airGapParams.networking!, channelHosts: ["github.com"] },
      }),
    );
    expect(allowedGh.status).toBe(200);
    expect(audits.at(-1)).toMatchObject({
      sessionId: "sess_gh",
      host: "github.com",
      decision: "allow",
      rule: "platform_channel",
    });
  });

  it("preserves limited networking across executionEgress revoke and startToolWorker control-plane rebind", async () => {
    const bound: Array<Record<string, unknown>> = [];
    const token = generateSandboxToken();
    const expectedSha = await sandboxTokenSha256(token);
    const port = executionEgress({
      session: () => ({ tenantId: "ws_1", environmentId: "env_1", sessionId: "sess_1", agentId: null }),
      fence: () => ({ executionId: "exe_1", attemptId: "att_1", ownerId: "owner", generation: 1 }),
      relayToken: async () => token,
      warn: () => {},
      channelHosts: () => ["github.com"],
    });
    const runtime = {
      describeSandbox: async () => ({ running: true, incarnation: "box-1", mounts: [] }),
      setOutboundContext: async (opts: Record<string, unknown>) => { bound.push(opts); },
    } as never;
    const limitedPolicy = {
      scope: { workspaceId: "ws_1", sessionId: "sess_1", generation: 1 },
      networking: { type: "limited" as const, hosts: ["api.example.com"], packageSources: [], mcpHosts: ["mcp.example.com"] },
      substitutions: [],
    };
    await port.attach({ runtime, scope: {} as never, fence: {} as never, policy: limitedPolicy, signal: new AbortController().signal });
    expect(bound[0]).toEqual({
      tenantId: "ws_1",
      sessionId: "sess_1",
      tokenSha256: expectedSha,
      networking: outboundNetworkingFromEgressPolicy(limitedPolicy, ["github.com"]),
    });

    // Revoke removes tokenSha256 but preserves limited networking between turns!
    await port.revoke({ runtime, scope: {} as never, fence: {} as never, reason: "completed" });
    expect(bound[1]).toEqual({
      tenantId: "ws_1",
      sessionId: "sess_1",
      networking: outboundNetworkingFromEgressPolicy(limitedPolicy, ["github.com"]),
    });

    // CloudflareSandbox.startToolWorker preserves networking when rebinding controlPlaneBaseUrl
    const handlerCalls: Array<Record<string, unknown>> = [];
    setCloudflareSandboxForTest({
      setOutboundHandler: vi.fn(async (_name: string, params: Record<string, unknown>) => { handlerCalls.push(params); }),
      setOutboundByHost: vi.fn(async () => undefined),
      startProcess: vi.fn(async () => ({ id: "p1", pid: 1, kill: async () => {}, getStatus: async () => "running" })),
    });
    const sb = new CloudflareSandbox({ SANDBOX: {}, MAIN_MCP: {} } as never, "sess_1");
    await sb.setOutboundContext({
      tenantId: "ws_1",
      sessionId: "sess_1",
      tokenSha256: expectedSha!,
      networking: outboundNetworkingFromEgressPolicy(limitedPolicy, ["github.com"]),
    });
    await sb.startToolWorker({
      workspaceId: "ws_1",
      sessionId: "sess_1",
      token: "oma_tw_v1.test",
      controlPlaneBaseUrl: "https://cp.example.com",
      command: "/opt/openma/bin/worker",
    });
    expect(handlerCalls.at(-1)?.networking).toEqual(
      outboundNetworkingFromEgressPolicy(limitedPolicy, ["github.com"]),
    );
  });
});
