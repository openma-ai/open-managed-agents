import { describe, it, expect } from "vitest";
import type { StoredEvent } from "@open-managed-agents/api-types";
import {
  ATIF_SCHEMA_VERSION,
  formatTrajectory,
  parseTrajectoryFormat,
  projectToAtif,
  toAtifTrajectory,
  type AtifTrajectory,
  type Trajectory,
} from "../src/index";

// ── Strict Harbor ATIF v1.6 Pydantic-equivalent validator ────────────────────
// Mirrors `harbor.models.trajectories` (RFC 0001 v1.6, model_config extra="forbid")
// so every projected test output is checked against Harbor's exact validation rules.

const ROOT_KEYS = new Set([
  "schema_version",
  "session_id",
  "agent",
  "steps",
  "notes",
  "final_metrics",
  "continued_trajectory_ref",
  "extra",
]);

const AGENT_KEYS = new Set([
  "name",
  "version",
  "model_name",
  "tool_definitions",
  "extra",
]);

const STEP_KEYS = new Set([
  "step_id",
  "timestamp",
  "source",
  "model_name",
  "reasoning_effort",
  "message",
  "reasoning_content",
  "tool_calls",
  "observation",
  "metrics",
  "is_copied_context",
  "extra",
]);

const AGENT_ONLY_STEP_KEYS = [
  "model_name",
  "reasoning_effort",
  "reasoning_content",
  "tool_calls",
  "metrics",
] as const;

const TOOL_CALL_KEYS = new Set(["tool_call_id", "function_name", "arguments"]);
const OBSERVATION_KEYS = new Set(["results"]);
const OBSERVATION_RESULT_KEYS = new Set([
  "source_call_id",
  "content",
  "subagent_trajectory_ref",
]);
const METRICS_KEYS = new Set([
  "prompt_tokens",
  "completion_tokens",
  "cached_tokens",
  "cost_usd",
  "prompt_token_ids",
  "completion_token_ids",
  "logprobs",
  "extra",
]);
const FINAL_METRICS_KEYS = new Set([
  "total_prompt_tokens",
  "total_completion_tokens",
  "total_cached_tokens",
  "total_cost_usd",
  "total_steps",
  "extra",
]);
const ALLOWED_IMAGE_MEDIA_TYPES = new Set([
  "image/jpeg",
  "image/png",
  "image/gif",
  "image/webp",
]);
const ISO_RE =
  /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})?)?$/;

function assertOnlyAllowedKeys(
  obj: Record<string, unknown>,
  allowed: Set<string>,
  label: string,
): void {
  for (const key of Object.keys(obj)) {
    expect(allowed.has(key), `${label} has forbidden key '${key}'`).toBe(true);
  }
}

function assertValidContent(value: unknown, label: string): void {
  if (typeof value === "string") return;
  expect(Array.isArray(value), `${label} must be string or ContentPart[]`).toBe(true);
  for (const [i, part] of (value as Record<string, unknown>[]).entries()) {
    expect(part && typeof part === "object" && !Array.isArray(part)).toBe(true);
    if (part.type === "text") {
      assertOnlyAllowedKeys(part, new Set(["type", "text"]), `${label}[${i}]`);
      expect(typeof part.text).toBe("string");
    } else if (part.type === "image") {
      assertOnlyAllowedKeys(part, new Set(["type", "source"]), `${label}[${i}]`);
      const src = part.source as Record<string, unknown>;
      expect(src && typeof src === "object" && !Array.isArray(src)).toBe(true);
      assertOnlyAllowedKeys(src, new Set(["media_type", "path"]), `${label}[${i}].source`);
      expect(ALLOWED_IMAGE_MEDIA_TYPES.has(String(src.media_type))).toBe(true);
      expect(typeof src.path).toBe("string");
      expect((src.path as string).length).toBeGreaterThan(0);
    } else {
      throw new Error(`${label}[${i}] has invalid ContentPart.type: ${String(part.type)}`);
    }
  }
}

function assertValidAtifV16(atif: AtifTrajectory): void {
  assertOnlyAllowedKeys(atif as unknown as Record<string, unknown>, ROOT_KEYS, "Trajectory");
  expect(atif.schema_version).toBe("ATIF-v1.6");
  expect(typeof atif.session_id).toBe("string");
  expect(atif.session_id.length).toBeGreaterThan(0);

  // Agent
  assertOnlyAllowedKeys(atif.agent as unknown as Record<string, unknown>, AGENT_KEYS, "Agent");
  expect(typeof atif.agent.name).toBe("string");
  expect(atif.agent.name.length).toBeGreaterThan(0);
  expect(typeof atif.agent.version).toBe("string");
  expect(atif.agent.version.length).toBeGreaterThan(0);

  // Steps (min_length=1, strictly 1-based monotonic)
  expect(Array.isArray(atif.steps)).toBe(true);
  expect(atif.steps.length).toBeGreaterThanOrEqual(1);

  for (let i = 0; i < atif.steps.length; i++) {
    const step = atif.steps[i]!;
    const label = `steps[${i}]`;
    assertOnlyAllowedKeys(step as unknown as Record<string, unknown>, STEP_KEYS, label);
    expect(step.step_id).toBe(i + 1);
    expect(["system", "user", "agent"]).toContain(step.source);

    if (step.timestamp !== undefined) {
      expect(ISO_RE.test(step.timestamp), `${label}.timestamp invalid: ${step.timestamp}`).toBe(
        true,
      );
      expect(Number.isNaN(Date.parse(step.timestamp))).toBe(false);
    }

    assertValidContent(step.message, `${label}.message`);

    if (step.source !== "agent") {
      for (const forbidden of AGENT_ONLY_STEP_KEYS) {
        expect(
          (step as unknown as Record<string, unknown>)[forbidden],
          `${label} (${step.source}) must not set agent-only field '${forbidden}'`,
        ).toBeUndefined();
      }
    }

    const stepCallIds = new Set<string>();
    if (step.tool_calls !== undefined) {
      expect(Array.isArray(step.tool_calls)).toBe(true);
      for (const [j, tc] of step.tool_calls.entries()) {
        assertOnlyAllowedKeys(
          tc as unknown as Record<string, unknown>,
          TOOL_CALL_KEYS,
          `${label}.tool_calls[${j}]`,
        );
        expect(typeof tc.tool_call_id).toBe("string");
        expect(tc.tool_call_id.length).toBeGreaterThan(0);
        expect(typeof tc.function_name).toBe("string");
        expect(tc.function_name.length).toBeGreaterThan(0);
        expect(
          tc.arguments !== null &&
            typeof tc.arguments === "object" &&
            !Array.isArray(tc.arguments),
        ).toBe(true);
        stepCallIds.add(tc.tool_call_id);
      }
    }

    if (step.observation !== undefined) {
      assertOnlyAllowedKeys(
        step.observation as unknown as Record<string, unknown>,
        OBSERVATION_KEYS,
        `${label}.observation`,
      );
      expect(Array.isArray(step.observation.results)).toBe(true);
      for (const [j, res] of step.observation.results.entries()) {
        assertOnlyAllowedKeys(
          res as unknown as Record<string, unknown>,
          OBSERVATION_RESULT_KEYS,
          `${label}.observation.results[${j}]`,
        );
        if (res.source_call_id !== undefined) {
          expect(
            stepCallIds.has(res.source_call_id),
            `${label}.observation.results[${j}].source_call_id '${res.source_call_id}' not in step tool_calls`,
          ).toBe(true);
        }
        if (res.content !== undefined) {
          assertValidContent(res.content, `${label}.observation.results[${j}].content`);
        }
      }
    }

    if (step.metrics !== undefined) {
      assertOnlyAllowedKeys(
        step.metrics as unknown as Record<string, unknown>,
        METRICS_KEYS,
        `${label}.metrics`,
      );
    }
  }

  if (atif.final_metrics !== undefined) {
    assertOnlyAllowedKeys(
      atif.final_metrics as unknown as Record<string, unknown>,
      FINAL_METRICS_KEYS,
      "final_metrics",
    );
    expect(atif.final_metrics.total_steps).toBe(atif.steps.length);
  }
}

// ── Test fixture helpers ─────────────────────────────────────────────────────

function ev(
  seq: number,
  type: string,
  data: Record<string, unknown> = {},
  ts?: string,
): StoredEvent {
  return {
    seq,
    type,
    data: JSON.stringify({ type, ...data }),
    ts: ts ?? `2026-06-01T12:00:${String(seq).padStart(2, "0")}.000Z`,
  };
}

function makeTrajectory(
  events: StoredEvent[],
  overrides: Partial<Trajectory> = {},
): Trajectory {
  return {
    schema_version: "oma.trajectory.v1",
    trajectory_id: "tr-test-01",
    session_id: "sess-test-01",
    started_at: "2026-06-01T12:00:00.000Z",
    ended_at: "2026-06-01T12:01:00.000Z",
    outcome: "success",
    agent_config: {
      id: "agent_01",
      name: "Coder Agent",
      version: 3,
      model: "claude-sonnet-4-6",
      system: "You are a careful coding agent.",
      harness: "default",
      created_at: "2026-06-01T11:00:00.000Z",
    } as Trajectory["agent_config"],
    environment_config: {
      id: "env_01",
      name: "cloud-env",
      config: { type: "cloud" },
      created_at: "2026-06-01T11:00:00.000Z",
    } as Trajectory["environment_config"],
    model: { id: "claude-sonnet-4-6", provider: "anthropic" },
    events,
    summary: {
      duration_ms: 60_000,
      num_turns: 1,
      num_tool_calls: 0,
      num_tool_errors: 0,
      num_events: events.length,
      token_usage: {
        input_tokens: 0,
        output_tokens: 0,
        cache_read_input_tokens: 0,
        cache_creation_input_tokens: 0,
      },
    },
    ...overrides,
  };
}

// ── Tests ────────────────────────────────────────────────────────────────────

describe("projectToAtif (Harbor ATIF v1.6 projection)", () => {
  it("exports toAtifTrajectory alias and ATIF-v1.6 schema constant", () => {
    expect(ATIF_SCHEMA_VERSION).toBe("ATIF-v1.6");
    expect(toAtifTrajectory).toBe(projectToAtif);
  });

  it("projects a simple system + user + agent conversation", () => {
    const traj = makeTrajectory([
      ev(1, "session.status_running"),
      ev(2, "user.message", { content: [{ type: "text", text: "Hello!" }] }),
      ev(3, "span.model_request_start", { id: "span_1", model: "claude-sonnet-4-6" }),
      ev(4, "agent.message", { content: [{ type: "text", text: "Hi there!" }] }),
      ev(5, "span.model_request_end", {
        model_request_start_id: "span_1",
        model: "claude-sonnet-4-6",
        model_usage: { input_tokens: 100, output_tokens: 25 },
      }),
      ev(6, "session.status_idle", { stop_reason: { type: "end_turn" } }),
    ]);

    const atif = projectToAtif(traj);
    assertValidAtifV16(atif);

    expect(atif.session_id).toBe("sess-test-01");
    expect(atif.agent).toEqual({
      name: "Coder Agent",
      version: "3",
      model_name: "claude-sonnet-4-6",
      extra: {
        agent_id: "agent_01",
        harness: "default",
        provider: "anthropic",
      },
    });

    expect(atif.steps).toHaveLength(3);
    expect(atif.steps[0]).toMatchObject({
      step_id: 1,
      source: "system",
      message: "You are a careful coding agent.",
      timestamp: "2026-06-01T12:00:00.000Z",
    });
    expect(atif.steps[1]).toMatchObject({
      step_id: 2,
      source: "user",
      message: "Hello!",
    });
    expect(atif.steps[2]).toMatchObject({
      step_id: 3,
      source: "agent",
      model_name: "claude-sonnet-4-6",
      message: "Hi there!",
      metrics: {
        prompt_tokens: 100,
        completion_tokens: 25,
        cached_tokens: 0,
      },
    });
    expect(atif.final_metrics).toMatchObject({
      total_prompt_tokens: 100,
      total_completion_tokens: 25,
      total_cached_tokens: 0,
      total_steps: 3,
    });
    expect(atif.extra).toMatchObject({
      oma_schema_version: "oma.trajectory.v1",
      oma_trajectory_id: "tr-test-01",
      outcome: "success",
      environment_id: "env_01",
    });
  });

  it("supports includeSystemPrompt: false and custom agent overrides", () => {
    const traj = makeTrajectory([
      ev(1, "user.message", { content: [{ type: "text", text: "ping" }] }),
      ev(2, "agent.message", { content: [{ type: "text", text: "pong" }] }),
    ]);

    const atif = projectToAtif(traj, {
      includeSystemPrompt: false,
      agentName: "custom-runner",
      agentVersion: "2.4.0",
      notes: "Exported for Harbor eval",
      totalCostUsd: 0.0125,
    });
    assertValidAtifV16(atif);

    expect(atif.agent.name).toBe("custom-runner");
    expect(atif.agent.version).toBe("2.4.0");
    expect(atif.notes).toBe("Exported for Harbor eval");
    expect(atif.steps).toHaveLength(2);
    expect(atif.steps[0]!.source).toBe("user");
    expect(atif.steps[1]!.source).toBe("agent");
    expect(atif.final_metrics?.total_cost_usd).toBe(0.0125);
  });

  it("pairs thinking, parallel tool calls, tool results, and RFC 0001 token accounting across multiple steps", () => {
    const traj = makeTrajectory(
      [
        ev(1, "user.message", { content: [{ type: "text", text: "Check files and git status" }] }),
        ev(2, "span.model_request_start", { id: "sp_1", model: "claude-sonnet-4-6" }),
        ev(3, "agent.thinking", { text: "I should list files and run git status in parallel." }),
        ev(4, "agent.message", { content: [{ type: "text", text: "Let me inspect the repo." }] }),
        ev(5, "agent.tool_use", { id: "tu_1", name: "glob", input: { pattern: "*.ts" } }),
        ev(6, "agent.tool_use", { id: "tu_2", name: "bash", input: { command: "git status" } }),
        ev(7, "span.model_request_end", {
          model_request_start_id: "sp_1",
          model: "claude-sonnet-4-6",
          finish_reason: "tool_use",
          provider_response_id: "msg_01",
          model_usage: {
            input_tokens: 500,
            cache_read_input_tokens: 1200,
            cache_creation_input_tokens: 300,
            output_tokens: 90,
          },
        }),
        ev(8, "agent.tool_result", {
          tool_use_id: "tu_1",
          content: [{ type: "text", text: "a.ts\nb.ts" }],
        }),
        ev(9, "agent.tool_result", {
          tool_use_id: "tu_2",
          content: [{ type: "text", text: "fatal: not a git repo" }],
          is_error: true,
        }),
        ev(10, "span.model_request_start", { id: "sp_2", model: "claude-sonnet-4-6" }),
        ev(11, "agent.thinking", { text: "Only two TS files, no git repo." }),
        ev(12, "agent.message", { content: [{ type: "text", text: "Found a.ts and b.ts." }] }),
        ev(13, "span.model_request_end", {
          model_request_start_id: "sp_2",
          model: "claude-sonnet-4-6",
          finish_reason: "end_turn",
          model_usage: {
            input_tokens: 150,
            cache_read_input_tokens: 1500,
            cache_creation_input_tokens: 0,
            output_tokens: 40,
          },
        }),
      ],
      {
        summary: {
          duration_ms: 4200,
          num_turns: 1,
          num_tool_calls: 2,
          num_tool_errors: 1,
          num_events: 13,
          token_usage: {
            input_tokens: 650,
            output_tokens: 130,
            cache_read_input_tokens: 2700,
            cache_creation_input_tokens: 300,
          },
        },
      },
    );

    const atif = projectToAtif(traj);
    assertValidAtifV16(atif);

    // System, User, Agent step 1 (with 2 tool calls + 2 observations), Agent step 2 (final answer)
    expect(atif.steps).toHaveLength(4);

    const step1 = atif.steps[2]!;
    expect(step1.step_id).toBe(3);
    expect(step1.source).toBe("agent");
    expect(step1.reasoning_content).toBe("I should list files and run git status in parallel.");
    expect(step1.message).toBe("Let me inspect the repo.");
    expect(step1.tool_calls).toEqual([
      { tool_call_id: "tu_1", function_name: "glob", arguments: { pattern: "*.ts" } },
      { tool_call_id: "tu_2", function_name: "bash", arguments: { command: "git status" } },
    ]);
    expect(step1.observation).toEqual({
      results: [
        { source_call_id: "tu_1", content: "a.ts\nb.ts" },
        { source_call_id: "tu_2", content: "fatal: not a git repo" },
      ],
    });
    expect(step1.extra?.oma_tool_error_call_ids).toEqual(["tu_2"]);
    // RFC 0001 v1.2+: prompt_tokens includes non-cached + cache_read + cache_creation (500+1200+300=2000)
    expect(step1.metrics).toEqual({
      prompt_tokens: 2000,
      completion_tokens: 90,
      cached_tokens: 1200,
      extra: {
        cache_creation_input_tokens: 300,
        finish_reason: "tool_use",
        provider_response_id: "msg_01",
      },
    });

    const step2 = atif.steps[3]!;
    expect(step2.step_id).toBe(4);
    expect(step2.reasoning_content).toBe("Only two TS files, no git repo.");
    expect(step2.message).toBe("Found a.ts and b.ts.");
    expect(step2.tool_calls).toBeUndefined();
    expect(step2.observation).toBeUndefined();
    expect(step2.metrics).toEqual({
      prompt_tokens: 1650,
      completion_tokens: 40,
      cached_tokens: 1500,
      extra: { finish_reason: "end_turn" },
    });

    expect(atif.final_metrics).toEqual({
      total_prompt_tokens: 3650,
      total_completion_tokens: 130,
      total_cached_tokens: 2700,
      total_steps: 4,
      extra: {
        total_cache_creation_input_tokens: 300,
        duration_ms: 4200,
        num_tool_calls: 2,
        num_tool_errors: 1,
      },
    });
  });

  it("handles MCP tool calls, custom tool calls with requires_action pause, and deduplicates user.tool_result", () => {
    const traj = makeTrajectory([
      ev(1, "user.message", { content: [{ type: "text", text: "Deploy and open PR" }] }),
      ev(2, "agent.mcp_tool_use", {
        id: "mcp_1",
        mcp_server_name: "github",
        name: "create_pr",
        input: { title: "ATIF support" },
      }),
      ev(3, "agent.tool_use", {
        id: "tu_1",
        name: "bash",
        input: { command: "echo ok" },
      }),
      ev(4, "agent.custom_tool_use", {
        id: "ctu_1",
        name: "deploy",
        input: { environment: "staging" },
      }),
      ev(5, "agent.mcp_tool_result", {
        mcp_tool_use_id: "mcp_1",
        content: [{ type: "text", text: "PR #999 created" }],
      }),
      // Both user.tool_result and agent.tool_result for tu_1 -> must NOT duplicate!
      ev(6, "user.tool_result", {
        tool_use_id: "tu_1",
        content: [{ type: "text", text: "ok" }],
      }),
      ev(7, "agent.tool_result", {
        tool_use_id: "tu_1",
        content: [{ type: "text", text: "ok" }],
      }),
      ev(8, "session.status_idle", {
        stop_reason: { type: "requires_action", event_ids: ["ctu_1"] },
      }),
      ev(9, "user.custom_tool_result", {
        custom_tool_use_id: "ctu_1",
        content: [{ type: "text", text: "deployed staging v42" }],
      }),
      ev(10, "agent.message", { content: [{ type: "text", text: "All done!" }] }),
    ]);

    const atif = projectToAtif(traj, { includeSystemPrompt: false });
    assertValidAtifV16(atif);

    expect(atif.steps).toHaveLength(3); // user, agent(tool calls + 3 observations), agent("All done!")
    const toolStep = atif.steps[1]!;
    expect(toolStep.tool_calls).toHaveLength(3);
    expect(toolStep.observation?.results).toEqual([
      { source_call_id: "mcp_1", content: "PR #999 created" },
      { source_call_id: "tu_1", content: "ok" },
      { source_call_id: "ctu_1", content: "deployed staging v42" },
    ]);
    expect(toolStep.extra?.oma_tool_calls).toEqual({
      mcp_1: { type: "mcp", mcp_server_name: "github" },
      ctu_1: { type: "custom" },
    });
    expect(atif.steps[2]!.message).toBe("All done!");
  });

  it("projects custom tool definitions into agent.tool_definitions (snake_case and camelCase)", () => {
    const traj = makeTrajectory(
      [ev(1, "user.message", { content: [{ type: "text", text: "hi" }] })],
      {
        agent_config: {
          id: "agent_tools",
          name: "Tool Agent",
          version: 1,
          model: { id: "claude-opus-4-6", effort: "high" },
          system: "Use tools wisely.",
          tools: [
            { type: "agent_toolset_20260401" },
            {
              type: "custom",
              name: "send_email",
              description: "Send an email",
              input_schema: {
                type: "object",
                properties: { to: { type: "string" } },
                required: ["to"],
              },
            },
            {
              type: "custom",
              name: "lookup_ticket",
              description: "Fetch a ticket",
              inputSchema: {
                type: "object",
                properties: { id: { type: "string" } },
              },
            },
          ],
          created_at: "2026-06-01T11:00:00.000Z",
        } as unknown as Trajectory["agent_config"],
        model: undefined,
      },
    );

    const atif = projectToAtif(traj);
    assertValidAtifV16(atif);

    expect(atif.agent.model_name).toBe("claude-opus-4-6");
    expect(atif.agent.tool_definitions).toEqual([
      {
        type: "function",
        function: {
          name: "send_email",
          description: "Send an email",
          parameters: {
            type: "object",
            properties: { to: { type: "string" } },
            required: ["to"],
          },
        },
      },
      {
        type: "function",
        function: {
          name: "lookup_ticket",
          description: "Fetch a ticket",
          parameters: {
            type: "object",
            properties: { id: { type: "string" } },
          },
        },
      },
    ]);
  });

  it("projects multimodal ContentBlocks safely (URL images as ATIF ContentPart[], base64/docs as text placeholders)", () => {
    const traj = makeTrajectory([
      ev(1, "user.message", {
        content: [
          { type: "text", text: "Inspect this screenshot:" },
          {
            type: "image",
            source: {
              type: "url",
              media_type: "image/png",
              url: "https://example.com/screen.png",
            },
          },
          {
            type: "image",
            source: {
              type: "base64",
              media_type: "image/jpeg",
              data: "AAAABBBBCCCC",
            },
          },
          {
            type: "document",
            title: "spec.pdf",
            source: {
              type: "file",
              media_type: "application/pdf",
              file_id: "file_123",
            },
          },
        ],
      }),
      ev(2, "agent.message", {
        content: [
          { type: "text", text: "First line" },
          { type: "text", text: "Second line" },
        ],
      }),
    ]);

    const atif = projectToAtif(traj, { includeSystemPrompt: false });
    assertValidAtifV16(atif);

    expect(atif.steps[0]!.message).toEqual([
      { type: "text", text: "Inspect this screenshot:" },
      {
        type: "image",
        source: { media_type: "image/png", path: "https://example.com/screen.png" },
      },
      { type: "text", text: "[image: image/jpeg (base64)]" },
      { type: "text", text: '[document: application/pdf title="spec.pdf" file_id=file_123]' },
    ]);
    // Text-only content blocks collapse to a plain string
    expect(atif.steps[1]!.message).toBe("First line\nSecond line");
  });

  it("projects compaction, subagent thread events, RL completions, and eval metadata", () => {
    const traj = makeTrajectory(
      [
        ev(1, "user.message", { content: [{ type: "text", text: "Solve task" }] }),
        ev(2, "session.thread_created", {
          session_thread_id: "sthr_sub_1",
          agent_id: "agent_sub",
          agent_name: "Researcher",
        }),
        ev(3, "agent.thread_message_sent", {
          to_session_thread_id: "sthr_sub_1",
          to_agent_name: "Researcher",
          content: [{ type: "text", text: "Look up RFC 0001" }],
        }),
        ev(4, "agent.thread_message_received", {
          from_session_thread_id: "sthr_sub_1",
          from_agent_name: "Researcher",
          content: [{ type: "text", text: "ATIF v1.6 requires step_id >= 1" }],
        }),
        ev(5, "agent.thread_context_compacted", {
          original_message_count: 14,
          compacted_message_count: 4,
          trigger: "auto",
          pre_tokens: 92_000,
          summary: [{ type: "text", text: "Summary of earlier research." }],
        }),
        ev(6, "span.model_request_start", { id: "sp_rl" }),
        ev(7, "agent.message", { content: [{ type: "text", text: "Final solution." }] }),
        ev(8, "span.model_request_end", {
          model_request_start_id: "sp_rl",
          model_usage: { input_tokens: 50, output_tokens: 10 },
        }),
      ],
      {
        task_id: "harbor-task-42",
        group_id: "evrun-abc",
        reward: { final_reward: 1, raw_rewards: { pytest: 1 } },
        completions: [
          {
            span_id: "sp_rl",
            turn_index: 0,
            prompt_ids: [1, 2, 3],
            response_ids: [4, 5],
            logprobs: [-0.1, -0.2],
          },
        ],
      },
    );

    const atif = projectToAtif(traj, { includeSystemPrompt: false });
    assertValidAtifV16(atif);

    // user, thread_message_sent (agent), thread_message_received (system), compacted (system), final (agent)
    expect(atif.steps).toHaveLength(5);
    expect(atif.steps[1]).toMatchObject({
      source: "agent",
      message: "Look up RFC 0001",
      extra: {
        oma_event_type: "agent.thread_message_sent",
        session_thread_id: "sthr_sub_1",
        to_agent_name: "Researcher",
      },
    });
    expect(atif.steps[2]).toMatchObject({
      source: "system",
      message: "ATIF v1.6 requires step_id >= 1",
      extra: {
        oma_event_type: "agent.thread_message_received",
        from_session_thread_id: "sthr_sub_1",
        from_agent_name: "Researcher",
      },
    });
    expect(atif.steps[3]).toMatchObject({
      source: "system",
      message: "Summary of earlier research.",
      extra: {
        oma_event_type: "agent.thread_context_compacted",
        original_message_count: 14,
        compacted_message_count: 4,
        trigger: "auto",
        pre_tokens: 92_000,
      },
    });
    expect(atif.steps[4]!.metrics).toMatchObject({
      prompt_tokens: 50,
      completion_tokens: 10,
      prompt_token_ids: [1, 2, 3],
      completion_token_ids: [4, 5],
      logprobs: [-0.1, -0.2],
    });
    expect(atif.extra).toMatchObject({
      task_id: "harbor-task-42",
      group_id: "evrun-abc",
      reward: { final_reward: 1, raw_rewards: { pytest: 1 } },
      subagent_threads: [
        { session_thread_id: "sthr_sub_1", agent_id: "agent_sub", agent_name: "Researcher" },
      ],
    });
  });

  it("handles empty trajectories cleanly while satisfying Harbor steps min_length=1", () => {
    const empty = makeTrajectory([], {
      agent_config: {
        id: "agent_empty",
        name: "",
        version: 1,
        model: "claude-sonnet-4-6",
        system: "",
        created_at: "2026-06-01T11:00:00.000Z",
      } as Trajectory["agent_config"],
      summary: {
        duration_ms: 0,
        num_turns: 0,
        num_tool_calls: 0,
        num_tool_errors: 0,
        num_events: 0,
        token_usage: { input_tokens: 0, output_tokens: 0 },
      },
    });

    const atif = projectToAtif(empty);
    assertValidAtifV16(atif);

    expect(atif.agent.name).toBe("open-managed-agents");
    expect(atif.steps).toHaveLength(1);
    expect(atif.steps[0]).toMatchObject({
      step_id: 1,
      source: "system",
      message: "",
      extra: { oma_empty_trajectory: true },
    });
    expect(atif.notes).toMatch(/min_length=1/);
  });

  it("handles malformed event payloads, bad timestamps, non-object tool args, orphaned tool calls, orphaned tool results, and session errors", () => {
    const malformedEvents: StoredEvent[] = [
      // Malformed JSON data -> safely skipped
      { seq: 1, type: "user.message", data: "{not valid json", ts: "2026-06-01T12:00:01.000Z" },
      // Valid user message with malformed timestamp -> timestamp omitted
      ev(2, "user.message", { content: [{ type: "text", text: "Run edge cases" }] }, "not-a-timestamp"),
      // Tool call missing id and with non-object string input -> synthesized id + normalized object arguments
      ev(3, "agent.tool_use", { name: "bash", input: "raw string input" }),
      // Orphaned tool_use whose result never arrives -> step has tool_calls without observation
      ev(4, "agent.tool_use", { id: "tu_never_returns", name: "read", input: { path: "/tmp/x" } }),
      // Orphaned tool_result referencing nonexistent call -> system step WITHOUT source_call_id!
      ev(5, "agent.tool_result", {
        tool_use_id: "tu_ghost",
        content: [{ type: "text", text: "orphan output" }],
        is_error: true,
      }),
      // Session error -> recorded in root extra.errors
      ev(6, "session.error", { error: { type: "rate_limit_error", message: "429" } }),
    ];

    const traj = makeTrajectory(malformedEvents, {
      outcome: "error",
      summary: {
        duration_ms: 1000,
        num_turns: 1,
        num_tool_calls: 2,
        num_tool_errors: 1,
        num_events: malformedEvents.length,
        token_usage: { input_tokens: 42, output_tokens: 7 },
      },
    });

    const atif = projectToAtif(traj, { includeSystemPrompt: false });
    assertValidAtifV16(atif);

    // Step 1: user message with omitted bad timestamp
    expect(atif.steps[0]!.timestamp).toBeUndefined();
    expect(atif.steps[0]!.message).toBe("Run edge cases");

    // Step 2: agent with 2 tool calls, normalized arguments, no observation
    expect(atif.steps[1]!.tool_calls).toEqual([
      {
        tool_call_id: "call_seq_3",
        function_name: "bash",
        arguments: { _raw: "raw string input" },
      },
      {
        tool_call_id: "tu_never_returns",
        function_name: "read",
        arguments: { path: "/tmp/x" },
      },
    ]);
    expect(atif.steps[1]!.observation).toBeUndefined();

    // Step 3: orphaned tool result -> system observation with NO source_call_id
    expect(atif.steps[2]).toMatchObject({
      step_id: 3,
      source: "system",
      message: "",
      observation: {
        results: [{ content: "orphan output" }],
      },
      extra: {
        oma_orphaned_tool_result: true,
        oma_orphaned_source_call_id: "tu_ghost",
        is_error: true,
      },
    });
    expect(atif.steps[2]!.observation!.results[0]!.source_call_id).toBeUndefined();

    // Summary token_usage fallback when no span.model_request_end was present
    expect(atif.final_metrics).toMatchObject({
      total_prompt_tokens: 42,
      total_completion_tokens: 7,
      total_cached_tokens: 0,
      total_steps: 3,
    });
    expect(atif.extra?.errors).toEqual([{ type: "rate_limit_error", message: "429" }]);
  });

  it("preserves exact out-of-order tool results by attaching to the owning agent step", () => {
    const traj = makeTrajectory([
      ev(1, "user.message", { content: [{ type: "text", text: "Start" }] }),
      ev(2, "agent.tool_use", { id: "tu_slow", name: "bash", input: { command: "sleep 1" } }),
      ev(3, "span.model_request_end", { model_usage: { input_tokens: 10, output_tokens: 5 } }),
      ev(4, "agent.message", { content: [{ type: "text", text: "Waiting..." }] }),
      // Delayed result for tu_slow arrives after the next agent step started
      ev(5, "agent.tool_result", {
        tool_use_id: "tu_slow",
        content: [{ type: "text", text: "done sleeping" }],
      }),
    ]);

    const atif = projectToAtif(traj, { includeSystemPrompt: false });
    assertValidAtifV16(atif);

    // Result MUST attach to step 2 (the step owning tu_slow), not step 3!
    expect(atif.steps[1]!.tool_calls?.[0]?.tool_call_id).toBe("tu_slow");
    expect(atif.steps[1]!.observation?.results).toEqual([
      { source_call_id: "tu_slow", content: "done sleeping" },
    ]);
    expect(atif.steps[2]!.observation).toBeUndefined();
  });

  it("splits steps without span events when agent.tool_use -> agent.tool_result -> agent.message occur", () => {
    const traj = makeTrajectory([
      ev(1, "user.message", { content: [{ type: "text", text: "go" }] }),
      ev(2, "agent.tool_use", { id: "tu_1", name: "bash", input: { command: "ls" } }),
      ev(3, "agent.tool_result", { tool_use_id: "tu_1", content: "README.md" }),
      ev(4, "agent.message", { content: [{ type: "text", text: "Saw README.md" }] }),
    ]);

    const atif = projectToAtif(traj, { includeSystemPrompt: false });
    assertValidAtifV16(atif);

    expect(atif.steps).toHaveLength(3);
    expect(atif.steps[1]!.tool_calls).toHaveLength(1);
    expect(atif.steps[1]!.observation?.results).toEqual([
      { source_call_id: "tu_1", content: "README.md" },
    ]);
    expect(atif.steps[2]!.message).toBe("Saw README.md");
  });
});

describe("parseTrajectoryFormat & formatTrajectory", () => {
  it("parses supported formats and rejects invalid or empty values", () => {
    expect(parseTrajectoryFormat(undefined)).toBe("oma");
    expect(parseTrajectoryFormat("oma")).toBe("oma");
    expect(parseTrajectoryFormat("atif")).toBe("atif");
    expect(parseTrajectoryFormat("anthropic_messages")).toBe("anthropic_messages");
    expect(parseTrajectoryFormat("")).toBeNull();
    expect(parseTrajectoryFormat("ATIF")).toBeNull();
    expect(parseTrajectoryFormat("xml")).toBeNull();
  });

  it("dispatches oma, atif, and anthropic_messages projections", () => {
    const traj = makeTrajectory([
      ev(1, "user.message", { content: [{ type: "text", text: "Hi" }] }),
      ev(2, "agent.message", { content: [{ type: "text", text: "Hello" }] }),
    ]);

    expect(formatTrajectory(traj, "oma")).toBe(traj);

    const atif = formatTrajectory(traj, "atif", { totalCostUsd: 0.005 }) as AtifTrajectory;
    assertValidAtifV16(atif);
    expect(atif.final_metrics?.total_cost_usd).toBe(0.005);

    const anthropic = formatTrajectory(traj, "anthropic_messages") as Array<{ role: string }>;
    expect(anthropic).toHaveLength(2);
    expect(anthropic[0]!.role).toBe("user");
    expect(anthropic[1]!.role).toBe("assistant");
  });
});
