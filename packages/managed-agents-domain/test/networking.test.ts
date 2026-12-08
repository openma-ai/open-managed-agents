import { describe, expect, it } from "vitest";
import {
  combineWebToolDomainPolicies,
  evaluateWebToolUrlPolicy,
  intersectWebDomainLists,
  isHostAllowedByAllowedHosts,
  isIpLiteral,
  isMcpServerHostAllowed,
  isWebDomainCoveredByAllowedHosts,
  matchesAllowedHost,
  matchesWebDomainEntry,
  narrowSubagentDomainTools,
  narrowSubagentRuntimeTools,
  normalizeAllowedHostPattern,
  normalizeHostname,
  parseHostPattern,
  unionWebDomainLists,
  validateAgentWebToolDomainConfigs,
  validateAllowedHostEntry,
  validateEnvironmentNetworking,
  validateSessionAgentNetworking,
  validateWebDomainEntry,
  validateWebDomainList,
  WEB_DOMAIN_ENTRY_MAX_LENGTH,
  WEB_DOMAIN_LIST_MAX_ENTRIES,
} from "../src/networking";
import type { AgentTool } from "../src/agents/definition";
import type { Environment } from "../src/environments/environment";
import type { SessionAgent } from "../src/sessions/session";

const defaultPerm = { type: "always_allow" as const };

function makeEnv(
  networking:
    | { type: "unrestricted" }
    | {
        type: "limited";
        allowedHosts: string[];
        allowMcpServers?: boolean;
        allowPackageManagers?: boolean;
      }
    | "self_hosted",
  packages: Partial<Extract<Environment["config"], { type: "cloud" }>["packages"]> = {},
): Environment {
  const basePackages = {
    apt: [],
    cargo: [],
    gem: [],
    go: [],
    npm: [],
    pip: [],
    ...packages,
  };
  return {
    id: "env_1",
    archivedAt: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    description: null,
    metadata: {},
    name: "test-env",
    config:
      networking === "self_hosted"
        ? { type: "self_hosted" }
        : {
            type: "cloud",
            networking:
              networking.type === "limited"
                ? {
                    type: "limited",
                    allowedHosts: networking.allowedHosts,
                    allowMcpServers: networking.allowMcpServers ?? false,
                    allowPackageManagers: networking.allowPackageManagers ?? false,
                  }
                : { type: "unrestricted" },
            packages: basePackages,
          },
  };
}

function makeSessionAgent(overrides: Partial<SessionAgent> = {}): SessionAgent {
  return {
    id: "agent_1",
    version: 1,
    name: "Test",
    description: null,
    model: { id: "claude-sonnet-4-6" },
    system: null,
    mcpServers: [],
    skills: [],
    tools: [],
    multiagent: null,
    ...overrides,
  };
}

describe("Environment allowed_hosts matching (#294)", () => {
  it("matches bare hostnames strictly (exact only, case-insensitive, trailing dot normalized)", () => {
    expect(matchesAllowedHost("example.com", "example.com")).toBe(true);
    expect(matchesAllowedHost("EXAMPLE.COM", "example.com")).toBe(true);
    expect(matchesAllowedHost("example.com.", "example.com")).toBe(true);
    expect(matchesAllowedHost("example.com", "EXAMPLE.COM.")).toBe(true);
    expect(matchesAllowedHost("www.example.com", "example.com")).toBe(false);
    expect(matchesAllowedHost("a.b.example.com", "example.com")).toBe(false);
    expect(matchesAllowedHost("notexample.com", "example.com")).toBe(false);
    expect(matchesAllowedHost("example.com.evil.org", "example.com")).toBe(false);
  });

  it("matches leading-wildcard *.example.com strictly against subdomains (never apex)", () => {
    expect(matchesAllowedHost("www.example.com", "*.example.com")).toBe(true);
    expect(matchesAllowedHost("a.b.example.com", "*.example.com")).toBe(true);
    expect(matchesAllowedHost("API.EXAMPLE.COM.", "*.example.com")).toBe(true);
    expect(matchesAllowedHost("example.com", "*.example.com")).toBe(false);
    expect(matchesAllowedHost("EXAMPLE.COM.", "*.example.com")).toBe(false);
    expect(matchesAllowedHost("badexample.com", "*.example.com")).toBe(false);
  });

  it("fails closed without throwing on malformed legacy stored patterns", () => {
    expect(matchesAllowedHost("example.com", "https://example.com")).toBe(false);
    expect(matchesAllowedHost("example.com", "example.com:443")).toBe(false);
    expect(matchesAllowedHost("example.com", "example.com/foo")).toBe(false);
    expect(matchesAllowedHost("example.com", "*")).toBe(false);
    expect(matchesAllowedHost("example.com", "*example.com")).toBe(false);
    expect(matchesAllowedHost("a.b.com", "a.*.com")).toBe(false);
    expect(matchesAllowedHost("example.com", "")).toBe(false);
    expect(isHostAllowedByAllowedHosts("example.com", [])).toBe(false);
    expect(parseHostPattern("https://example.com")).toBeNull();
    expect(normalizeHostname("bad host")).toBeNull();
    expect(() => normalizeAllowedHostPattern("https://example.com")).toThrow(TypeError);
  });

  it("validates allowed_hosts entries strictly on create/update", () => {
    expect(validateAllowedHostEntry("example.com", "allowed_hosts[0]")).toBeNull();
    expect(validateAllowedHostEntry("api.example.com", "allowed_hosts[0]")).toBeNull();
    expect(validateAllowedHostEntry("*.example.com", "allowed_hosts[0]")).toBeNull();
    expect(validateAllowedHostEntry("*.sub.example.com", "allowed_hosts[0]")).toBeNull();
    expect(validateAllowedHostEntry("EXAMPLE.COM.", "allowed_hosts[0]")).toBeNull();

    const invalid = [
      "",
      "https://example.com",
      "http://example.com",
      "example.com:443",
      "example.com/path",
      "example.com?a=1",
      "example.com#hash",
      "user@example.com",
      "*",
      "*.",
      "*.com",
      "*example.com",
      "a.*.example.com",
      "*.*.example.com",
      "127.0.0.1",
      "10.0.0.1",
      "[::1]",
      "::1",
      "localhost",
      "singlelabel",
      " example.com",
      "bücher.de",
      "bad..example.com",
      "-bad.example.com",
    ];
    for (const entry of invalid) {
      const err = validateAllowedHostEntry(entry, "config.networking.allowed_hosts[0]");
      expect(err, `expected "${entry}" to be rejected`).not.toBeNull();
      expect(err).toContain("config.networking.allowed_hosts[0]");
    }
  });

  it("detects IPv4, IPv6, CIDR, and decimal/shorthand IP literals", () => {
    expect(isIpLiteral("127.0.0.1")).toBe(true);
    expect(isIpLiteral("10.0.0.1/24")).toBe(true);
    expect(isIpLiteral("[::1]")).toBe(true);
    expect(isIpLiteral("2001:db8::1")).toBe(true);
    expect(isIpLiteral("2130706433")).toBe(true);
    expect(isIpLiteral("example.com")).toBe(false);
  });

  it("enforces allow_package_managers=true whenever packages are non-empty under limited networking", () => {
    const blocked = makeEnv(
      { type: "limited", allowedHosts: ["pypi.org", "registry.npmjs.org"], allowPackageManagers: false },
      { pip: ["numpy"] },
    );
    expect(validateEnvironmentNetworking(blocked.config)).toMatch(/allow_package_managers/);

    const allowed = makeEnv(
      { type: "limited", allowedHosts: [], allowPackageManagers: true },
      { pip: ["numpy"] },
    );
    expect(validateEnvironmentNetworking(allowed.config)).toBeNull();

    const noPackages = makeEnv({ type: "limited", allowedHosts: [], allowPackageManagers: false });
    expect(validateEnvironmentNetworking(noPackages.config)).toBeNull();

    const unrestricted = makeEnv({ type: "unrestricted" }, { npm: ["lodash"] });
    expect(validateEnvironmentNetworking(unrestricted.config)).toBeNull();
  });

  it("evaluates MCP server host allowance under limited networking", () => {
    expect(
      isMcpServerHostAllowed("https://mcp.example.com/sse", {
        type: "limited",
        allowed_hosts: ["mcp.example.com"],
        allow_mcp_servers: false,
      }).allowed,
    ).toBe(true);
    expect(
      isMcpServerHostAllowed("https://sub.mcp.example.com/sse", {
        type: "limited",
        allowed_hosts: ["mcp.example.com"],
        allow_mcp_servers: false,
      }),
    ).toMatchObject({ allowed: false, reason: "host_not_allowed", host: "sub.mcp.example.com" });
    expect(
      isMcpServerHostAllowed("https://other.org/mcp", {
        type: "limited",
        allowed_hosts: [],
        allow_mcp_servers: true,
      }).allowed,
    ).toBe(true);
    expect(
      isMcpServerHostAllowed("not-a-url", { type: "limited", allowed_hosts: ["*"] }),
    ).toMatchObject({ allowed: false, reason: "invalid_url" });
  });
});

describe("Web tool allowed_domains / blocked_domains validation (#296)", () => {
  it("accepts valid domains (and path suffixes for web_search only)", () => {
    expect(
      validateWebDomainEntry("example.com", {
        toolName: "web_fetch",
        fieldName: "allowed_domains",
        index: 0,
        allowPathSuffix: false,
      }).ok,
    ).toBe(true);
    expect(
      validateWebDomainEntry("docs.example.com/en/api", {
        toolName: "web_search",
        fieldName: "allowed_domains",
        index: 0,
        allowPathSuffix: true,
      }).ok,
    ).toBe(true);
    const fetchPath = validateWebDomainEntry("docs.example.com/en/api", {
      toolName: "web_fetch",
      fieldName: "allowed_domains",
      index: 2,
      allowPathSuffix: false,
    });
    expect(fetchPath.ok).toBe(false);
    if (!fetchPath.ok) {
      expect(fetchPath.message).toContain("web_fetch.allowed_domains[2]");
    }
  });

  it("rejects all CMA-forbidden domain formats with field name and index", () => {
    const rejected = [
      "",
      "a".repeat(WEB_DOMAIN_ENTRY_MAX_LENGTH + 1),
      "https://example.com",
      "http://example.com",
      "example.com:443",
      "*.example.com",
      "127.0.0.1",
      "8.8.8.8",
      "[::1]",
      "::1",
      "localhost",
      "api.localhost",
      "printer.local",
      "service.internal",
      "host.localdomain",
      "test.invalid",
      "com",
      "org",
      "co.uk",
      "com.cn",
      "com.au",
      "co.jp",
      "bücher.de",
      "example.com ",
      "example.com?q=1",
      "example.com#frag",
      ".example.com",
      "example.com.",
      "a..example.com",
      "example.com/docs/../admin",
    ];
    for (const entry of rejected) {
      const res = validateWebDomainEntry(entry, {
        toolName: "web_search",
        fieldName: "blocked_domains",
        index: 3,
        allowPathSuffix: true,
      });
      expect(res.ok, `expected "${entry}" to be rejected`).toBe(false);
      if (!res.ok) {
        expect(res.message).toContain("web_search.blocked_domains[3]");
      }
    }
  });

  it("enforces mutual exclusivity, 1..64 count, non-empty array, and case-insensitive uniqueness", () => {
    expect(
      validateWebDomainList([], {
        toolName: "web_fetch",
        fieldName: "allowed_domains",
        allowPathSuffix: false,
      }),
    ).toMatch(/web_fetch\.allowed_domains/);

    const tooMany = Array.from(
      { length: WEB_DOMAIN_LIST_MAX_ENTRIES + 1 },
      (_, i) => `d${i}.example.com`,
    );
    expect(
      validateWebDomainList(tooMany, {
        toolName: "web_fetch",
        fieldName: "allowed_domains",
        allowPathSuffix: false,
      }),
    ).toMatch(/at most 64/);

    expect(
      validateWebDomainList(["Example.com", "example.com"], {
        toolName: "web_search",
        fieldName: "allowed_domains",
        allowPathSuffix: true,
      }),
    ).toMatch(/web_search\.allowed_domains\[1\].*duplicates/);

    expect(
      validateAgentWebToolDomainConfigs([
        {
          type: "agent_toolset_20260401",
          configs: [
            {
              name: "web_fetch",
              allowedDomains: ["example.com"],
              blockedDomains: ["other.org"],
            },
          ],
        },
      ]),
    ).toMatch(/cannot specify both allowed_domains and blocked_domains/);

    // Explicit null is accepted as unrestricted
    expect(
      validateAgentWebToolDomainConfigs([
        {
          type: "agent_toolset_20260401",
          configs: [
            { name: "web_fetch", allowedDomains: null, blockedDomains: null },
            { name: "web_search", allowedDomains: null, blockedDomains: ["evil.org"] },
          ],
        },
      ]),
    ).toBeNull();
  });

  it("matches domains + subdomains and boundary-safe path prefixes for web_search", () => {
    expect(
      matchesWebDomainEntry(new URL("https://example.com/"), "example.com", {
        allowPathSuffix: false,
      }),
    ).toBe(true);
    expect(
      matchesWebDomainEntry(new URL("https://sub.example.com/x"), "example.com", {
        allowPathSuffix: false,
      }),
    ).toBe(true);
    expect(
      matchesWebDomainEntry(new URL("https://notexample.com/"), "example.com", {
        allowPathSuffix: false,
      }),
    ).toBe(false);

    expect(
      matchesWebDomainEntry(new URL("https://example.com/docs"), "example.com/docs", {
        allowPathSuffix: true,
      }),
    ).toBe(true);
    expect(
      matchesWebDomainEntry(new URL("https://sub.example.com/docs/api"), "example.com/docs", {
        allowPathSuffix: true,
      }),
    ).toBe(true);
    expect(
      matchesWebDomainEntry(new URL("https://example.com/docs-evil"), "example.com/docs", {
        allowPathSuffix: true,
      }),
    ).toBe(false);
    expect(
      matchesWebDomainEntry(new URL("https://example.com/other"), "example.com/docs", {
        allowPathSuffix: true,
      }),
    ).toBe(false);
  });

  it("evaluates exact set containment of tool allowed_domains within environment allowed_hosts", () => {
    // Bare allowed_hosts misses subdomains
    expect(
      isWebDomainCoveredByAllowedHosts("example.com", ["example.com"], {
        allowPathSuffix: false,
      }),
    ).toMatchObject({ covered: false, missing: "subdomains" });

    // Wildcard *.example.com misses apex example.com
    expect(
      isWebDomainCoveredByAllowedHosts("example.com", ["*.example.com"], {
        allowPathSuffix: false,
      }),
    ).toMatchObject({ covered: false, missing: "apex" });

    // Both apex + wildcard cover example.com and all its subdomains
    expect(
      isWebDomainCoveredByAllowedHosts("example.com", ["example.com", "*.example.com"], {
        allowPathSuffix: false,
      }),
    ).toMatchObject({ covered: true });

    // *.example.com alone covers docs.example.com AND *.docs.example.com!
    expect(
      isWebDomainCoveredByAllowedHosts("docs.example.com", ["*.example.com"], {
        allowPathSuffix: false,
      }),
    ).toMatchObject({ covered: true });

    // Path suffix on web_search still checked by host
    expect(
      isWebDomainCoveredByAllowedHosts("docs.example.com/api", ["*.example.com"], {
        allowPathSuffix: true,
      }),
    ).toMatchObject({ covered: true });
    expect(
      isWebDomainCoveredByAllowedHosts("example.com/api", ["*.example.com"], {
        allowPathSuffix: true,
      }),
    ).toMatchObject({ covered: false, missing: "apex" });
  });

  it("validates session agent + predefined subagents against limited environment", () => {
    const limitedEnv = makeEnv({
      type: "limited",
      allowedHosts: ["*.example.com"],
      allowMcpServers: false,
    });

    // Primary agent MCP disallowed
    const badMcpAgent = makeSessionAgent({
      mcpServers: [{ type: "url", name: "gh", url: "https://api.github.com/mcp" }],
    });
    expect(validateSessionAgentNetworking(badMcpAgent, limitedEnv)).toMatch(
      /MCP server "gh".*api\.github\.com/,
    );

    // Predefined subagent MCP disallowed
    const badSubMcpAgent = makeSessionAgent({
      multiagent: {
        type: "multiagent_20261001",
        advisor: { type: "disabled" },
        workflows: { type: "disabled" },
        subagents: {
          type: "enabled",
          inlineAgents: { type: "disabled" },
          predefinedAgents: [
            {
              ...makeSessionAgent({
                id: "agent_sub",
                mcpServers: [{ type: "url", name: "sub_mcp", url: "https://other.org/mcp" }],
              }),
              type: "agent",
            },
          ],
        },
      },
    });
    expect(validateSessionAgentNetworking(badSubMcpAgent, limitedEnv)).toMatch(
      /Subagent "agent_sub" MCP server "sub_mcp"/,
    );

    // Primary agent allowed_domains exceeds allowed_hosts
    const badDomainsAgent = makeSessionAgent({
      tools: [
        {
          type: "agent_toolset_20260401",
          defaultConfig: { enabled: true, permissionPolicy: defaultPerm },
          configs: [
            {
              name: "web_fetch",
              type: "web_fetch",
              enabled: true,
              permissionPolicy: defaultPerm,
              allowedDomains: ["example.com"],
            },
          ],
        },
      ],
    });
    expect(validateSessionAgentNetworking(badDomainsAgent, limitedEnv)).toMatch(
      /web_fetch\.allowed_domains\[0\].*apex/,
    );

    // Narrowed subdomain + MCP host within allowed_hosts succeeds
    const goodAgent = makeSessionAgent({
      mcpServers: [{ type: "url", name: "mcp", url: "https://mcp.example.com/rpc" }],
      tools: [
        {
          type: "agent_toolset_20260401",
          defaultConfig: { enabled: true, permissionPolicy: defaultPerm },
          configs: [
            {
              name: "web_search",
              type: "web_search",
              enabled: true,
              permissionPolicy: defaultPerm,
              allowedDomains: ["docs.example.com/v1"],
            },
          ],
        },
      ],
    });
    expect(validateSessionAgentNetworking(goodAgent, limitedEnv)).toBeNull();

    // Unrestricted & self-hosted environments impose no host limits
    expect(validateSessionAgentNetworking(badDomainsAgent, makeEnv({ type: "unrestricted" }))).toBeNull();
    expect(validateSessionAgentNetworking(badDomainsAgent, makeEnv("self_hosted"))).toBeNull();
  });

  it("evaluates combined environment + tool policy via evaluateWebToolUrlPolicy", () => {
    const decision = evaluateWebToolUrlPolicy("https://docs.example.com/guide", {
      toolName: "web_fetch",
      networking: { type: "limited", allowed_hosts: ["*.example.com"] },
      allowedDomains: ["docs.example.com"],
      allowPathSuffix: false,
    });
    expect(decision.allowed).toBe(true);

    const blockedByTool = evaluateWebToolUrlPolicy("https://blog.example.com/post", {
      toolName: "web_fetch",
      networking: { type: "limited", allowed_hosts: ["*.example.com"] },
      allowedDomains: ["docs.example.com"],
      allowPathSuffix: false,
    });
    expect(blockedByTool).toMatchObject({ allowed: false, code: "url_not_allowed" });
  });

  it("combines multi-agent policies (intersect allowed_domains, union blocked_domains)", () => {
    expect(
      intersectWebDomainLists(["example.com", "other.org"], ["docs.example.com", "third.net"], {
        allowPathSuffix: false,
      }),
    ).toEqual(["docs.example.com"]);

    expect(
      intersectWebDomainLists(["example.com/docs"], ["sub.example.com/docs/v2"], {
        allowPathSuffix: true,
      }),
    ).toEqual(["sub.example.com/docs/v2"]);

    expect(
      intersectWebDomainLists(["a.com"], ["b.com"], { allowPathSuffix: false }),
    ).toEqual([]);

    expect(
      unionWebDomainLists(["bad.com", "Evil.org"], ["evil.org", "spam.net"], {
        allowPathSuffix: false,
      }),
    ).toEqual(["bad.com", "evil.org", "spam.net"]);

    const combined = combineWebToolDomainPolicies(
      { allowedDomains: ["example.com"], blockedDomains: ["a.example.com"] },
      { allowedDomains: ["docs.example.com"], blockedDomains: ["b.example.com"] },
      { allowPathSuffix: false },
    );
    expect(combined).toEqual({
      allowedDomains: ["docs.example.com"],
      blockedDomains: ["a.example.com", "b.example.com"],
    });

    // Narrow domain tools synthesizes entry when parent restricts and child omits explicit config
    const parentTools: AgentTool[] = [
      {
        type: "agent_toolset_20260401",
        defaultConfig: { enabled: true, permissionPolicy: defaultPerm },
        configs: [
          {
            name: "web_fetch",
            type: "web_fetch",
            enabled: true,
            permissionPolicy: defaultPerm,
            allowedDomains: ["example.com"],
          },
        ],
      },
    ];
    const childTools: AgentTool[] = [
      {
        type: "agent_toolset_20260401",
        defaultConfig: { enabled: true, permissionPolicy: defaultPerm },
        configs: [],
      },
    ];
    const narrowedDomain = narrowSubagentDomainTools(parentTools, childTools);
    expect(narrowedDomain[0]).toMatchObject({
      type: "agent_toolset_20260401",
      configs: [{ name: "web_fetch", allowedDomains: ["example.com"] }],
    });

    const narrowedRuntime = narrowSubagentRuntimeTools(
      [{ type: "agent_toolset_20260401", configs: [{ name: "web_search", blocked_domains: ["a.com"] }] }],
      [{ type: "agent_toolset_20260401", configs: [{ name: "web_search", blocked_domains: ["b.com"] }] }],
    );
    expect(narrowedRuntime[0]).toMatchObject({
      type: "agent_toolset_20260401",
      configs: [{ name: "web_search", blocked_domains: ["a.com", "b.com"] }],
    });
  });
});
