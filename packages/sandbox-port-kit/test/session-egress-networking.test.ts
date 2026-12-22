import { describe, expect, it } from "vitest";
import type { EgressPolicy } from "@open-managed-agents/sandbox";
import {
  LimitedNetworkingUnsupportedError,
  PACKAGE_HOSTS,
  adapterNetworkEnforcement,
  compileFirewall,
  createForwarderEgress,
  extractMcpServerHosts,
  repositoryChannels,
  sessionEgressPolicy,
  type FirewallRules,
  type SandboxEgressDepsPort,
  type SandboxVendorPort,
} from "../src/index";

const scope = { workspaceId: "ws", environmentId: "env", sessionId: "sess", workId: "work" };
const fence = { ...scope, ownerId: "owner", generation: 1, token: "t", expiresAt: "2030-01-01T00:00:00.000Z" };
const signal = new AbortController().signal;

const baseDeps: SandboxEgressDepsPort = {
  gateway: {
    endpoint: { url: "https://gw.example.com" },
    issueToken: async () => "token",
    authenticate: async () => null,
    handle: async () => new Response(null, { status: 403 }),
  },
};

describe("sessionEgressPolicy & firewall compilation (#295)", () => {
  it("wires allow_mcp_servers MCP hosts and curated CMA PACKAGE_HOSTS into EgressPolicy and FirewallRules", () => {
    const mcpHosts = extractMcpServerHosts({
      mcpServers: [{ type: "url", url: "https://mcp.example.com/sse" }],
    });
    const withoutMcp = sessionEgressPolicy(
      scope,
      { type: "limited", allowed_hosts: ["api.example.com"], allow_package_managers: true, allow_mcp_servers: false },
      [],
      { mcpHosts },
    );
    expect(withoutMcp?.networking).toMatchObject({
      type: "limited",
      hosts: ["api.example.com"],
      mcpHosts: [],
    });
    expect(withoutMcp?.networking.type === "limited" && withoutMcp.networking.packageSources).toEqual([...PACKAGE_HOSTS]);
    expect(PACKAGE_HOSTS).toEqual(expect.arrayContaining([
      "github.com",
      "registry.npmjs.org",
      "pypi.org",
      "crates.io",
      "proxy.golang.org",
      "repo1.maven.org",
      "rubygems.org",
      "packagist.org",
      "deb.debian.org",
      "archive.ubuntu.com",
      "registry-1.docker.io",
    ]));

    const withMcp = sessionEgressPolicy(
      scope,
      { type: "limited", allowed_hosts: [], allow_package_managers: false, allow_mcp_servers: true },
      [],
      { mcpHosts },
    );
    expect(withMcp?.networking).toEqual({
      type: "limited",
      hosts: [],
      packageSources: [],
      mcpHosts: ["mcp.example.com"],
    });

    const rules = compileFirewall(withMcp, {
      gateway: { hosts: [] },
      channels: repositoryChannels([{ type: "github_repository", url: "https://github.com/acme/repo" }]),
    });
    expect(rules).toMatchObject({
      mode: "allowlist",
      allowHosts: ["github.com", "mcp.example.com"],
      includesGateway: false,
    });
  });

  it("reports honest adapterNetworkEnforcement for enforced vs unsupported adapters", () => {
    const bareVendor: SandboxVendorPort<object> = {
      exec: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
      readFile: async () => null,
      writeFile: async () => {},
      setEnv: async () => {},
    };
    expect(adapterNetworkEnforcement(undefined)).toBe("unsupported");
    expect(adapterNetworkEnforcement({ vendor: bareVendor })).toBe("unsupported");
    expect(adapterNetworkEnforcement({ vendor: { ...bareVendor, applyFirewall: async () => {} } })).toBe("enforced");
    expect(adapterNetworkEnforcement({ vendor: { ...bareVendor, networkEnforcement: "enforced" } })).toBe("enforced");
    expect(adapterNetworkEnforcement({ vendor: bareVendor, native: { egress: () => ({ port: {} as never }) } })).toBe("enforced");
  });
});

describe("createForwarderEgress limited networking & unsupported provider handling (#295)", () => {
  const limitedNoSubs: EgressPolicy = {
    scope: { workspaceId: "ws", sessionId: "sess", generation: 1 },
    networking: { type: "limited", hosts: ["api.example.com"], packageSources: [], mcpHosts: ["mcp.example.com"] },
    substitutions: [],
  };

  it("runs applyFirewall AND installs policy-only relay when relayForLimitedNetworking is enabled even with zero substitutions", async () => {
    const applied: FirewallRules[] = [];
    const bindings: Array<Record<string, unknown>> = [];
    const envVars: Array<Record<string, string>> = [];
    const runtime = {
      exec: async (cmd: string) =>
        cmd.includes("EGRESS_DIR:")
          ? "EGRESS_DIR:/workspace/.oma-egress"
          : cmd.includes("echo EGRESS_DELIVERED")
            ? "EGRESS_DELIVERED"
            : cmd.includes("EGRESS_READY:")
              ? 'EGRESS_READY:{"pid":99,"port":18080,"caFile":null,"caBundleFile":null}'
              : "",
      readFile: async () => "",
      writeFile: async (path: string, content: string) => {
        if (path.endsWith(".next.json")) bindings.push(JSON.parse(content));
        return path;
      },
      setEnvVars: async (env: Record<string, string>) => { envVars.push(env); },
    };
    const vendor: SandboxVendorPort<typeof runtime> = {
      exec: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
      readFile: async () => null,
      writeFile: async () => {},
      setEnv: async () => {},
      asSandboxPort: (own) => own,
      applyFirewall: async (_r, rules) => { applied.push(rules); },
    };
    const egress = createForwarderEgress(vendor, {
      ...baseDeps,
      channels: () => ["github.com"],
      relayForLimitedNetworking: true,
    });
    await egress.attach({ runtime, scope, fence, policy: limitedNoSubs, signal });

    expect(applied).toHaveLength(1);
    expect(applied[0]).toMatchObject({
      mode: "allowlist",
      allowHosts: ["api.example.com", "github.com", "mcp.example.com"],
      includesGateway: false,
    });
    expect(bindings).toHaveLength(1);
    expect(bindings[0]).toMatchObject({
      sessionId: "sess",
      policyOnly: true,
      networking: {
        type: "limited",
        allowedHosts: ["api.example.com"],
        packageHosts: [],
        mcpHosts: ["mcp.example.com"],
        channelHosts: ["github.com"],
      },
    });
    expect(envVars.at(-1)).toMatchObject({
      HTTPS_PROXY: "http://127.0.0.1:18080",
      HTTP_PROXY: "http://127.0.0.1:18080",
    });
  });

  it("fails closed with LimitedNetworkingUnsupportedError when failOnUnsupportedLimitedNetworking is true and provider lacks firewall", async () => {
    const vendor: SandboxVendorPort<object> = {
      exec: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
      readFile: async () => null,
      writeFile: async () => {},
      setEnv: async () => {},
    };
    const egress = createForwarderEgress(vendor, {
      ...baseDeps,
      failOnUnsupportedLimitedNetworking: true,
    });
    await expect(
      egress.attach({ runtime: {}, scope, fence, policy: limitedNoSubs, signal }),
    ).rejects.toThrow(LimitedNetworkingUnsupportedError);
  });

  it("calls onUnsupportedLimitedNetworking with explicit capability diagnostics on non-enforced providers", async () => {
    const warnings: Array<{ enforcement: string; message: string }> = [];
    const vendor: SandboxVendorPort<object> = {
      exec: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
      readFile: async () => null,
      writeFile: async () => {},
      setEnv: async () => {},
    };
    const egress = createForwarderEgress(vendor, {
      ...baseDeps,
      onUnsupportedLimitedNetworking: (input) => {
        warnings.push({ enforcement: input.enforcement, message: input.message });
      },
    });
    await egress.attach({ runtime: {}, scope, fence, policy: limitedNoSubs, signal });
    expect(warnings).toEqual([
      {
        enforcement: "unsupported",
        message: expect.stringMatching(/does not enforce limited networking/u),
      },
    ]);
  });

  it("keeps running under enforced provider firewall with a warning if policy-only relay cannot start on a minimal image without node", async () => {
    const applied: FirewallRules[] = [];
    const warnings: string[] = [];
    const vendor: SandboxVendorPort<object> = {
      exec: async () => ({ exitCode: 127, stdout: "", stderr: "node: not found" }),
      readFile: async () => null,
      writeFile: async () => {},
      setEnv: async () => {},
      applyFirewall: async (_r, rules) => { applied.push(rules); },
    };
    const egress = createForwarderEgress(vendor, {
      ...baseDeps,
      relayForLimitedNetworking: true,
      warn: (msg) => { warnings.push(msg); },
    });
    await egress.attach({ runtime: {}, scope, fence, policy: limitedNoSubs, signal });
    expect(applied).toHaveLength(1);
    expect(warnings).toEqual([expect.stringContaining("sandbox_networking_relay_unavailable")]);
  });
});
