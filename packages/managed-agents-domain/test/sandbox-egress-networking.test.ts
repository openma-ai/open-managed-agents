import { describe, expect, it } from "vitest";
import {
  CMA_PACKAGE_MANAGER_HOSTS,
  PACKAGE_REGISTRY_HOSTS,
  compileSandboxEgressNetworkingPolicy,
  createSandboxEgressAuditEvent,
  evaluateSandboxEgressHost,
  extractMcpServerHosts,
  extractRepositoryChannelHosts,
  formatBlockedEgressMessage,
  isAirGappedLimitedPolicy,
  validateAllowedHostEntry,
} from "../src/networking";

describe("sandbox egress networking domain helpers (#295)", () => {
  it("keeps every CMA_PACKAGE_MANAGER_HOSTS entry a valid CMA host pattern covering major registries & code hosts", () => {
    for (const host of CMA_PACKAGE_MANAGER_HOSTS) {
      expect(validateAllowedHostEntry(host, "package_host"), host).toBeNull();
    }
    expect(CMA_PACKAGE_MANAGER_HOSTS).toEqual(
      expect.arrayContaining([
        "github.com",
        "gitlab.com",
        "bitbucket.org",
        "registry.npmjs.org",
        "*.npmjs.org",
        "pypi.org",
        "files.pythonhosted.org",
        "crates.io",
        "proxy.golang.org",
        "repo1.maven.org",
        "repo.maven.apache.org",
        "rubygems.org",
        "packagist.org",
        "deb.debian.org",
        "archive.ubuntu.com",
        "registry-1.docker.io",
        "ghcr.io",
      ]),
    );
    expect(PACKAGE_REGISTRY_HOSTS).not.toContain("github.com");
  });

  it("extracts MCP server hostnames from both camelCase and snake_case agents including predefined subagents", () => {
    expect(
      extractMcpServerHosts({
        mcpServers: [
          { type: "url", url: "https://MCP.Example.COM:8443/sse" },
          { type: "url", url: "https://127.0.0.1/mcp" },
          { type: "url", url: "not-a-url" },
        ],
        multiagent: {
          subagents: {
            type: "enabled",
            predefinedAgents: [
              { mcpServers: [{ type: "url", url: "https://sub.mcp.example/rpc" }] },
            ],
          },
        },
      }),
    ).toEqual(["mcp.example.com", "sub.mcp.example"]);

    expect(
      extractMcpServerHosts({
        mcp_servers: [{ type: "url", url: "https://legacy.mcp.example/v1" }],
        multiagent: {
          subagents: {
            type: "enabled",
            predefined_agents: [
              { mcp_servers: [{ type: "url", url: "https://sub2.mcp.example/v1" }] },
            ],
          },
        },
      }),
    ).toEqual(["legacy.mcp.example", "sub2.mcp.example"]);
  });

  it("extracts repository channel hosts from github_repository resources only", () => {
    expect(
      extractRepositoryChannelHosts([
        { type: "github_repository", url: "https://github.com/acme/repo.git" },
        { type: "github_repo", repo_url: "https://git.corp.example/org/app" },
        { type: "memory_store", url: "https://ignored.example/" },
        { type: "github_repository", url: "ssh://git@github.com/acme/repo" },
      ]),
    ).toEqual(["git.corp.example", "github.com"]);
  });

  it("evaluates unrestricted, air-gapped limited, allowed_hosts, package managers, MCP servers, and channels deterministically", () => {
    const unrestricted = compileSandboxEgressNetworkingPolicy({ networking: { type: "unrestricted" } });
    expect(evaluateSandboxEgressHost(unrestricted, "any.example")).toEqual({
      decision: "allow",
      host: "any.example",
      rule: "unrestricted",
    });
    expect(isAirGappedLimitedPolicy(unrestricted)).toBe(false);

    const airGapped = compileSandboxEgressNetworkingPolicy({
      networking: { type: "limited", allowed_hosts: [], allow_package_managers: false, allow_mcp_servers: false },
      mcpHosts: ["mcp.example.com"],
    });
    expect(isAirGappedLimitedPolicy(airGapped)).toBe(true);
    expect(evaluateSandboxEgressHost(airGapped, "example.com")).toEqual({
      decision: "deny",
      host: "example.com",
      rule: "networking_limited",
    });
    expect(evaluateSandboxEgressHost(airGapped, "mcp.example.com")).toEqual({
      decision: "deny",
      host: "mcp.example.com",
      rule: "networking_limited",
    });
    expect(formatBlockedEgressMessage("example.com")).toBe(
      'Outbound request to host "example.com" blocked by environment networking policy',
    );

    const policy = compileSandboxEgressNetworkingPolicy({
      networking: {
        type: "limited",
        allowed_hosts: ["api.example.com", "*.sub.example.org"],
        allow_package_managers: true,
        allow_mcp_servers: true,
      },
      mcpHosts: ["mcp.internal.example"],
      channelHosts: ["git.enterprise.example"],
    });
    expect(isAirGappedLimitedPolicy(policy)).toBe(false);
    expect(evaluateSandboxEgressHost(policy, "API.EXAMPLE.COM.")).toEqual({
      decision: "allow",
      host: "api.example.com",
      rule: "allowed_host",
    });
    expect(evaluateSandboxEgressHost(policy, "www.api.example.com").decision).toBe("deny");
    expect(evaluateSandboxEgressHost(policy, "a.b.sub.example.org")).toEqual({
      decision: "allow",
      host: "a.b.sub.example.org",
      rule: "allowed_host",
    });
    // Wildcard *.sub.example.org must NOT match apex sub.example.org
    expect(evaluateSandboxEgressHost(policy, "sub.example.org")).toEqual({
      decision: "deny",
      host: "sub.example.org",
      rule: "networking_limited",
    });
    expect(evaluateSandboxEgressHost(policy, "pypi.org")).toEqual({
      decision: "allow",
      host: "pypi.org",
      rule: "package_manager",
    });
    expect(evaluateSandboxEgressHost(policy, "repo1.maven.org")).toEqual({
      decision: "allow",
      host: "repo1.maven.org",
      rule: "package_manager",
    });
    expect(evaluateSandboxEgressHost(policy, "mcp.internal.example")).toEqual({
      decision: "allow",
      host: "mcp.internal.example",
      rule: "mcp_server",
    });
    expect(evaluateSandboxEgressHost(policy, "git.enterprise.example")).toEqual({
      decision: "allow",
      host: "git.enterprise.example",
      rule: "platform_channel",
    });
    expect(evaluateSandboxEgressHost(policy, "evil.example.net")).toEqual({
      decision: "deny",
      host: "evil.example.net",
      rule: "networking_limited",
    });

    const audit = createSandboxEgressAuditEvent(
      evaluateSandboxEgressHost(policy, "evil.example.net"),
      { sessionId: "sess_1", workspaceId: "ws_1", protocol: "https", method: "GET" },
    );
    expect(audit).toEqual({
      op: "sandbox.egress.decision",
      sessionId: "sess_1",
      workspaceId: "ws_1",
      host: "evil.example.net",
      decision: "deny",
      rule: "networking_limited",
      protocol: "https",
      method: "GET",
    });
  });
});
