import { describe, expect, it } from "vitest";
import type { AgentRecord as Agent } from "../../types/agent";
import { agentToForm, agentToPreservedConfig, mergeFormIntoConfig } from "./agentFormCodec";
import { computeAgentUpdateDiff } from "./agentUpdateDiff";

function baseAgent(overrides: Record<string, unknown> = {}): Agent {
  return {
    id: "agent_1",
    type: "agent",
    version: 3,
    name: "Researcher",
    description: "Finds answers",
    model: { id: "claude-sonnet-4-6" },
    system: "Be concise.",
    tools: [
      {
        type: "agent_toolset_20260401",
        default_config: { enabled: true, permission_policy: { type: "always_allow" } },
        configs: [],
      },
      {
        type: "mcp_toolset",
        mcp_server_name: "docs",
        default_config: { enabled: true, permission_policy: { type: "always_allow" } },
        configs: [],
      },
    ],
    skills: [{ type: "anthropic", skill_id: "pdf", version: "latest" }],
    mcp_servers: [{ name: "docs", type: "url", url: "https://docs.example.test/mcp" }],
    metadata: { team: "platform" },
    multiagent: null,
    created_at: "2026-10-01T00:00:00.000Z",
    updated_at: "2026-10-01T00:00:00.000Z",
    archived_at: null,
    ...overrides,
  } as unknown as Agent;
}

describe("computeAgentUpdateDiff", () => {
  it("reports no changes for an untouched form round-trip including server defaults", () => {
    const agent = baseAgent();
    const form = agentToForm(agent);
    const payload = mergeFormIntoConfig(form, agentToPreservedConfig(agent), { forUpdate: true });

    const diff = computeAgentUpdateDiff(agent, payload);
    expect(diff.hasChanges).toBe(false);
    expect(diff.items).toEqual([]);
    expect(diff.currentVersion).toBe(3);
    expect(diff.nextVersion).toBe(4);
  });

  it("treats string vs object model id, omitted skill version, and null vs empty strings as unchanged", () => {
    const agent = baseAgent({
      description: null,
      system: null,
      model: { id: "claude-sonnet-4-6" },
      skills: [{ type: "anthropic", skill_id: "xlsx", version: "latest" }],
    });
    const diff = computeAgentUpdateDiff(agent, {
      description: "",
      system: "",
      model: "claude-sonnet-4-6",
      skills: [{ type: "anthropic", skill_id: "xlsx" }],
    });
    expect(diff.hasChanges).toBe(false);
  });

  it("detects name, description, model, and system prompt changes including clears", () => {
    const agent = baseAgent();
    const diff = computeAgentUpdateDiff(agent, {
      name: "Senior Researcher",
      description: null,
      model: { id: "claude-opus-4-6", speed: "fast" },
      system: "Be thorough.",
    });

    expect(diff.hasChanges).toBe(true);
    expect(diff.nextVersion).toBe(4);
    expect(diff.items).toEqual([
      { key: "name", label: "Name", kind: "scalar", before: "Researcher", after: "Senior Researcher" },
      { key: "description", label: "Description", kind: "scalar", before: "Finds answers", after: "(empty)" },
      { key: "model", label: "Model", kind: "scalar", before: "claude-sonnet-4-6", after: "claude-opus-4-6 (speed: fast)" },
      { key: "system", label: "System Prompt", kind: "multiline", before: "Be concise.", after: "Be thorough." },
    ]);
  });

  it("detects tool policy, per-tool overrides, MCP toolset, and custom tool changes", () => {
    const agent = baseAgent({
      tools: [
        {
          type: "agent_toolset_20260401",
          default_config: { enabled: true, permission_policy: { type: "always_allow" } },
          configs: [{ name: "read", enabled: true, permission_policy: { type: "always_allow" } }],
        },
        {
          type: "custom",
          name: "deploy",
          description: "Deploy v1",
          input_schema: { type: "object" },
        },
      ],
    });
    const diff = computeAgentUpdateDiff(agent, {
      tools: [
        {
          type: "agent_toolset_20260401",
          default_config: { enabled: true, permission_policy: { type: "always_ask" } },
          configs: [
            { name: "bash", enabled: false },
          ],
        },
        {
          type: "mcp_toolset",
          mcp_server_name: "docs",
          default_config: { enabled: true, permission_policy: { type: "always_ask" } },
        },
      ],
    });

    expect(diff.hasChanges).toBe(true);
    const toolsItem = diff.items.find((item) => item.key === "tools");
    expect(toolsItem).toBeDefined();
    expect(toolsItem?.modified).toContainEqual({
      label: "Default tool policy",
      before: "enabled (always_allow)",
      after: "enabled (always_ask)",
    });
    expect(toolsItem?.added).toEqual(expect.arrayContaining([
      "bash: disabled",
      'MCP toolset "docs" (enabled (always_ask))',
    ]));
    expect(toolsItem?.removed).toEqual(expect.arrayContaining([
      "read: always_allow",
      'Custom tool "deploy"',
    ]));
  });

  it("detects skills, MCP servers, multi-agent, and metadata changes", () => {
    const agent = baseAgent({
      multiagent: {
        type: "multiagent_20261001",
        subagents: {
          type: "enabled",
          inline_agents: { type: "disabled" },
          predefined_agents: [{ type: "agent", id: "agent_helper", version: 2 }],
        },
      },
    });
    const diff = computeAgentUpdateDiff(agent, {
      skills: [
        { type: "anthropic", skill_id: "pdf", version: "2026-10-01" },
        { type: "anthropic", skill_id: "xlsx" },
      ],
      mcp_servers: [
        { name: "workspace", type: "stdio", command: "/usr/local/bin/ws-mcp", args: [], env: {} },
      ],
      multiagent: {
        type: "multiagent_20261001",
        subagents: {
          type: "enabled",
          inline_agents: { type: "enabled" },
          predefined_agents: [
            { type: "agent", id: "agent_helper", version: 5 },
            { type: "self" },
          ],
        },
      },
      metadata: { team: null, owner: "alice" },
    });

    expect(diff.items.find((i) => i.key === "skills")).toMatchObject({
      added: ["xlsx"],
      modified: [{ label: "pdf", before: "latest", after: "2026-10-01" }],
    });
    expect(diff.items.find((i) => i.key === "mcp_servers")).toMatchObject({
      added: ["workspace (stdio: /usr/local/bin/ws-mcp)"],
      removed: ["docs (https://docs.example.test/mcp)"],
    });
    expect(diff.items.find((i) => i.key === "multiagent")).toMatchObject({
      added: ["self"],
      modified: expect.arrayContaining([
        { label: "Inline agents", before: "disabled", after: "enabled" },
        { label: "agent_helper", before: "agent_helper (v2)", after: "agent_helper (v5)" },
      ]),
    });
    expect(diff.items.find((i) => i.key === "metadata")).toMatchObject({
      added: ["owner=alice"],
      removed: ["team=platform"],
    });
  });

  it("detects _oma extensions (harness, aux_model, general subagent, runtime_binding, acp, unknown keys)", () => {
    const agent = baseAgent({
      _oma: {
        harness: "pi",
        enable_general_subagent: false,
        runtime_binding: { runtime_id: "rt_1" },
      },
    });
    const diff = computeAgentUpdateDiff(agent, {
      _oma: {
        harness: "acp-sandbox",
        aux_model: { id: "claude-haiku-4-5" },
        appendable_prompts: ["prompt_sec"],
        enable_general_subagent: true,
        runtime_binding: null,
        acp: { agent: { registry: "claude-acp@0.94.0" } },
        future_flag: true,
      },
    });

    expect(diff.items.map((item) => item.key)).toEqual([
      "_oma.harness",
      "_oma.aux_model",
      "_oma.appendable_prompts",
      "_oma.enable_general_subagent",
      "_oma.acp",
      "_oma.runtime_binding",
      "_oma.future_flag",
    ]);
  });

  it("detects unknown top-level fields patched via JSON/YAML", () => {
    const agent = baseAgent();
    const diff = computeAgentUpdateDiff(agent, { custom_extension: { enabled: true } });
    expect(diff.hasChanges).toBe(true);
    expect(diff.items).toEqual([
      {
        key: "custom_extension",
        label: "custom_extension",
        kind: "scalar",
        before: "(none)",
        after: '{"enabled":true}',
      },
    ]);
  });
});
