import { describe, expect, it } from "vitest";
import type { AgentView } from "../src/index";
import { agentView, agentWire, makeAgentsPort } from "./fixtures";
import { buildAgentsTestApi } from "./test-api";

describe("Managed Agents API — POST /v1/agents", () => {
  it("rejects unknown roots, non-object provider options, and oversized metadata", async () => {
    const createCalls: unknown[] = [];
    const api = buildAgentsTestApi(
      makeAgentsPort({
        createAgent: async (input) => {
          createCalls.push(input);
          return { type: "created", agent: agentView };
        },
      }),
    );
    const request = (body: Record<string, unknown>) =>
      api.request("/v1/agents", {
        method: "POST",
        headers: {
          "anthropic-beta": "managed-agents-2026-04-01",
          "content-type": "application/json",
        },
        body: JSON.stringify(body),
      });

    expect(
      (await request({
        name: "Coder",
        model: "claude-opus-5",
        custom_future_flag: true,
      })).status,
    ).toBe(400);
    expect(
      (await request({
        name: "Coder",
        model: { id: "claude-opus-5", provider_options: [] },
      })).status,
    ).toBe(400);
    expect(
      (await request({
        name: "Coder",
        model: "claude-opus-5",
        metadata: Object.fromEntries(
          Array.from({ length: 17 }, (_, index) => [`key-${index}`, "value"]),
        ),
      })).status,
    ).toBe(400);
    expect(
      (await request({
        name: "Coder",
        model: "claude-opus-5",
        metadata: { ["k".repeat(65)]: "value" },
      })).status,
    ).toBe(400);
    expect(
      (await request({
        name: "Coder",
        model: "claude-opus-5",
        metadata: { key: "v".repeat(513) },
      })).status,
    ).toBe(400);
    expect(createCalls).toEqual([]);
  });

  it("accepts requests without the anthropic-beta header", async () => {
    const createCalls: unknown[] = [];
    const api = buildAgentsTestApi(
      makeAgentsPort({
        createAgent: async (input) => {
          createCalls.push(input);
          return { type: "created", agent: agentView };
        },
      }),
    );

    const response = await api.request("/v1/agents", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        name: "Coding Assistant",
        model: "claude-opus-5",
      }),
    });

    expect(response.status).toBe(201);
    expect(createCalls).toEqual([{ name: "Coding Assistant", model: "claude-opus-5" }]);
  });

  it("passes an official create request to the application port and returns the agent resource", async () => {
    const createCalls: unknown[] = [];
    const api = buildAgentsTestApi(
      makeAgentsPort({
        createAgent: async (input) => {
          createCalls.push(input);
          return { type: "created", agent: agentView };
        },
      }),
    );

    const response = await api.request("/v1/agents", {
      method: "POST",
      headers: {
        "anthropic-beta": "managed-agents-2026-04-01",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        name: "Coding Assistant",
        model: "claude-opus-5",
      }),
    });

    expect(response.status).toBe(201);
    expect(createCalls).toEqual([
      {
        name: "Coding Assistant",
        model: "claude-opus-5",
      },
    ]);
    expect(await response.json()).toEqual(agentWire);
  });

  it("maps nested agent definitions to application-native camelCase Port values", async () => {
    const createCalls: unknown[] = [];
    const api = buildAgentsTestApi(
      makeAgentsPort({
        createAgent: async (input) => {
          createCalls.push(input);
          return { type: "created", agent: agentView };
        },
      }),
    );

    const response = await api.request("/v1/agents", {
      method: "POST",
      headers: {
        "anthropic-beta": "managed-agents-2026-04-01",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        name: "Coordinator",
        model: "claude-opus-5",
        mcp_servers: [
          { type: "url", name: "docs", url: "https://mcp.example.test" },
          {
            type: "stdio",
            name: "workspace",
            command: "/usr/local/bin/workspace-mcp",
            args: ["--root", "/workspace"],
            env: { LOG_LEVEL: "info" },
          },
        ],
        multiagent: {
          type: "multiagent_20261001",
          advisor: { type: "disabled" },
          subagents: {
            type: "enabled",
            inline_agents: { type: "disabled" },
            predefined_agents: [{ type: "agent", id: "agent_child", version: 2 }],
          },
          workflows: { type: "disabled" },
        },
        skills: [{ type: "custom", skill_id: "skill_review", version: "3" }],
        tools: [
          {
            type: "agent_toolset_20260401",
            default_config: {
              enabled: false,
              permission_policy: { type: "always_ask" },
            },
            configs: [
              {
                name: "bash",
                enabled: true,
                permission_policy: { type: "always_allow" },
              },
            ],
          },
          {
            type: "mcp_toolset",
            mcp_server_name: "docs",
            default_config: { enabled: true },
            configs: [{ name: "search_docs", enabled: false }],
          },
        ],
      }),
    });

    expect(response.status).toBe(201);
    expect(createCalls).toEqual([
      {
        name: "Coordinator",
        model: "claude-opus-5",
        mcpServers: [
          { type: "url", name: "docs", url: "https://mcp.example.test" },
          {
            type: "stdio",
            name: "workspace",
            command: "/usr/local/bin/workspace-mcp",
            args: ["--root", "/workspace"],
            env: { LOG_LEVEL: "info" },
          },
        ],
        multiagent: {
          type: "multiagent_20261001",
          advisor: { type: "disabled" },
          subagents: {
            type: "enabled",
            inlineAgents: { type: "disabled" },
            predefinedAgents: [{ type: "agent", agentId: "agent_child", version: 2 }],
          },
          workflows: { type: "disabled" },
        },
        skills: [
          { type: "custom", skillId: "skill_review", version: "3" },
        ],
        tools: [
          {
            type: "agent_toolset_20260401",
            defaultConfig: {
              enabled: false,
              permissionPolicy: { type: "always_ask" },
            },
            configs: [
              {
                name: "bash",
                enabled: true,
                permissionPolicy: { type: "always_allow" },
              },
            ],
          },
          {
            type: "mcp_toolset",
            mcpServerName: "docs",
            defaultConfig: { enabled: true },
            configs: [{ name: "search_docs", enabled: false }],
          },
        ],
      },
    ]);
  });

  it("rejects a create request without the required agent name", async () => {
    const createCalls: unknown[] = [];
    const api = buildAgentsTestApi(
      makeAgentsPort({
        createAgent: async (input) => {
          createCalls.push(input);
          throw new Error("agent create port must not run for an invalid request");
        },
      }),
    );

    const response = await api.request("/v1/agents", {
      method: "POST",
      headers: {
        "anthropic-beta": "managed-agents-2026-04-01",
        "content-type": "application/json",
      },
      body: JSON.stringify({ model: "claude-opus-5" }),
    });

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({
      type: "error",
      error: {
        type: "invalid_request_error",
        message: expect.stringContaining("name"),
      },
    });
    expect(createCalls).toEqual([]);
  });

  it("rejects a create request without the required model", async () => {
    const createCalls: unknown[] = [];
    const api = buildAgentsTestApi(
      makeAgentsPort({
        createAgent: async (input) => {
          createCalls.push(input);
          throw new Error("agent create port must not run for an invalid request");
        },
      }),
    );

    const response = await api.request("/v1/agents", {
      method: "POST",
      headers: {
        "anthropic-beta": "managed-agents-2026-04-01",
        "content-type": "application/json",
      },
      body: JSON.stringify({ name: "Coding Assistant" }),
    });

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({
      type: "error",
      error: {
        type: "invalid_request_error",
        message: expect.stringContaining("model"),
      },
    });
    expect(createCalls).toEqual([]);
  });

  it("maps the namespaced OpenMA extension without changing the Managed Agents route", async () => {
    const createCalls: unknown[] = [];
    const extendedAgent = {
      ...agentView,
      model: {
        ...agentView.model,
        providerOptions: { anthropic: { beta: ["context-1m"] } },
      },
      openma: {
        auxiliaryModel: {
          id: "deepseek-chat",
          speed: "fast" as const,
          providerOptions: {
            deepseek: { thinking: { type: "disabled" } },
          },
        },
        appendablePrompts: ["prompt_review"],
        harness: "acp-sandbox",
        acp: {
          agent: {
            id: "pi",
            command: "pi-acp",
            args: ["--stdio"],
            env: { PI_PROFILE: "managed" },
            cwd: "/workspace",
          },
          restart: { mode: "on-crash" as const, maxRestarts: 2, windowMs: 60_000 },
          idleTimeoutMs: 30_000,
          perTurnTimeoutMs: 120_000,
        },
        runtimeBinding: {
          runtimeId: "runtime_pi",
          acpAgentId: "pi",
          localSkillBlocklist: ["unsafe-local-skill"],
        },
        enableGeneralSubagent: true,
      },
    };
    const api = buildAgentsTestApi(
      makeAgentsPort({
        createAgent: async (input) => {
          createCalls.push(input);
          return { type: "created", agent: extendedAgent };
        },
      }),
    );

    const response = await api.request("/v1/agents", {
      method: "POST",
      headers: {
        "anthropic-beta": "managed-agents-2026-04-01",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        name: "Coding Assistant",
        model: {
          id: "claude-opus-5",
          provider_options: { anthropic: { beta: ["context-1m"] } },
        },
        _oma: {
          aux_model: {
            id: "deepseek-chat",
            speed: "fast",
            provider_options: {
              deepseek: { thinking: { type: "disabled" } },
            },
          },
          appendable_prompts: ["prompt_review"],
          harness: "acp-sandbox",
          acp: {
            agent: {
              id: "pi",
              command: "pi-acp",
              args: ["--stdio"],
              env: { PI_PROFILE: "managed", REMOVE_ME: null },
              cwd: "/workspace",
            },
            restart: { mode: "on-crash", max_restarts: 2, window_ms: 60_000 },
            idle_timeout_ms: 30_000,
            per_turn_timeout_ms: 120_000,
          },
          runtime_binding: {
            runtime_id: "runtime_pi",
            acp_agent_id: "pi",
            local_skill_blocklist: ["unsafe-local-skill"],
          },
          enable_general_subagent: true,
        },
      }),
    });

    expect(response.status).toBe(201);
    expect(createCalls).toEqual([
      {
        name: "Coding Assistant",
        model: {
          id: "claude-opus-5",
          providerOptions: { anthropic: { beta: ["context-1m"] } },
        },
        openma: {
          auxiliaryModel: {
            id: "deepseek-chat",
            speed: "fast",
            providerOptions: {
              deepseek: { thinking: { type: "disabled" } },
            },
          },
          appendablePrompts: ["prompt_review"],
          harness: "acp-sandbox",
          acp: {
            agent: {
              id: "pi",
              command: "pi-acp",
              args: ["--stdio"],
              env: { PI_PROFILE: "managed" },
              cwd: "/workspace",
            },
            restart: { mode: "on-crash", maxRestarts: 2, windowMs: 60_000 },
            idleTimeoutMs: 30_000,
            perTurnTimeoutMs: 120_000,
          },
          runtimeBinding: {
            runtimeId: "runtime_pi",
            acpAgentId: "pi",
            localSkillBlocklist: ["unsafe-local-skill"],
          },
          enableGeneralSubagent: true,
        },
      },
    ]);
    const mappedEnvironment = (createCalls[0] as {
      openma: { acp: { agent: { env: Record<string, string> } } };
    }).openma.acp.agent.env;
    expect(Object.hasOwn(mappedEnvironment, "REMOVE_ME")).toBe(false);
    expect(await response.json()).toEqual({
      ...agentWire,
      model: {
        ...agentWire.model,
        provider_options: { anthropic: { beta: ["context-1m"] } },
      },
      _oma: {
        aux_model: {
          id: "deepseek-chat",
          speed: "fast",
          provider_options: {
            deepseek: { thinking: { type: "disabled" } },
          },
        },
        appendable_prompts: ["prompt_review"],
        harness: "acp-sandbox",
        acp: {
          agent: {
            id: "pi",
            command: "pi-acp",
            args: ["--stdio"],
            env: { PI_PROFILE: "managed" },
            cwd: "/workspace",
          },
          restart: { mode: "on-crash", max_restarts: 2, window_ms: 60_000 },
          idle_timeout_ms: 30_000,
          per_turn_timeout_ms: 120_000,
        },
        runtime_binding: {
          runtime_id: "runtime_pi",
          acp_agent_id: "pi",
          local_skill_blocklist: ["unsafe-local-skill"],
        },
        enable_general_subagent: true,
      },
    });
  });

  it("maps a pinned ACP registry reference without inventing a command", async () => {
    const createCalls: unknown[] = [];
    const api = buildAgentsTestApi(
      makeAgentsPort({
        createAgent: async (input) => {
          createCalls.push(input);
          return {
            type: "created",
            agent: {
              ...agentView,
              openma: {
                harness: "acp-sandbox",
                acp: { agent: { registry: "claude-acp@0.94.0", cwd: "/workspace" } },
              },
            },
          };
        },
      }),
    );

    const response = await api.request("/v1/agents", {
      method: "POST",
      headers: {
        "anthropic-beta": "managed-agents-2026-04-01",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        name: "Coding Assistant",
        model: "claude-opus-5",
        _oma: {
          harness: "acp-sandbox",
          acp: { agent: { registry: "claude-acp@0.94.0", cwd: "/workspace" } },
        },
      }),
    });

    expect(response.status).toBe(201);
    expect((createCalls[0] as { openma: unknown }).openma).toEqual({
      harness: "acp-sandbox",
      acp: { agent: { registry: "claude-acp@0.94.0", cwd: "/workspace" } },
    });
    expect(await response.json()).toHaveProperty("_oma", {
      harness: "acp-sandbox",
      acp: { agent: { registry: "claude-acp@0.94.0", cwd: "/workspace" } },
    });
  });

  it.each([
    [{ registry: "pi-acp@0.1.9" }],
    [{ registry: "pi-acp@0.1.9", pi_version: "1.3.0" }],
    [{ registry: "pi-acp@0.1.9", pi_version: "1.5.2", cwd: "/workspace" }],
  ])("accepts pi-acp@0.1.9 with optional supported pi_version: %j", async (acpAgent) => {
    const createCalls: unknown[] = [];
    const api = buildAgentsTestApi(
      makeAgentsPort({
        createAgent: async (input) => {
          createCalls.push(input);
          return {
            type: "created",
            agent: {
              ...agentView,
              openma: {
                harness: "acp-sandbox",
                acp: { agent: acpAgent },
              },
            },
          };
        },
      }),
    );

    const response = await api.request("/v1/agents", {
      method: "POST",
      headers: {
        "anthropic-beta": "managed-agents-2026-04-01",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        name: "Pi Agent",
        model: "claude-opus-5",
        _oma: {
          harness: "acp-sandbox",
          acp: { agent: acpAgent },
        },
      }),
    });

    expect(response.status).toBe(201);
    expect((createCalls[0] as { openma: unknown }).openma).toEqual({
      harness: "acp-sandbox",
      acp: { agent: acpAgent },
    });
    expect(await response.json()).toHaveProperty("_oma", {
      harness: "acp-sandbox",
      acp: { agent: acpAgent },
    });
  });

  it.each([
    [{ registry: "pi-acp@0.1.9", pi_version: "1.2.0" }, /outside the supported range/],
    [{ registry: "pi-acp@0.1.9", pi_version: "2.0.0" }, /outside the supported range/],
    [{ registry: "pi-acp@0.1.9", pi_version: "latest" }, /exact semver/],
    [{ registry: "pi-acp@0.1.9", pi_version: "^1.5.0" }, /exact semver/],
    [{ registry: "pi-acp@0.1.8", pi_version: "1.5.2" }, /bundles Pi/],
    [{ registry: "claude-acp@0.94.0", pi_version: "1.5.2" }, /only supported for pi-acp/],
    [{ command: "/usr/local/bin/openma-pi-acp", pi_version: "1.5.2" }, /requires a pi-acp registry reference/],
  ])("rejects invalid pi_version configuration %j before persistence", async (acpAgent, pattern) => {
    const createCalls: unknown[] = [];
    const api = buildAgentsTestApi(
      makeAgentsPort({
        createAgent: async (input) => {
          createCalls.push(input);
          throw new Error("agent create port must not run for an invalid pi_version");
        },
      }),
    );

    const response = await api.request("/v1/agents", {
      method: "POST",
      headers: {
        "anthropic-beta": "managed-agents-2026-04-01",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        name: "Invalid Pi",
        model: "claude-opus-5",
        _oma: { harness: "acp-sandbox", acp: { agent: acpAgent } },
      }),
    });

    expect(response.status).toBe(400);
    const payload = await response.json() as { error: { type: string; message: string } };
    expect(payload.error.type).toBe("invalid_request_error");
    expect(payload.error.message).toMatch(pattern);
    expect(createCalls).toEqual([]);
  });

  it.each([
    [{ cwd: "/workspace" }],
    [{ command: "claude-agent-acp", registry: "claude-acp@0.94.0" }],
  ])("rejects an ACP agent without exactly one of command or registry: %j", async (agent) => {
    const createCalls: unknown[] = [];
    const api = buildAgentsTestApi(
      makeAgentsPort({
        createAgent: async (input) => {
          createCalls.push(input);
          throw new Error("agent create port must not run for an invalid ACP agent");
        },
      }),
    );

    const response = await api.request("/v1/agents", {
      method: "POST",
      headers: {
        "anthropic-beta": "managed-agents-2026-04-01",
        "content-type": "application/json",
      },
      body: JSON.stringify({ name: "n", model: "claude-opus-5", _oma: { acp: { agent } } }),
    });

    expect(response.status).toBe(400);
    expect(JSON.stringify(await response.json())).toContain("exactly one of command or registry");
    expect(createCalls).toEqual([]);
  });

  it("rejects unknown fields inside the OpenMA namespace", async () => {
    const createCalls: unknown[] = [];
    const api = buildAgentsTestApi(
      makeAgentsPort({
        createAgent: async (input) => {
          createCalls.push(input);
          throw new Error("agent create port must not run for an invalid extension");
        },
      }),
    );

    const response = await api.request("/v1/agents", {
      method: "POST",
      headers: {
        "anthropic-beta": "managed-agents-2026-04-01",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        name: "Coding Assistant",
        model: "claude-opus-5",
        _oma: { unreviewed_passthrough: true },
      }),
    });

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({
      type: "error",
      error: {
        type: "invalid_request_error",
        message: expect.stringContaining("unreviewed_passthrough"),
      },
    });
    expect(createCalls).toEqual([]);
  });

  it("does not emit an application response that violates the official agent shape", async () => {
    const api = buildAgentsTestApi(
      makeAgentsPort({
        createAgent: async () => ({
          type: "created",
          agent: {
            id: "agent_invalid",
            name: "Missing the rest of the required response",
          } as AgentView,
        }),
      }),
    );

    const response = await api.request("/v1/agents", {
      method: "POST",
      headers: {
        "anthropic-beta": "managed-agents-2026-04-01",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        name: "Coding Assistant",
        model: "claude-opus-5",
      }),
    });

    expect(response.status).toBe(500);
    expect(await response.json()).toMatchObject({
      type: "error",
      error: {
        type: "api_error",
      },
    });
  });

  it("returns an invalid_request_error for malformed JSON", async () => {
    const createCalls: unknown[] = [];
    const api = buildAgentsTestApi(
      makeAgentsPort({
        createAgent: async (input) => {
          createCalls.push(input);
          throw new Error("agent create port must not run for malformed JSON");
        },
      }),
    );

    const response = await api.request("/v1/agents", {
      method: "POST",
      headers: {
        "anthropic-beta": "managed-agents-2026-04-01",
        "content-type": "application/json",
      },
      body: "{",
    });

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({
      type: "error",
      error: {
        type: "invalid_request_error",
      },
    });
    expect(createCalls).toEqual([]);
  });

  it("rejects malformed members of official nested agent input unions", async () => {
    const createCalls: unknown[] = [];
    const api = buildAgentsTestApi(
      makeAgentsPort({
        createAgent: async (input) => {
          createCalls.push(input);
          return { type: "created", agent: agentView };
        },
      }),
    );

    const response = await api.request("/v1/agents", {
      method: "POST",
      headers: {
        "anthropic-beta": "managed-agents-2026-04-01",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        name: "Coding Assistant",
        model: "claude-opus-5",
        mcp_servers: [{ name: "missing-url", type: "url" }],
        tools: [{}],
      }),
    });

    expect(response.status).toBe(400);
    expect(createCalls).toEqual([]);
  });

  it("rejects a relative stdio executable before persistence", async () => {
    const createCalls: unknown[] = [];
    const api = buildAgentsTestApi(
      makeAgentsPort({
        createAgent: async (input) => {
          createCalls.push(input);
          return { type: "created", agent: agentView };
        },
      }),
    );

    const response = await api.request("/v1/agents", {
      method: "POST",
      headers: {
        "anthropic-beta": "managed-agents-2026-04-01",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        name: "Coding Assistant",
        model: "claude-opus-5",
        mcp_servers: [{
          name: "workspace",
          type: "stdio",
          command: "workspace-mcp",
        }],
      }),
    });

    expect(response.status).toBe(400);
    expect(createCalls).toEqual([]);
  });

  it("rejects an unsupported model effort level", async () => {
    const createCalls: unknown[] = [];
    const api = buildAgentsTestApi(
      makeAgentsPort({
        createAgent: async (input) => {
          createCalls.push(input);
          throw new Error("agent create port must not run for an invalid model");
        },
      }),
    );

    const response = await api.request("/v1/agents", {
      method: "POST",
      headers: {
        "anthropic-beta": "managed-agents-2026-04-01",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        name: "Coding Assistant",
        model: {
          id: "claude-opus-5",
          effort: "turbo",
        },
      }),
    });

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({
      type: "error",
      error: {
        type: "invalid_request_error",
        message: expect.stringContaining("model"),
      },
    });
    expect(createCalls).toEqual([]);
  });
});
