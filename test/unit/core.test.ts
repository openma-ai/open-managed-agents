// @ts-nocheck
// eslint-disable-next-line @typescript-eslint/no-explicit-any
import { env, exports } from "cloudflare:workers";
import { describe, it, expect } from "vitest";
import { resolveModel } from "../../packages/agent-harness/src/provider";
import { evaluateOutcome } from "../../packages/agent-harness/src/outcome-evaluator";
import { outboundByHost } from "../../apps/agent/src/outbound";
import { registerHarness } from "../../packages/agent-harness/src/registry";
import type { Env } from "@open-managed-agents/shared";

// ============================================================
// Helpers
// ============================================================
const HEADERS = { "x-api-key": "test-key", "Content-Type": "application/json" };

function api(path: string, init?: RequestInit) {
  return exports.default.fetch(new Request(`http://localhost${path}`, init));
}

function post(path: string, body: Record<string, unknown>) {
  return api(path, {
    method: "POST",
    headers: HEADERS,
    body: JSON.stringify(body),
  });
}

async function createAgentAndEnv(overrides?: {
  agentBody?: Record<string, unknown>;
  envBody?: Record<string, unknown>;
}) {
  const agentRes = await post("/v1/agents", {
    name: "Core Test Agent",
    model: "claude-sonnet-4-6",
    ...overrides?.agentBody,
  });
  const agent = (await agentRes.json()) as any;

  const envRes = await post("/v1/oma/environments", {
    name: "core-test-env",
    config: { type: "cloud" },
    ...overrides?.envBody,
  });
  const environment = (await envRes.json()) as any;

  return { agent, environment };
}

async function createSession(
  agentId: string,
  environmentId: string,
  extra?: Record<string, unknown>
) {
  const sessRes = await post("/v1/oma/sessions", {
    agent: agentId,
    environment_id: environmentId,
    ...extra,
  });
  return (await sessRes.json()) as any;
}

// ============================================================
// 1. Provider — resolveModel
// ============================================================
describe("Provider", () => {
  it("resolves string model ID", () => {
    const model = resolveModel("claude-sonnet-4-6", "fake-key");
    expect(model).toBeTruthy();
    expect(model.modelId).toContain("claude-sonnet-4-6");
  });

  it("resolves object model with speed", () => {
    const model = resolveModel(
      { id: "claude-opus-4-6", speed: "fast" },
      "fake-key"
    );
    expect(model).toBeTruthy();
    expect(model.modelId).toContain("claude-opus-4-6");
  });

  it("strips provider prefix", () => {
    const model = resolveModel("anthropic/claude-sonnet-4-6", "fake-key");
    expect(model.modelId).toContain("claude-sonnet-4-6");
    expect(model.modelId).not.toContain("anthropic/");
  });

  it("accepts custom base URL", () => {
    const model = resolveModel(
      "claude-sonnet-4-6",
      "key",
      "https://custom.api.com/v1"
    );
    expect(model).toBeTruthy();
    expect(model.modelId).toContain("claude-sonnet-4-6");
  });

  it("works without base URL", () => {
    const model = resolveModel("claude-sonnet-4-6", "key");
    expect(model).toBeTruthy();
    expect(model.modelId).toContain("claude-sonnet-4-6");
  });

  it("handles deeply nested provider prefix", () => {
    const model = resolveModel("provider/sub/claude-sonnet-4-6", "key");
    expect(model.modelId).toContain("claude-sonnet-4-6");
    expect(model.modelId).not.toContain("provider");
  });
});

// ============================================================
// 2. Outbound Worker — outboundByHost
// ============================================================
describe("Outbound Worker", () => {
  // outboundByHost is a legacy no-op SDK stub (vault injection now runs via
  // OmaSandbox.outboundHandlers). Kept to verify its null return contract.
  function makeMockEnv(snapshots: Record<string, object | string | null>): Env {
    return {
      CONFIG_KV: {
        get: async (key: string) => {
          const v = snapshots[key];
          if (v === undefined || v === null) return null;
          return typeof v === "string" ? v : JSON.stringify(v);
        },
        list: async () => ({ keys: [] }),
        put: async () => {},
        delete: async () => {},
        getWithMetadata: async () => ({ value: null, metadata: null }),
      } as unknown as KVNamespace,
      SESSION_DO: {} as any,
      SANDBOX: {} as any,
      API_KEY: "test",
      ANTHROPIC_API_KEY: "test",
    } as Env;
  }

  function snap(creds: Array<{ url: string; token?: string }>) {
    return {
      tenant_id: "tnt",
      vault_ids: ["vlt_1"],
      vault_credentials: [
        {
          vault_id: "vlt_1",
          credentials: creds.map((c, i) => ({
            id: `cred_${i}`,
            auth: { type: "static_bearer", mcp_server_url: c.url, token: c.token },
          })),
        },
      ],
    };
  }

  it("outboundByHost returns null without sessionId", async () => {
    const mockEnv = makeMockEnv({});
    const result = await outboundByHost("example.com", mockEnv, undefined);
    expect(result).toBeNull();
  });

  it("outboundByHost returns null without sessionId (empty string)", async () => {
    const mockEnv = makeMockEnv({});
    const result = await outboundByHost("example.com", mockEnv, "");
    expect(result).toBeNull();
  });

  it("outboundByHost returns 'outbound' for host with matching credential", async () => {
    const mockEnv = makeMockEnv({
      "outbound:sess_test": snap([{ url: "https://mcp.example.com/mcp", token: "secret-token" }]),
    });

    const result = await outboundByHost("mcp.example.com", mockEnv, "sess_test");
    // outboundByHost is now a no-op stub — vault inject runs via
    // OmaSandbox.outboundHandlers per-class registration. Test kept to
    // pin the legacy SDK fallback symbol's null return.
    expect(result).toBeNull();
  });

  it("outboundByHost returns null for host without matching credential", async () => {
    const mockEnv = makeMockEnv({
      "outbound:sess_test": snap([{ url: "https://other.example.com/mcp", token: "token" }]),
    });

    const result = await outboundByHost("nomatch.example.com", mockEnv, "sess_test");
    expect(result).toBeNull();
  });

  it("outboundByHost returns null when snapshot has empty vault_credentials", async () => {
    const mockEnv = makeMockEnv({
      "outbound:sess_no_vaults": { tenant_id: "tnt", vault_ids: [], vault_credentials: [] },
    });

    const result = await outboundByHost("example.com", mockEnv, "sess_no_vaults");
    expect(result).toBeNull();
  });

  it("outboundByHost handles missing snapshot gracefully", async () => {
    const mockEnv = makeMockEnv({});
    const result = await outboundByHost("example.com", mockEnv, "sess_nonexistent");
    expect(result).toBeNull();
  });

  it("outboundByHost handles credential with invalid mcp_server_url", async () => {
    const mockEnv = makeMockEnv({
      "outbound:sess_bad_url": snap([{ url: "not-a-valid-url", token: "token" }]),
    });

    // Should not crash, just return null
    const result = await outboundByHost("example.com", mockEnv, "sess_bad_url");
    expect(result).toBeNull();
  });
});

// ============================================================
// 3. Outcome evaluator — real model tests
// ============================================================
describe("Outcome evaluator", () => {
  // AI SDK v6 (spec v2) requires doGenerate to return `content` array
  function makeFakeModel(text: string, usage = { promptTokens: 0, completionTokens: 0 }) {
    return {
      specificationVersion: "v2" as const,
      provider: "test",
      modelId: "test-model",
      defaultObjectGenerationMode: undefined,
      doGenerate: async () => ({
        content: [{ type: "text" as const, text }],
        finishReason: "stop" as const,
        usage,
        rawCall: { rawPrompt: "", rawSettings: {} },
      }),
    } as any;
  }

  it("returns needs_revision on parse failure", async () => {
    const result = await evaluateOutcome(
      makeFakeModel("This is not valid JSON"),
      { description: "test" },
      "test output"
    );
    expect(result.result).toBe("needs_revision");
    expect(result.feedback).toContain("Failed to parse");
  });

  it("returns satisfied when model outputs valid JSON", async () => {
    const result = await evaluateOutcome(
      makeFakeModel(JSON.stringify({ result: "satisfied", feedback: "All criteria met." }), { promptTokens: 10, completionTokens: 20 }),
      { description: "Write hello world", criteria: ["Must print Hello"] },
      "console.log('Hello')"
    );
    expect(result.result).toBe("satisfied");
    expect(result.feedback).toBe("All criteria met.");
  });

  it("returns needs_revision with feedback from model", async () => {
    const result = await evaluateOutcome(
      makeFakeModel(JSON.stringify({ result: "needs_revision", feedback: "Missing error handling" }), { promptTokens: 10, completionTokens: 20 }),
      { description: "Build API" },
      "partial code"
    );
    expect(result.result).toBe("needs_revision");
    expect(result.feedback).toBe("Missing error handling");
  });

  it("handles model returning empty text", async () => {
    const result = await evaluateOutcome(makeFakeModel(""), { description: "test" }, "output");
    expect(result.result).toBe("needs_revision");
  });
});

// ============================================================
// 5. Integration edge cases
// ============================================================
describe("Edge cases - concurrent and complex operations", () => {
  it("handles rapid session creation", async () => {
    const { agent, environment } = await createAgentAndEnv();

    // Create 5 sessions rapidly in parallel
    const promises = Array.from({ length: 5 }, () =>
      createSession(agent.id, environment.id)
    );
    const sessions = await Promise.all(promises);

    // All should succeed with unique IDs
    const ids = new Set(sessions.map((s: any) => s.id));
    expect(ids.size).toBe(5);

    // All should reference the same agent
    for (const s of sessions) {
      // Wire shape: agent + environment are nested envelope objects post-
      // packages/http-routes refactor. Old top-level `agent_id` is gone.
      expect(s.agent?.id).toBe(agent.id);
      expect(s.environment?.id ?? s.environment_id).toBe(environment.id);
      expect(s.status).toBe("idle");
    }
  });

  it("handles creating agent with description", async () => {
    const res = await post("/v1/agents", {
      name: "Full Agent",
      model: "claude-sonnet-4-6",
      system: "You are a comprehensive assistant.",
      tools: [
        {
          type: "agent_toolset_20260401",
          default_config: { enabled: true },
          configs: [
            { name: "bash", enabled: true },
            { name: "read", enabled: true },
            { name: "write", enabled: true },
          ],
        },
      ],
    });
    expect(res.status).toBe(201);

    const agent = (await res.json()) as any;
    expect(agent.name).toBe("Full Agent");
    expect(agent.system).toBe("You are a comprehensive assistant.");
    expect(agent.tools).toHaveLength(1);
    expect(agent.tools[0].configs).toHaveLength(3);
    expect(agent.version).toBe(1);
    expect(agent.created_at).toBeTruthy();
  });

  it("handles environment with packages config", async () => {
    const res = await post("/v1/oma/environments", {
      name: "packaged-env",
      config: {
        type: "cloud",
        packages: {
          pip: ["numpy", "pandas"],
          npm: ["lodash"],
          apt: ["curl", "jq"],
        },
        networking: {
          type: "limited",
          allowed_hosts: ["api.example.com"],
          allow_mcp_servers: true,
          allow_package_managers: true,
        },
      },
    });
    expect(res.status).toBe(201);

    const environment = (await res.json()) as any;
    expect(environment.config.packages.pip).toEqual(["numpy", "pandas"]);
    expect(environment.config.packages.npm).toEqual(["lodash"]);
    expect(environment.config.packages.apt).toEqual(["curl", "jq"]);
    expect(environment.config.networking.type).toBe("limited");
    expect(environment.config.networking.allowed_hosts).toEqual(["api.example.com"]);
  });

  it("session with vault_ids stores them", async () => {
    const { agent, environment } = await createAgentAndEnv();
    const session = await createSession(agent.id, environment.id, {
      vault_ids: ["vlt_abc", "vlt_def"],
    });

    expect(session.vault_ids).toEqual(["vlt_abc", "vlt_def"]);

    // Verify persisted via GET
    const getRes = await api(`/v1/oma/sessions/${session.id}`, {
      headers: HEADERS,
    });
    const fetched = (await getRes.json()) as any;
    expect(fetched.vault_ids).toEqual(["vlt_abc", "vlt_def"]);
  });

  it("agent with predefined subagents gets call_agent tools via buildTools", async () => {
    // buildTools creates one call_agent tool per predefined multiagent subagent
    const { buildTools } = await import("../../packages/agent-harness/src/tools");
    const { TestSandbox } = await import("../../apps/agent/src/runtime/sandbox");
    const sandbox = new TestSandbox();
    const tools = await buildTools({
      id: "agent_test_ca",
      name: "CA Agent",
      model: "claude-sonnet-4-6",
      system: "",
      tools: [{ type: "agent_toolset_20260401" }],
      multiagent: {
        type: "multiagent_20261001",
        advisor: { type: "disabled" },
        subagents: {
          type: "enabled",
          inline_agents: { type: "disabled" },
          predefined_agents: [
            { type: "agent", id: "agent_w1", version: 1 },
            { type: "agent", id: "agent_w2", version: 2 },
          ],
        },
        workflows: { type: "disabled" },
      },
      version: 1,
      created_at: new Date().toISOString(),
    } as any, sandbox, { ANTHROPIC_API_KEY: "sk-test", delegateToAgent: async () => "ok" });
    expect(tools.call_agent_agent_w1).toBeDefined();
    expect(tools.call_agent_agent_w2).toBeDefined();
  });

  it("agent created with mcp_servers requires explicit runtime routing", async () => {
    const { buildTools } = await import("../../packages/agent-harness/src/tools");
    const { TestSandbox } = await import("../../apps/agent/src/runtime/sandbox");
    const sandbox = new TestSandbox();
    await expect(buildTools({
      id: "agent_test_mcp",
      name: "MCP Agent",
      model: "claude-sonnet-4-6",
      system: "",
      tools: [{ type: "agent_toolset_20260401" }],
      mcp_servers: [
        { name: "github", type: "http", url: "https://mcp.github.com/mcp" },
        { name: "slack", type: "http", url: "https://mcp.slack.com/mcp" },
      ],
      version: 1,
      created_at: new Date().toISOString(),
    }, sandbox)).rejects.toThrow(
      "Declared MCP servers require mcpBinding, tenantId, and sessionId",
    );
  });

  it("resolveSkills returns empty for non-registered skills (all skills via KV now)", async () => {
    const { resolveSkills } = await import("../../packages/agent-harness/src/skills");
    const skills = resolveSkills([
      { skill_id: "web_research" },
      { skill_id: "pptx" },
    ]);
    // No hardcoded built-in skills — all managed via /v1/oma/skills API
    expect(skills).toHaveLength(0);
  });

  it("agent with custom tools via API is stored", async () => {
    const res = await post("/v1/agents", {
      name: "Custom Tool Agent",
      model: "claude-sonnet-4-6",
      tools: [
        { type: "agent_toolset_20260401" },
        { type: "custom", name: "get_weather", description: "Get weather forecast", input_schema: { type: "object", properties: {} } },
      ],
    });
    expect(res.status).toBe(201);
    const agent = (await res.json()) as any;
    expect(agent.tools).toHaveLength(2);
    expect(agent.tools[1].type).toBe("custom");
    expect(agent.tools[1].name).toBe("get_weather");
  });

  it("agent with mixed tools (toolset + custom) both stored", async () => {
    const res = await post("/v1/agents", {
      name: "Mixed Tools Agent",
      model: "claude-sonnet-4-6",
      tools: [
        {
          type: "agent_toolset_20260401",
          default_config: { enabled: false },
          configs: [{ name: "bash", enabled: true }],
        },
        { type: "custom", name: "deploy", description: "Deploy app", input_schema: { type: "object", properties: {} } },
        { type: "custom", name: "rollback", description: "Rollback deploy", input_schema: { type: "object", properties: {} } },
      ],
    });
    expect(res.status).toBe(201);
    const agent = (await res.json()) as any;
    expect(agent.tools).toHaveLength(3);
    expect(agent.tools[0].type).toBe("agent_toolset_20260401");
    expect(agent.tools[1].name).toBe("deploy");
    expect(agent.tools[2].name).toBe("rollback");
  });

  it("agent model as object {id, speed} via API", async () => {
    const res = await post("/v1/agents", {
      name: "Speed Agent",
      model: { id: "claude-opus-4-6", speed: "fast" },
    });
    expect(res.status).toBe(201);
    const agent = (await res.json()) as any;
    expect(agent.model.id).toBe("claude-opus-4-6");
    expect(agent.model.speed).toBe("fast");
  });

  it("agent update system preserves tools in version history", async () => {
    const createRes = await post("/v1/agents", {
      name: "Versioned Tools",
      model: "claude-sonnet-4-6",
      system: "v1 system",
      tools: [{
        type: "agent_toolset_20260401",
        default_config: { enabled: false },
        configs: [{ name: "bash", enabled: true }],
      }],
    });
    const agent = (await createRes.json()) as any;

    // Update system
    const updateRes = await api(`/v1/agents/${agent.id}`, {
      method: "POST",
      headers: HEADERS,
      body: JSON.stringify({ version: agent.version, system: "v2 system" }),
    });
    expect(updateRes.status).toBe(200);

    // Version 1 should have original system
    const v1Res = await api(`/v1/agents/${agent.id}?version=1`, { headers: HEADERS });
    const v1 = (await v1Res.json()) as any;
    expect(v1.system).toBe("v1 system");
    expect(v1.tools[0].default_config.enabled).toBe(false);

    // Current should have updated system
    const currentRes = await api(`/v1/agents/${agent.id}`, { headers: HEADERS });
    const current = (await currentRes.json()) as any;
    expect(current.system).toBe("v2 system");
    expect(current.version).toBe(2);
  });

  it("session title is persisted and retrievable", async () => {
    const { agent, environment } = await createAgentAndEnv();
    const session = await createSession(agent.id, environment.id, {
      title: "My test conversation",
    });

    expect(session.title).toBe("My test conversation");

    const getRes = await api(`/v1/oma/sessions/${session.id}`, {
      headers: HEADERS,
    });
    const fetched = (await getRes.json()) as any;
    expect(fetched.title).toBe("My test conversation");
  });
});
