import { describe, expect, it } from "vitest";
import type { AgentStore } from "@open-managed-agents/agent-store";
import type { EnvironmentStore, StoredEnvironment } from "@open-managed-agents/environment-store";
import type { SessionStore, StoredSession } from "@open-managed-agents/session-store";
import {
  admitAllSessionCreates,
  AgentsApplicationService,
  EnvironmentsApplicationService,
  SessionsApplicationService,
} from "../src/index";
import type { Agent } from "@open-managed-agents/managed-agents-ports/domain/agent";
import type { Environment } from "@open-managed-agents/managed-agents-ports/domain/environment";
import type { Session } from "@open-managed-agents/managed-agents-ports/domain/session";

class InMemoryEnvironmentStore implements EnvironmentStore {
  readonly records = new Map<string, StoredEnvironment>();

  async insert(input: { workspaceId: string; environment: Environment }): Promise<StoredEnvironment> {
    const record = { environment: structuredClone(input.environment), revision: 1 };
    this.records.set(`${input.workspaceId}:${input.environment.id}`, record);
    return structuredClone(record);
  }
  async find(input: { workspaceId: string; environmentId: string }): Promise<StoredEnvironment | null> {
    const rec = this.records.get(`${input.workspaceId}:${input.environmentId}`);
    return rec ? structuredClone(rec) : null;
  }
  async replace(input: {
    workspaceId: string;
    environmentId: string;
    expectedRevision: number;
    next: Environment;
  }) {
    const key = `${input.workspaceId}:${input.environmentId}`;
    const cur = this.records.get(key);
    if (!cur) return { type: "not_found" as const };
    if (cur.revision !== input.expectedRevision) {
      return { type: "revision_conflict" as const, actualRevision: cur.revision };
    }
    const next = { environment: structuredClone(input.next), revision: cur.revision + 1 };
    this.records.set(key, next);
    return { type: "replaced" as const, record: structuredClone(next) };
  }
  async archive(input: { workspaceId: string; environmentId: string; archivedAt: string }) {
    const key = `${input.workspaceId}:${input.environmentId}`;
    const cur = this.records.get(key);
    if (!cur) return { type: "not_found" as const };
    const next = {
      environment: { ...cur.environment, archivedAt: input.archivedAt, updatedAt: input.archivedAt },
      revision: cur.revision + 1,
    };
    this.records.set(key, next);
    return { type: "archived" as const, record: structuredClone(next) };
  }
  async delete(input: { workspaceId: string; environmentId: string }) {
    const deleted = this.records.delete(`${input.workspaceId}:${input.environmentId}`);
    return deleted ? { type: "deleted" as const } : { type: "not_found" as const };
  }
  async list(input: { workspaceId: string; limit: number; includeArchived: boolean }) {
    return [...this.records.entries()]
      .filter(([k]) => k.startsWith(`${input.workspaceId}:`))
      .map(([, v]) => structuredClone(v))
      .filter((r) => input.includeArchived || r.environment.archivedAt === null)
      .slice(0, input.limit);
  }
}

class InMemoryAgentStore implements AgentStore {
  readonly current = new Map<string, Agent>();
  readonly versions = new Map<string, Agent>();

  async insert(input: { workspaceId: string; agent: Agent }): Promise<Agent> {
    const copy = structuredClone(input.agent);
    this.current.set(`${input.workspaceId}:${copy.id}`, copy);
    this.versions.set(`${input.workspaceId}:${copy.id}:${copy.version}`, copy);
    return structuredClone(copy);
  }
  async findCurrent(input: { workspaceId: string; agentId: string }): Promise<Agent | null> {
    const hit = this.current.get(`${input.workspaceId}:${input.agentId}`);
    return hit ? structuredClone(hit) : null;
  }
  async findVersion(input: { workspaceId: string; agentId: string; version: number }): Promise<Agent | null> {
    const hit = this.versions.get(`${input.workspaceId}:${input.agentId}:${input.version}`);
    return hit ? structuredClone(hit) : null;
  }
  async replaceCurrent(input: { workspaceId: string; agentId: string; expectedVersion: number; next: Agent }) {
    const key = `${input.workspaceId}:${input.agentId}`;
    const cur = this.current.get(key);
    if (!cur) return { type: "not_found" as const };
    if (cur.version !== input.expectedVersion) {
      return { type: "version_conflict" as const, actualVersion: cur.version };
    }
    const copy = structuredClone(input.next);
    this.current.set(key, copy);
    this.versions.set(`${key}:${copy.version}`, copy);
    return { type: "replaced" as const, agent: structuredClone(copy) };
  }
  async archiveCurrent(input: { workspaceId: string; agentId: string; archivedAt: string }) {
    const key = `${input.workspaceId}:${input.agentId}`;
    const cur = this.current.get(key);
    if (!cur) return { type: "not_found" as const };
    const archived = { ...cur, archivedAt: input.archivedAt, updatedAt: input.archivedAt };
    this.current.set(key, archived);
    return { type: "archived" as const, agent: structuredClone(archived) };
  }
  async listCurrent(input: { workspaceId: string; limit: number; includeArchived: boolean }) {
    return [...this.current.entries()]
      .filter(([k]) => k.startsWith(`${input.workspaceId}:`))
      .map(([, v]) => structuredClone(v))
      .filter((a) => input.includeArchived || a.archivedAt === null)
      .slice(0, input.limit);
  }
  async listVersions(input: { workspaceId: string; agentId: string; limit: number }) {
    return [...this.versions.entries()]
      .filter(([k]) => k.startsWith(`${input.workspaceId}:${input.agentId}:`))
      .map(([, v]) => structuredClone(v))
      .slice(0, input.limit);
  }
  async countCurrent(input: { workspaceId: string; includeArchived: boolean }) {
    return [...this.current.entries()]
      .filter(([k]) => k.startsWith(`${input.workspaceId}:`))
      .filter(([, v]) => input.includeArchived || v.archivedAt === null)
      .length;
  }
  async deleteCurrent(input: { workspaceId: string; agentId: string }) {
    const key = `${input.workspaceId}:${input.agentId}`;
    if (!this.current.delete(key)) return { type: "not_found" as const };
    for (const versionKey of [...this.versions.keys()]) {
      if (versionKey.startsWith(`${key}:`)) this.versions.delete(versionKey);
    }
    return { type: "deleted" as const };
  }
}

class InMemorySessionStore implements SessionStore {
  readonly records = new Map<string, StoredSession>();

  async insert(input: { workspaceId: string; session: Session }) {
    const rec = { session: structuredClone(input.session), revision: 1 };
    this.records.set(`${input.workspaceId}:${input.session.id}`, rec);
    return structuredClone(rec);
  }
  async findCurrent(input: { workspaceId: string; sessionId: string }) {
    const rec = this.records.get(`${input.workspaceId}:${input.sessionId}`);
    return rec ? structuredClone(rec) : null;
  }
  async replaceCurrent(input: {
    workspaceId: string;
    sessionId: string;
    expectedRevision: number;
    next: Session;
  }) {
    const key = `${input.workspaceId}:${input.sessionId}`;
    const cur = this.records.get(key);
    if (!cur) return { type: "not_found" as const };
    if (cur.revision !== input.expectedRevision) {
      return { type: "revision_conflict" as const, actualRevision: cur.revision };
    }
    const next = { session: structuredClone(input.next), revision: cur.revision + 1 };
    this.records.set(key, next);
    return { type: "replaced" as const, record: structuredClone(next) };
  }
  async archiveCurrent() {
    return { type: "not_found" as const };
  }
  async deleteCurrent() {
    return { type: "not_found" as const };
  }
  async listCurrent() {
    return [];
  }
}

function makeSuite() {
  const workspaceId = "ws_1";
  const envStore = new InMemoryEnvironmentStore();
  const agentStore = new InMemoryAgentStore();
  const sessionStore = new InMemorySessionStore();
  let seq = 0;
  const clock = { now: () => new Date("2026-10-10T10:00:00.000Z") };

  const environments = new EnvironmentsApplicationService({
    workspaceId,
    store: envStore,
    clock,
    ids: { nextEnvironmentId: () => `env_${++seq}` },
  });
  const agents = new AgentsApplicationService({
    workspaceId,
    store: agentStore,
    clock,
    ids: { nextAgentId: () => `agent_${++seq}` },
  });
  const sessions = new SessionsApplicationService({
    workspaceId,
    store: sessionStore,
    agents: {
      findCurrent: (q) => agentStore.findCurrent(q),
      findVersion: (q) => agentStore.findVersion(q),
    },
    environments: {
      find: async (q) => (await envStore.find(q))?.environment ?? null,
    },
    resources: {
      resolve: async () => ({ type: "resolved", resources: [], secrets: [] }),
    },
    lifecycle: {
      sessionStarted: async () => undefined,
      sessionStopped: async () => undefined,
    },
    admission: admitAllSessionCreates,
    clock,
    ids: { nextSessionId: () => `sess_${++seq}` },
  });

  return { workspaceId, envStore, agentStore, sessionStore, environments, agents, sessions };
}

describe("Environment networking validation (#294)", () => {
  it("rejects scheme, port, path, and invalid wildcards in allowed_hosts on create and update", async () => {
    const { environments } = makeSuite();

    for (const badHost of [
      "https://example.com",
      "example.com:443",
      "example.com/foo",
      "*",
      "*example.com",
      "a.*.example.com",
      "127.0.0.1",
    ]) {
      const res = await environments.createEnvironment({
        name: "bad",
        config: {
          type: "cloud",
          networking: { type: "limited", allowedHosts: [badHost] },
        },
      });
      expect(res, `host=${badHost}`).toMatchObject({ type: "invalid_request" });
    }

    const ok = await environments.createEnvironment({
      name: "good",
      config: {
        type: "cloud",
        networking: { type: "limited", allowedHosts: ["example.com", "*.example.com"] },
      },
    });
    expect(ok.type).toBe("created");
    if (ok.type !== "created") return;

    const badUpdate = await environments.updateEnvironment({
      environmentId: ok.environment.id,
      config: {
        type: "cloud",
        networking: { type: "limited", allowedHosts: ["https://example.com"] },
      },
    });
    expect(badUpdate).toMatchObject({ type: "invalid_request" });
  });

  it("rejects limited environment with packages when allow_package_managers is false even if registry hosts are listed", async () => {
    const { environments } = makeSuite();

    const rejected = await environments.createEnvironment({
      name: "pkg-fail",
      config: {
        type: "cloud",
        networking: {
          type: "limited",
          allowedHosts: ["pypi.org", "files.pythonhosted.org"],
          allowPackageManagers: false,
        },
        packages: { pip: ["numpy"] },
      },
    });
    expect(rejected).toMatchObject({ type: "invalid_request" });

    const accepted = await environments.createEnvironment({
      name: "pkg-ok",
      config: {
        type: "cloud",
        networking: {
          type: "limited",
          allowedHosts: [],
          allowPackageManagers: true,
        },
        packages: { pip: ["numpy"] },
      },
    });
    expect(accepted.type).toBe("created");
  });

  it("preserves read, list, and non-config updates for already-stored legacy environments", async () => {
    const { workspaceId, envStore, environments } = makeSuite();
    await envStore.insert({
      workspaceId,
      environment: {
        id: "env_legacy",
        archivedAt: null,
        createdAt: "2025-01-01T00:00:00.000Z",
        updatedAt: "2025-01-01T00:00:00.000Z",
        description: "legacy",
        metadata: {},
        name: "legacy-env",
        config: {
          type: "cloud",
          networking: {
            type: "limited",
            allowedHosts: ["https://legacy.example.com"],
            allowMcpServers: false,
            allowPackageManagers: false,
          },
          packages: { apt: ["curl"], cargo: [], gem: [], go: [], npm: [], pip: [] },
        },
      },
    });

    const retrieved = await environments.retrieveEnvironment({ environmentId: "env_legacy" });
    expect(retrieved.type).toBe("found");

    const listed = await environments.listEnvironments({});
    expect(listed.type).toBe("page");
    if (listed.type === "page") {
      expect(listed.page.environments.map((e) => e.id)).toContain("env_legacy");
    }

    // Metadata/name update without touching config still succeeds
    const renamed = await environments.updateEnvironment({
      environmentId: "env_legacy",
      name: "legacy-renamed",
    });
    expect(renamed).toMatchObject({ type: "updated", environment: { name: "legacy-renamed" } });
  });
});

describe("Agent web tool domain validation (#296)", () => {
  it("validates allowed_domains / blocked_domains on create and update, and allows null", async () => {
    const { agents } = makeSuite();

    const both = await agents.createAgent({
      name: "both",
      model: "claude-sonnet-4-6",
      tools: [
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
      ],
    });
    expect(both).toMatchObject({ type: "invalid_request" });

    const empty = await agents.createAgent({
      name: "empty",
      model: "claude-sonnet-4-6",
      tools: [
        {
          type: "agent_toolset_20260401",
          configs: [{ name: "web_search", allowedDomains: [] }],
        },
      ],
    });
    expect(empty).toMatchObject({ type: "invalid_request" });

    const pathInFetch = await agents.createAgent({
      name: "fetch-path",
      model: "claude-sonnet-4-6",
      tools: [
        {
          type: "agent_toolset_20260401",
          configs: [{ name: "web_fetch", allowedDomains: ["example.com/docs"] }],
        },
      ],
    });
    expect(pathInFetch).toMatchObject({ type: "invalid_request" });

    // Null clears / leaves unrestricted; web_search allows path suffix
    const valid = await agents.createAgent({
      name: "valid",
      model: "claude-sonnet-4-6",
      tools: [
        {
          type: "agent_toolset_20260401",
          configs: [
            { name: "web_fetch", allowedDomains: null, blockedDomains: null },
            { name: "web_search", allowedDomains: ["docs.example.com/api"] },
          ],
        },
      ],
    });
    expect(valid.type).toBe("created");
    if (valid.type !== "created") return;

    const badUpdate = await agents.updateAgent({
      agentId: valid.agent.id,
      tools: [
        {
          type: "agent_toolset_20260401",
          configs: [{ name: "web_search", blockedDomains: ["localhost"] }],
        },
      ],
    });
    expect(badUpdate).toMatchObject({ type: "invalid_request" });
  });

  it("preserves read, list, and non-tools updates for legacy stored agents", async () => {
    const { workspaceId, agentStore, agents } = makeSuite();
    await agentStore.insert({
      workspaceId,
      agent: {
        id: "agent_legacy",
        version: 1,
        archivedAt: null,
        createdAt: "2025-01-01T00:00:00.000Z",
        updatedAt: "2025-01-01T00:00:00.000Z",
        description: null,
        mcpServers: [],
        metadata: {},
        model: { id: "claude-sonnet-4-6" },
        multiagent: null,
        name: "legacy-agent",
        skills: [],
        system: "old",
        tools: [
          {
            type: "agent_toolset_20260401",
            defaultConfig: { enabled: true, permissionPolicy: { type: "always_allow" } },
            configs: [
              {
                name: "web_fetch",
                type: "web_fetch",
                enabled: true,
                permissionPolicy: { type: "always_allow" },
                allowedDomains: ["https://legacy.example.com"],
                blockedDomains: ["bad.example.com"],
              },
            ],
          },
        ],
      },
    });

    expect((await agents.retrieveAgent({ agentId: "agent_legacy" })).type).toBe("found");
    const updated = await agents.updateAgent({
      agentId: "agent_legacy",
      system: "updated prompt without touching tools",
    });
    expect(updated).toMatchObject({ type: "updated", agent: { system: "updated prompt without touching tools" } });
  });
});

describe("Session create & update networking checks (#294 & #296)", () => {
  it("enforces allow_mcp_servers=false against allowed_hosts for primary and predefined subagents", async () => {
    const { environments, agents, sessions } = makeSuite();

    const envRes = await environments.createEnvironment({
      name: "limited-no-mcp",
      config: {
        type: "cloud",
        networking: {
          type: "limited",
          allowedHosts: ["allowed.mcp.example.com"],
          allowMcpServers: false,
        },
      },
    });
    if (envRes.type !== "created") throw new Error("expected env");

    const envAllowMcp = await environments.createEnvironment({
      name: "limited-allow-mcp",
      config: {
        type: "cloud",
        networking: {
          type: "limited",
          allowedHosts: [],
          allowMcpServers: true,
        },
      },
    });
    if (envAllowMcp.type !== "created") throw new Error("expected env");

    const blockedMcpAgent = await agents.createAgent({
      name: "blocked-mcp",
      model: "claude-sonnet-4-6",
      mcpServers: [{ type: "url", name: "ext", url: "https://other.example.org/mcp" }],
      tools: [{ type: "mcp_toolset", mcpServerName: "ext" }],
    });
    if (blockedMcpAgent.type !== "created") throw new Error("expected agent");

    const allowedMcpAgent = await agents.createAgent({
      name: "allowed-mcp",
      model: "claude-sonnet-4-6",
      mcpServers: [{ type: "url", name: "ok", url: "https://allowed.mcp.example.com/mcp" }],
      tools: [{ type: "mcp_toolset", mcpServerName: "ok" }],
    });
    if (allowedMcpAgent.type !== "created") throw new Error("expected agent");

    // 400 when MCP host is not in allowed_hosts and allow_mcp_servers is false
    expect(
      await sessions.createSession({
        agent: { type: "latest", agentId: blockedMcpAgent.agent.id },
        environmentId: envRes.environment.id,
      }),
    ).toMatchObject({ type: "invalid_request" });

    // Allowed when MCP host IS in allowed_hosts
    expect(
      await sessions.createSession({
        agent: { type: "latest", agentId: allowedMcpAgent.agent.id },
        environmentId: envRes.environment.id,
      }),
    ).toMatchObject({ type: "created" });

    // Allowed when allow_mcp_servers is true
    expect(
      await sessions.createSession({
        agent: { type: "latest", agentId: blockedMcpAgent.agent.id },
        environmentId: envAllowMcp.environment.id,
      }),
    ).toMatchObject({ type: "created" });

    // Predefined subagent with disallowed MCP host is also rejected
    const parentWithBadSub = await agents.createAgent({
      name: "parent",
      model: "claude-sonnet-4-6",
      multiagent: {
        type: "multiagent_20261001",
        advisor: { type: "disabled" },
        workflows: { type: "disabled" },
        subagents: {
          type: "enabled",
          inlineAgents: { type: "disabled" },
          predefinedAgents: [
            { type: "agent", agentId: blockedMcpAgent.agent.id, version: blockedMcpAgent.agent.version },
          ],
        },
      },
    });
    if (parentWithBadSub.type !== "created") throw new Error("expected parent");

    expect(
      await sessions.createSession({
        agent: { type: "latest", agentId: parentWithBadSub.agent.id },
        environmentId: envRes.environment.id,
      }),
    ).toMatchObject({ type: "invalid_request" });
  });

  it("enforces web_fetch/web_search allowed_domains narrowing on session create and update", async () => {
    const { workspaceId, sessionStore, environments, agents, sessions } = makeSuite();

    const envBareOnly = await environments.createEnvironment({
      name: "bare-only",
      config: {
        type: "cloud",
        networking: { type: "limited", allowedHosts: ["example.com"] },
      },
    });
    const envWildcardOnly = await environments.createEnvironment({
      name: "wildcard-only",
      config: {
        type: "cloud",
        networking: { type: "limited", allowedHosts: ["*.example.com"] },
      },
    });
    const envBoth = await environments.createEnvironment({
      name: "both",
      config: {
        type: "cloud",
        networking: { type: "limited", allowedHosts: ["example.com", "*.example.com"] },
      },
    });
    if (
      envBareOnly.type !== "created" ||
      envWildcardOnly.type !== "created" ||
      envBoth.type !== "created"
    ) {
      throw new Error("expected envs");
    }

    const apexAgent = await agents.createAgent({
      name: "apex-agent",
      model: "claude-sonnet-4-6",
      tools: [
        {
          type: "agent_toolset_20260401",
          configs: [{ name: "web_fetch", allowedDomains: ["example.com"] }],
        },
      ],
    });
    const subAgent = await agents.createAgent({
      name: "sub-agent",
      model: "claude-sonnet-4-6",
      tools: [
        {
          type: "agent_toolset_20260401",
          configs: [{ name: "web_search", allowedDomains: ["docs.example.com/api"] }],
        },
      ],
    });
    if (apexAgent.type !== "created" || subAgent.type !== "created") {
      throw new Error("expected agents");
    }

    // example.com tool domain covers subdomains -> rejected by bare ["example.com"]
    expect(
      await sessions.createSession({
        agent: { type: "latest", agentId: apexAgent.agent.id },
        environmentId: envBareOnly.environment.id,
      }),
    ).toMatchObject({ type: "invalid_request" });

    // example.com tool domain covers apex -> rejected by ["*.example.com"]
    expect(
      await sessions.createSession({
        agent: { type: "latest", agentId: apexAgent.agent.id },
        environmentId: envWildcardOnly.environment.id,
      }),
    ).toMatchObject({ type: "invalid_request" });

    // example.com accepted when both ["example.com", "*.example.com"] are allowed
    const createdApex = await sessions.createSession({
      agent: { type: "latest", agentId: apexAgent.agent.id },
      environmentId: envBoth.environment.id,
    });
    expect(createdApex.type).toBe("created");

    // docs.example.com/api accepted by ["*.example.com"]
    const createdSub = await sessions.createSession({
      agent: { type: "latest", agentId: subAgent.agent.id },
      environmentId: envWildcardOnly.environment.id,
    });
    expect(createdSub.type).toBe("created");
    if (createdSub.type !== "created") return;

    // Session update to idle then update tools exceeding allowed_hosts -> 400
    const stored = sessionStore.records.get(`${workspaceId}:${createdSub.session.id}`)!;
    stored.session.status = "idle";
    const badUpdate = await sessions.updateSession({
      sessionId: createdSub.session.id,
      agent: {
        tools: [
          {
            type: "agent_toolset_20260401",
            configs: [{ name: "web_fetch", allowedDomains: ["other.org"] }],
          },
        ],
      },
    });
    expect(badUpdate).toMatchObject({ type: "invalid_request" });

    // Session update with disallowed MCP server when allow_mcp_servers is false -> 400
    const badMcpUpdate = await sessions.updateSession({
      sessionId: createdSub.session.id,
      agent: {
        mcpServers: [{ type: "url", name: "bad", url: "https://other.org/mcp" }],
      },
    });
    expect(badMcpUpdate).toMatchObject({ type: "invalid_request" });

    // Session update with valid narrowed tool domains succeeds
    const goodUpdate = await sessions.updateSession({
      sessionId: createdSub.session.id,
      agent: {
        tools: [
          {
            type: "agent_toolset_20260401",
            configs: [{ name: "web_fetch", allowedDomains: ["api.example.com"] }],
          },
        ],
      },
    });
    expect(goodUpdate.type).toBe("updated");
  });
});
