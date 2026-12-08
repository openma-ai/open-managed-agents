import { describe, expect, it } from "vitest";
import { InMemoryHistory, ToolFailureError } from "@open-managed-agents/agent-harness";
import type { SandboxExecutor } from "@open-managed-agents/sandbox";
import { createSessionClockRegistry, type SessionEvent } from "@open-managed-agents/shared";
import type {
  Environment,
  Session,
  SessionEventView,
} from "@open-managed-agents/managed-agents-application";
import { SessionExecutionLostError } from "@open-managed-agents/session-runtime-contract/coordination";
import {
  DEFAULT_TOOL_DENY_MESSAGE,
  DISPATCHED_UNKNOWN_TOOL_RESULT_TEXT,
  emitDeniedToolConfirmation,
  emitInterruptedToolResult,
  emitWorkerToolResult,
  executeConfirmedToolViaBroadcast,
  INTERRUPTED_TOOL_RESULT_TEXT,
  resolveToolResultFamily,
  type HarnessBroadcastPort,
} from "@open-managed-agents/session-runtime-contract/tool-result";
import { customToolResultTranscript } from "@open-managed-agents/session-runtime-contract/worker-continuation";
import { ManagedNodeHarnessRuntime } from "../../../packages/control-plane-node/src/lib/node-managed-harness-runtime.js";
import { NodeManagedConfirmedToolExecutor } from "../../../packages/control-plane-node/src/lib/node-managed-confirmed-tool-executor.js";
import { DefaultNodeManagedSessionRunner } from "../../../packages/control-plane-node/src/lib/node-managed-session-runner.js";
import type { NodeManagedSessionRunnerAcceptInput } from "../../../packages/control-plane-node/src/lib/node-managed-session-runtime.js";

const session: Session = {
  id: "session_parity_01",
  agent: {
    id: "agent_parity_01",
    description: null,
    mcpServers: [],
    model: { id: "claude-sonnet-4-6" },
    multiagent: null,
    name: "Parity Agent",
    skills: [],
    system: "Test",
    tools: [],
    version: 1,
  },
  archivedAt: null,
  budget: null,
  createdAt: "2026-12-08T00:00:00.000Z",
  environmentId: "env_parity_01",
  metadata: {},
  outcomeEvaluations: [],
  resources: [],
  stats: {},
  status: "idle",
  title: null,
  updatedAt: "2026-12-08T00:00:00.000Z",
  usage: {},
  vaultIds: [],
};

const environment: Environment = {
  id: "env_parity_01",
  archivedAt: null,
  config: { type: "self_hosted" },
  createdAt: "2026-12-08T00:00:00.000Z",
  description: null,
  metadata: {},
  name: "Node Parity Env",
  updatedAt: "2026-12-08T00:00:00.000Z",
};

/** Strip host-specific envelope stamps (`id`, `processed_at`) to compare canonical payload parity. */
function canonicalToolResultPayload(event: Record<string, unknown>): Record<string, unknown> {
  const { id: _id, processed_at: _ts, transcript_only: _to, ...rest } = event;
  return rest;
}

type ParityAdapterKind = "cf_broadcast_port" | "node_managed_runner";

interface ParityDriver {
  runConfirmedAllow(input: {
    family: "builtin" | "mcp";
    toolUseId: string;
    toolName: string;
    execute?: () => Promise<unknown>;
  }): Promise<Record<string, unknown>[]>;
  runConfirmedDeny(input: {
    family: "builtin" | "mcp";
    toolUseId: string;
    toolName: string;
    denyMessage?: string;
  }): Promise<Record<string, unknown>[]>;
  runWorkerReceipt(input: {
    family: "builtin" | "mcp";
    toolUseId: string;
    content: Array<{ type: "text"; text: string }>;
    isError?: boolean;
    duplicate?: boolean;
  }): Promise<Record<string, unknown>[]>;
  projectCustomToolResult(input: {
    customToolUseId: string;
    content: Array<{ type: "text"; text: string } | { type: "image"; source: { type: "url"; url: string } }>;
    isError?: boolean;
  }): Record<string, unknown>;
}

function makeHistory(initial: SessionEvent[] = []): InMemoryHistory {
  const history = new InMemoryHistory();
  for (const event of initial) history.append(event);
  return history;
}

function createCfBroadcastDriver(): ParityDriver {
  return {
    async runConfirmedAllow({ family, toolUseId, toolName, execute }) {
      const history = makeHistory([
        family === "mcp"
          ? ({ type: "agent.mcp_tool_use", id: toolUseId, mcp_server_name: "gh", name: toolName, input: {} } as SessionEvent)
          : ({ type: "agent.tool_use", id: toolUseId, name: toolName, input: {}, evaluated_permission: "ask" } as SessionEvent),
      ]);
      const emitted: Record<string, unknown>[] = [];
      const port: HarnessBroadcastPort = {
        sessionThreadId: "sthr_primary",
        history,
        broadcast(event) {
          history.append(event as unknown as SessionEvent);
          emitted.push(event as unknown as Record<string, unknown>);
        },
      };
      await executeConfirmedToolViaBroadcast({
        port,
        family: resolveToolResultFamily(history.getEvents(), toolUseId, toolName),
        toolUseId,
        toolName,
        args: {},
        tool: execute ? { execute } : undefined,
      });
      return emitted.map(canonicalToolResultPayload);
    },

    async runConfirmedDeny({ family, toolUseId, toolName, denyMessage }) {
      const history = makeHistory([
        family === "mcp"
          ? ({ type: "agent.mcp_tool_use", id: toolUseId, mcp_server_name: "gh", name: toolName, input: {} } as SessionEvent)
          : ({ type: "agent.tool_use", id: toolUseId, name: toolName, input: {}, evaluated_permission: "ask" } as SessionEvent),
      ]);
      const emitted: Record<string, unknown>[] = [];
      const port: HarnessBroadcastPort = {
        sessionThreadId: "sthr_primary",
        history,
        broadcast(event) {
          history.append(event as unknown as SessionEvent);
          emitted.push(event as unknown as Record<string, unknown>);
        },
      };
      emitDeniedToolConfirmation(port, {
        family: resolveToolResultFamily(history.getEvents(), toolUseId, toolName),
        toolUseId,
        denyMessage,
      });
      return emitted.map(canonicalToolResultPayload);
    },

    async runWorkerReceipt({ family, toolUseId, content, isError, duplicate }) {
      const history = makeHistory([
        family === "mcp"
          ? ({ type: "agent.mcp_tool_use", id: toolUseId, mcp_server_name: "gh", name: "mcp__gh__get", input: {} } as SessionEvent)
          : ({ type: "agent.tool_use", id: toolUseId, name: "bash", input: {} } as SessionEvent),
      ]);
      const emitted: Record<string, unknown>[] = [];
      const port: HarnessBroadcastPort = {
        sessionThreadId: "sthr_primary",
        history,
        broadcast(event) {
          history.append(event as unknown as SessionEvent);
          emitted.push(event as unknown as Record<string, unknown>);
        },
      };
      emitWorkerToolResult(port, { family, toolUseId, content, isError });
      if (duplicate) {
        emitWorkerToolResult(port, { family, toolUseId, content: [{ type: "text", text: "second" }], isError: false });
      }
      return emitted.map(canonicalToolResultPayload);
    },

    projectCustomToolResult({ customToolUseId, content, isError }) {
      return canonicalToolResultPayload(
        customToolResultTranscript({
          custom_tool_use_id: customToolUseId,
          content: content as unknown as Array<{ type: string; text?: string }>,
          ...(isError ? { is_error: true } : {}),
        }),
      );
    },
  };
}

function createNodeRunnerDriver(): ParityDriver {
  return {
    async runConfirmedAllow({ family, toolUseId, toolName, execute }) {
      let nextId = 0;
      const confirmedTools = new NodeManagedConfirmedToolExecutor({
        buildExecutableTools: async () => (execute ? { [toolName]: { execute } } : {}),
      });
      const runner = new DefaultNodeManagedSessionRunner({
        sessionClocks: createSessionClockRegistry(),
        outcomes: { evaluate: async () => { throw new Error("unexpected outcome"); } },
        confirmedTools,
        buildSandbox: async () => ({} as SandboxExecutor),
        buildModel: async () => ({}),
        buildTools: async () => ({}),
        buildHarness: () => ({ run: async () => {} }),
        buildHarnessContext: async (input) => input,
        clock: { now: () => new Date("2026-12-08T10:00:00.000Z") },
        ids: { nextEventId: () => `ev_${++nextId}` },
      });
      await runner.start({
        workspaceId: "ws_parity",
        sessionId: session.id,
        session,
        environment,
        initialEvents: [],
      });
      const toolUse: SessionEventView = family === "mcp"
        ? {
            id: toolUseId,
            type: "agent.mcp_tool_use",
            mcpServerName: "gh",
            name: toolName,
            input: {},
            evaluatedPermission: "ask",
            processedAt: "2026-12-08T09:59:00.000Z",
          }
        : {
            id: toolUseId,
            type: "agent.tool_use",
            name: toolName,
            input: {},
            evaluatedPermission: "ask",
            processedAt: "2026-12-08T09:59:00.000Z",
          };
      const confirmation: NodeManagedSessionRunnerAcceptInput["events"][number] = {
        id: "ev_confirm",
        type: "user.tool_confirmation",
        result: "allow",
        toolUseId,
        processedAt: "2026-12-08T09:59:30.000Z",
      };
      const output: Record<string, unknown>[] = [];
      await runner.accept({
        workspaceId: "ws_parity",
        sessionId: session.id,
        session,
        environment,
        events: [confirmation],
        initialEvents: [],
        historyEvents: [toolUse, confirmation],
        output: async (frame) => { output.push(frame as Record<string, unknown>); },
      });
      return output
        .filter((ev) => ev.type === "agent.tool_result" || ev.type === "agent.mcp_tool_result")
        .map(canonicalToolResultPayload);
    },

    async runConfirmedDeny({ family, toolUseId, toolName, denyMessage }) {
      let nextId = 0;
      const runner = new DefaultNodeManagedSessionRunner({
        sessionClocks: createSessionClockRegistry(),
        outcomes: { evaluate: async () => { throw new Error("unexpected outcome"); } },
        confirmedTools: { execute: async () => { throw new Error("deny must not execute"); } },
        buildSandbox: async () => ({} as SandboxExecutor),
        buildModel: async () => ({}),
        buildTools: async () => ({}),
        buildHarness: () => ({ run: async () => {} }),
        buildHarnessContext: async (input) => input,
        clock: { now: () => new Date("2026-12-08T10:00:00.000Z") },
        ids: { nextEventId: () => `ev_${++nextId}` },
      });
      await runner.start({
        workspaceId: "ws_parity",
        sessionId: session.id,
        session,
        environment,
        initialEvents: [],
      });
      const toolUse: SessionEventView = family === "mcp"
        ? {
            id: toolUseId,
            type: "agent.mcp_tool_use",
            mcpServerName: "gh",
            name: toolName,
            input: {},
            evaluatedPermission: "ask",
            processedAt: "2026-12-08T09:59:00.000Z",
          }
        : {
            id: toolUseId,
            type: "agent.tool_use",
            name: toolName,
            input: {},
            evaluatedPermission: "ask",
            processedAt: "2026-12-08T09:59:00.000Z",
          };
      const confirmation: NodeManagedSessionRunnerAcceptInput["events"][number] = {
        id: "ev_confirm_deny",
        type: "user.tool_confirmation",
        result: "deny",
        toolUseId,
        ...(denyMessage !== undefined ? { denyMessage } : {}),
        processedAt: "2026-12-08T09:59:30.000Z",
      };
      const output: Record<string, unknown>[] = [];
      await runner.accept({
        workspaceId: "ws_parity",
        sessionId: session.id,
        session,
        environment,
        events: [confirmation],
        initialEvents: [],
        historyEvents: [toolUse, confirmation],
        output: async (frame) => { output.push(frame as Record<string, unknown>); },
      });
      return output
        .filter((ev) => ev.type === "agent.tool_result" || ev.type === "agent.mcp_tool_result")
        .map(canonicalToolResultPayload);
    },

    async runWorkerReceipt({ family, toolUseId, content, isError, duplicate }) {
      let nextId = 0;
      const runner = new DefaultNodeManagedSessionRunner({
        sessionClocks: createSessionClockRegistry(),
        outcomes: { evaluate: async () => { throw new Error("unexpected outcome"); } },
        confirmedTools: { execute: async () => { throw new Error("unexpected"); } },
        buildSandbox: async () => ({} as SandboxExecutor),
        buildModel: async () => ({}),
        buildTools: async () => ({}),
        buildHarness: () => ({ run: async () => {} }),
        buildHarnessContext: async (input) => input,
        clock: { now: () => new Date("2026-12-08T10:00:00.000Z") },
        ids: { nextEventId: () => `ev_${++nextId}` },
      });
      await runner.start({
        workspaceId: "ws_parity",
        sessionId: session.id,
        session,
        environment,
        initialEvents: [],
      });
      const toolUse: SessionEventView = family === "mcp"
        ? {
            id: toolUseId,
            type: "agent.mcp_tool_use",
            mcpServerName: "gh",
            name: "mcp__gh__get",
            input: {},
            processedAt: "2026-12-08T09:59:00.000Z",
          }
        : {
            id: toolUseId,
            type: "agent.tool_use",
            name: "bash",
            input: {},
            processedAt: "2026-12-08T09:59:00.000Z",
          };
      const receipt1: NodeManagedSessionRunnerAcceptInput["events"][number] = {
        id: "ev_wr_1",
        type: "user.tool_result",
        toolUseId,
        content,
        ...(isError ? { isError: true } : {}),
        processedAt: "2026-12-08T09:59:30.000Z",
      };
      const receipt2: NodeManagedSessionRunnerAcceptInput["events"][number] = {
        id: "ev_wr_2",
        type: "user.tool_result",
        toolUseId,
        content: [{ type: "text", text: "second" }],
        processedAt: "2026-12-08T09:59:31.000Z",
      };
      const batch = duplicate ? [receipt1, receipt2] : [receipt1];
      const output: Record<string, unknown>[] = [];
      await runner.accept({
        workspaceId: "ws_parity",
        sessionId: session.id,
        session,
        environment,
        events: batch,
        initialEvents: [],
        historyEvents: [toolUse, ...batch],
        output: async (frame) => { output.push(frame as Record<string, unknown>); },
      });
      return output
        .filter((ev) => ev.type === "agent.tool_result" || ev.type === "agent.mcp_tool_result")
        .map(canonicalToolResultPayload);
    },

    projectCustomToolResult({ customToolUseId, content, isError }) {
      const runtime = new ManagedNodeHarnessRuntime({
        initialEvents: [],
        events: [
          {
            id: customToolUseId,
            type: "agent.custom_tool_use",
            name: "lookup",
            input: {},
            processedAt: "2026-12-08T09:59:00.000Z",
          },
          {
            id: "ev_custom_res",
            type: "user.custom_tool_result",
            customToolUseId,
            content,
            ...(isError ? { isError: true } : {}),
            processedAt: "2026-12-08T09:59:10.000Z",
          },
        ],
        sandbox: {} as SandboxExecutor,
        output: async () => {},
        clock: { now: () => new Date("2026-12-08T10:00:00.000Z") },
        ids: { nextEventId: () => "unused" },
      });
      const projected = runtime.history.getEvents().find((ev) => ev.type === "agent.tool_result") as Record<string, unknown>;
      return canonicalToolResultPayload(projected);
    },
  };
}

const ADAPTERS: ReadonlyArray<{ name: ParityAdapterKind; create: () => ParityDriver }> = [
  { name: "cf_broadcast_port", create: createCfBroadcastDriver },
  { name: "node_managed_runner", create: createNodeRunnerDriver },
];

describe("CF / Node tool-result contract parity (#412 / #413)", () => {
  it.each(ADAPTERS)("$name emits identical canonical tool results across all outcome branches", async ({ create }) => {
    const driver = create();

    // 1. Builtin success (multimodal) — is_error omitted
    expect(
      await driver.runConfirmedAllow({
        family: "builtin",
        toolUseId: "tu_builtin_ok",
        toolName: "read",
        execute: async () => ({
          content: [
            { type: "text", text: "image read" },
            { type: "image", data: "aW1n", mimeType: "image/png" },
          ],
        }),
      }),
    ).toEqual([
      {
        type: "agent.tool_result",
        tool_use_id: "tu_builtin_ok",
        parent_event_id: "tu_builtin_ok",
        content: [
          { type: "text", text: "image read" },
          { type: "image", source: { type: "base64", data: "aW1n", media_type: "image/png" } },
        ],
      },
    ]);

    // 2. Builtin ToolFailureError -> is_error: true, preserved message
    expect(
      await driver.runConfirmedAllow({
        family: "builtin",
        toolUseId: "tu_tfe",
        toolName: "bash",
        execute: async () => { throw new ToolFailureError("Error: exit code 127"); },
      }),
    ).toEqual([
      {
        type: "agent.tool_result",
        tool_use_id: "tu_tfe",
        parent_event_id: "tu_tfe",
        content: [{ type: "text", text: "Error: exit code 127" }],
        is_error: true,
      },
    ]);

    // 3. Unexpected throw -> is_error: true (never silent success string; #359)
    expect(
      await driver.runConfirmedAllow({
        family: "builtin",
        toolUseId: "tu_throw",
        toolName: "bash",
        execute: async () => { throw new Error("unexpected boom"); },
      }),
    ).toEqual([
      {
        type: "agent.tool_result",
        tool_use_id: "tu_throw",
        parent_event_id: "tu_throw",
        content: [{ type: "text", text: "unexpected boom" }],
        is_error: true,
      },
    ]);

    // 4. MCP allow success & failure -> agent.mcp_tool_result + mcp_tool_use_id
    expect(
      await driver.runConfirmedAllow({
        family: "mcp",
        toolUseId: "tu_mcp_ok",
        toolName: "mcp__github__get",
        execute: async () => "ok",
      }),
    ).toEqual([
      {
        type: "agent.mcp_tool_result",
        mcp_tool_use_id: "tu_mcp_ok",
        parent_event_id: "tu_mcp_ok",
        content: [{ type: "text", text: "ok" }],
      },
    ]);

    expect(
      await driver.runConfirmedAllow({
        family: "mcp",
        toolUseId: "tu_mcp_err",
        toolName: "mcp__github__get",
        execute: async () => { throw new Error("mcp 500"); },
      }),
    ).toEqual([
      {
        type: "agent.mcp_tool_result",
        mcp_tool_use_id: "tu_mcp_err",
        parent_event_id: "tu_mcp_err",
        content: [{ type: "text", text: "mcp 500" }],
        is_error: true,
      },
    ]);

    // 5. dispatched_unknown -> canonical error result with is_error: true
    expect(
      await driver.runConfirmedAllow({
        family: "builtin",
        toolUseId: "tu_unknown",
        toolName: "bash",
        execute: async () => { throw Object.assign(new Error("transport cut"), { outcome: "dispatched_unknown" }); },
      }),
    ).toEqual([
      {
        type: "agent.tool_result",
        tool_use_id: "tu_unknown",
        parent_event_id: "tu_unknown",
        content: [{ type: "text", text: DISPATCHED_UNKNOWN_TOOL_RESULT_TEXT }],
        is_error: true,
      },
    ]);

    // 6. Deny confirmation (default message + custom message, builtin + MCP)
    expect(
      await driver.runConfirmedDeny({
        family: "builtin",
        toolUseId: "tu_deny_default",
        toolName: "bash",
      }),
    ).toEqual([
      {
        type: "agent.tool_result",
        tool_use_id: "tu_deny_default",
        parent_event_id: "tu_deny_default",
        content: [{ type: "text", text: `Denied: ${DEFAULT_TOOL_DENY_MESSAGE}` }],
        is_error: true,
      },
    ]);

    expect(
      await driver.runConfirmedDeny({
        family: "mcp",
        toolUseId: "tu_deny_mcp",
        toolName: "mcp__github__delete",
        denyMessage: "prod protected",
      }),
    ).toEqual([
      {
        type: "agent.mcp_tool_result",
        mcp_tool_use_id: "tu_deny_mcp",
        parent_event_id: "tu_deny_mcp",
        content: [{ type: "text", text: "Denied: prod protected" }],
        is_error: true,
      },
    ]);

    // 7. Custom tool projection preserves multimodal ContentBlock[] and is_error: true
    expect(
      driver.projectCustomToolResult({
        customToolUseId: "tu_custom_1",
        content: [
          { type: "text", text: "custom failed" },
          { type: "image", source: { type: "url", url: "https://example.com/a.png" } },
        ],
        isError: true,
      }),
    ).toEqual({
      type: "agent.tool_result",
      tool_use_id: "tu_custom_1",
      parent_event_id: "tu_custom_1",
      content: [
        { type: "text", text: "custom failed" },
        { type: "image", source: { type: "url", url: "https://example.com/a.png" } },
      ],
      is_error: true,
    });

    // 8. Duplicate / late worker settle emits exactly one canonical tool_result
    expect(
      await driver.runWorkerReceipt({
        family: "mcp",
        toolUseId: "tu_worker_dup",
        content: [{ type: "text", text: "first" }],
        isError: false,
        duplicate: true,
      }),
    ).toEqual([
      {
        type: "agent.mcp_tool_result",
        mcp_tool_use_id: "tu_worker_dup",
        parent_event_id: "tu_worker_dup",
        content: [{ type: "text", text: "first" }],
      },
    ]);

    // 9. Missing executable tool emits canonical error result
    expect(
      await driver.runConfirmedAllow({
        family: "builtin",
        toolUseId: "tu_missing",
        toolName: "nonexistent",
      }),
    ).toEqual([
      {
        type: "agent.tool_result",
        tool_use_id: "tu_missing",
        parent_event_id: "tu_missing",
        content: [{ type: "text", text: "Confirmed tool nonexistent is not executable" }],
        is_error: true,
      },
    ]);

    // 10. Fence loss rethrows and emits zero results
    const lost = new SessionExecutionLostError("lease stolen");
    await expect(
      driver.runConfirmedAllow({
        family: "builtin",
        toolUseId: "tu_fence",
        toolName: "bash",
        execute: async () => { throw lost; },
      }),
    ).rejects.toBe(lost);
  });

  it("emits identical interrupted placeholders through ManagedNodeHarnessRuntime broadcast port", async () => {
    const output: Record<string, unknown>[] = [];
    let nextId = 0;
    const runtime = new ManagedNodeHarnessRuntime({
      initialEvents: [],
      events: [],
      sandbox: {} as SandboxExecutor,
      output: async (frame) => { output.push(frame as Record<string, unknown>); },
      clock: { now: () => new Date("2026-12-08T10:00:00.000Z") },
      ids: { nextEventId: () => `ev_int_${++nextId}` },
    });

    emitInterruptedToolResult(runtime, { family: "builtin", toolUseId: "tu_int_b" });
    emitInterruptedToolResult(runtime, { family: "mcp", toolUseId: "tu_int_m" });
    // Duplicate interrupted close is a no-op
    expect(emitInterruptedToolResult(runtime, { family: "builtin", toolUseId: "tu_int_b" })).toBeNull();
    await runtime.drain();

    expect(output.map(canonicalToolResultPayload)).toEqual([
      {
        type: "agent.tool_result",
        tool_use_id: "tu_int_b",
        parent_event_id: "tu_int_b",
        content: [{ type: "text", text: INTERRUPTED_TOOL_RESULT_TEXT }],
        is_error: true,
      },
      {
        type: "agent.mcp_tool_result",
        mcp_tool_use_id: "tu_int_m",
        parent_event_id: "tu_int_m",
        content: [{ type: "text", text: INTERRUPTED_TOOL_RESULT_TEXT }],
        is_error: true,
      },
    ]);
  });
});
