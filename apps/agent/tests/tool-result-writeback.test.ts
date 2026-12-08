import { describe, expect, it } from "vitest";
import { InMemoryHistory, ToolFailureError } from "@open-managed-agents/agent-harness";
import { SessionExecutionLostError, type SessionExecutionFence } from "@open-managed-agents/session-runtime-contract/coordination";
import {
  DEFAULT_TOOL_DENY_MESSAGE,
  DISPATCHED_UNKNOWN_TOOL_RESULT_TEXT,
  emitDeniedToolConfirmation,
  INTERRUPTED_TOOL_RESULT_TEXT,
} from "@open-managed-agents/session-runtime-contract/tool-result";
import { customToolResultTranscript } from "@open-managed-agents/session-runtime-contract/worker-continuation";
import type { SessionEvent, UserToolResultEvent } from "@open-managed-agents/shared";
import {
  closeSessionDoToolUsesAfterInterrupt,
  createSessionDoBroadcastPort,
} from "../src/runtime/session-host/turn-executor";
import {
  acceptToolResultEvent,
  executeConfirmedToolDispatch,
  type ToolResultHost,
} from "../src/runtime/tool-dispatch-worker";

function makeHistory(initial: SessionEvent[] = []): InMemoryHistory {
  const history = new InMemoryHistory();
  for (const event of initial) history.append(event);
  return history;
}

function stripEnvelope(event: SessionEvent): Record<string, unknown> {
  const { id: _id, processed_at: _ts, ...rest } = event as unknown as Record<string, unknown>;
  return rest;
}

describe("CF SessionDO unified tool-result contract & broadcast port (#412 / #413)", () => {
  it("routes confirmation execution through createSessionDoBroadcastPort with hook fan-out and fence enforcement", async () => {
    const history = makeHistory();
    const broadcastLog: SessionEvent[] = [];
    const hookLog: SessionEvent[] = [];
    let fenceValid = true;
    const fence: SessionExecutionFence = {
      workspaceId: "ws_1",
      sessionId: "sess_1",
      executionId: "exec_1",
      attemptId: "att_1",
      ownerId: "do_1",
      generation: 1,
      expiresAt: "2026-12-08T12:00:00.000Z",
    };

    const broadcastPort = createSessionDoBroadcastPort(
      {
        broadcastEvent: (ev) => broadcastLog.push(ev),
        fanOutToHooks: (ev) => hookLog.push(ev),
        isExecutionFenceCurrent: () => fenceValid,
      },
      { history, threadId: "sthr_primary", executionFence: fence },
    );

    // 1. Builtin success omits is_error and preserves multimodal blocks
    history.append({ type: "agent.tool_use", id: "tu_ok", name: "read", input: { file_path: "img.png" } } as SessionEvent);
    await executeConfirmedToolDispatch({
      allTools: {
        read: {
          execute: async () => ({
            content: [
              { type: "text", text: "loaded" },
              { type: "image", data: "YWJj", mimeType: "image/png" },
            ],
          }),
        },
      },
      pending: { toolCallId: "tu_ok", toolName: "read", args: { file_path: "img.png" } },
      dispatcher: undefined,
      parentSignal: undefined,
      markPendingAsWorker: () => {},
      broadcastPort,
    });

    expect(stripEnvelope(broadcastLog[0]!)).toEqual({
      type: "agent.tool_result",
      tool_use_id: "tu_ok",
      parent_event_id: "tu_ok",
      content: [
        { type: "text", text: "loaded" },
        { type: "image", source: { type: "base64", data: "YWJj", media_type: "image/png" } },
      ],
    });
    expect("is_error" in (broadcastLog[0] as Record<string, unknown>)).toBe(false);
    expect(hookLog).toHaveLength(1);

    // 2. MCP confirmation allow emits agent.mcp_tool_result with mcp_tool_use_id
    history.append({
      type: "agent.mcp_tool_use",
      id: "tu_mcp_1",
      mcp_server_name: "github",
      name: "mcp__github__list",
      input: {},
    } as SessionEvent);
    await executeConfirmedToolDispatch({
      allTools: {
        mcp__github__list: { execute: async () => "issue #412" },
      },
      pending: { toolCallId: "tu_mcp_1", toolName: "mcp__github__list", args: {} },
      dispatcher: undefined,
      parentSignal: undefined,
      markPendingAsWorker: () => {},
      broadcastPort,
    });
    expect(stripEnvelope(broadcastLog[1]!)).toEqual({
      type: "agent.mcp_tool_result",
      mcp_tool_use_id: "tu_mcp_1",
      parent_event_id: "tu_mcp_1",
      content: [{ type: "text", text: "issue #412" }],
    });

    // 3. ToolFailureError & unexpected throw both emit is_error: true (#359)
    await executeConfirmedToolDispatch({
      allTools: {
        bash: { execute: async () => { throw new ToolFailureError("Error: exit code 1"); } },
      },
      pending: { toolCallId: "tu_tfe", toolName: "bash", args: {} },
      dispatcher: undefined,
      parentSignal: undefined,
      markPendingAsWorker: () => {},
      broadcastPort,
    });
    expect(stripEnvelope(broadcastLog[2]!)).toEqual({
      type: "agent.tool_result",
      tool_use_id: "tu_tfe",
      parent_event_id: "tu_tfe",
      content: [{ type: "text", text: "Error: exit code 1" }],
      is_error: true,
    });

    await executeConfirmedToolDispatch({
      allTools: {
        bash: { execute: async () => { throw new Error("sandbox unavailable"); } },
      },
      pending: { toolCallId: "tu_throw", toolName: "bash", args: {} },
      dispatcher: undefined,
      parentSignal: undefined,
      markPendingAsWorker: () => {},
      broadcastPort,
    });
    expect(stripEnvelope(broadcastLog[3]!)).toEqual({
      type: "agent.tool_result",
      tool_use_id: "tu_throw",
      parent_event_id: "tu_throw",
      content: [{ type: "text", text: "sandbox unavailable" }],
      is_error: true,
    });

    // 4. Deny confirmation uses unified ContentBlock[] + default/custom deny text
    emitDeniedToolConfirmation(broadcastPort, {
      family: "mcp",
      toolUseId: "tu_deny_mcp",
      denyMessage: undefined,
    });
    expect(stripEnvelope(broadcastLog[4]!)).toEqual({
      type: "agent.mcp_tool_result",
      mcp_tool_use_id: "tu_deny_mcp",
      parent_event_id: "tu_deny_mcp",
      content: [{ type: "text", text: `Denied: ${DEFAULT_TOOL_DENY_MESSAGE}` }],
      is_error: true,
    });

    // 5. Fence loss throws ExecutionFenceLostError and emits ZERO stale events
    const countBeforeFenceLoss = broadcastLog.length;
    fenceValid = false;
    expect(() =>
      emitDeniedToolConfirmation(broadcastPort, {
        family: "builtin",
        toolUseId: "tu_stale",
        denyMessage: "should drop",
      }),
    ).toThrow(/fence/i);
    expect(broadcastLog).toHaveLength(countBeforeFenceLoss);
    expect(history.getEvents().some((e) => (e as { tool_use_id?: string }).tool_use_id === "tu_stale")).toBe(false);

    // 6. SessionExecutionLostError from tool execute rethrows without settling
    fenceValid = true;
    const lost = new SessionExecutionLostError("lease stolen");
    await expect(
      executeConfirmedToolDispatch({
        allTools: { bash: { execute: async () => { throw lost; } } },
        pending: { toolCallId: "tu_lost", toolName: "bash", args: {} },
        dispatcher: undefined,
        parentSignal: undefined,
        markPendingAsWorker: () => {},
        broadcastPort,
      }),
    ).rejects.toBe(lost);
    expect(broadcastLog).toHaveLength(countBeforeFenceLoss);
  });

  it("materializes durable worker receipts (builtin, MCP, dispatched_unknown) and ignores duplicate settles", async () => {
    const history = makeHistory([
      { type: "agent.tool_use", id: "tu_w_builtin", name: "bash", input: { command: "echo hi" } } as SessionEvent,
      {
        type: "agent.mcp_tool_use",
        id: "tu_w_mcp",
        mcp_server_name: "github",
        name: "mcp__github__create_issue",
        input: {},
      } as SessionEvent,
    ]);
    const transcripts: SessionEvent[] = [];
    const noEffectEvents: SessionEvent[] = [];
    const host: ToolResultHost = {
      processedNow: () => "2026-12-08T10:00:00.000Z",
      toolUseAlreadyAnswered: (id, h) =>
        h.getEvents().some(
          (e) =>
            (e.type === "agent.tool_result" && (e as { tool_use_id?: string }).tool_use_id === id)
            || (e.type === "agent.mcp_tool_result" && (e as { mcp_tool_use_id?: string }).mcp_tool_use_id === id),
        ),
      toolUseExists: (id, h) => h.getEvents().some((e) => (e as { id?: string }).id === id),
      acceptNoEffectAnswer: (ev) => {
        noEffectEvents.push(ev);
        return new Response(null, { status: 202 });
      },
      markAcceptedEventsProcessed: () => {},
      appendToolResultTranscript: (ev) => {
        history.append(ev);
        transcripts.push(ev);
      },
      enqueueQueueInputIfNew: () => true,
      broadcastPendingFrame: () => {},
      schedule: async () => {},
      dispatchEventQueue: async () => {},
    };

    const res1 = await acceptToolResultEvent(
      host,
      { type: "user.tool_result", tool_use_id: "tu_w_builtin", content: [{ type: "text", text: "hi" }], is_error: false },
      history,
    );
    expect(res1.status).toBe(202);

    // Duplicate settle for tu_w_builtin must be idempotent (no second agent.tool_result)
    const resDup = await acceptToolResultEvent(
      host,
      { type: "user.tool_result", tool_use_id: "tu_w_builtin", content: [{ type: "text", text: "duplicate" }], is_error: false },
      history,
    );
    expect(resDup.status).toBe(202);
    expect(noEffectEvents).toHaveLength(1);

    // MCP worker result with dispatched_unknown emits warning + agent.mcp_tool_result { is_error: true }
    const resMcp = await acceptToolResultEvent(
      host,
      {
        type: "user.tool_result",
        tool_use_id: "tu_w_mcp",
        content: [{ type: "text", text: DISPATCHED_UNKNOWN_TOOL_RESULT_TEXT }],
        is_error: true,
        outcome: "dispatched_unknown",
      } as unknown as UserToolResultEvent,
      history,
    );
    expect(resMcp.status).toBe(202);

    expect(transcripts.map(stripEnvelope)).toEqual([
      {
        type: "agent.tool_result",
        tool_use_id: "tu_w_builtin",
        parent_event_id: "tu_w_builtin",
        content: [{ type: "text", text: "hi" }],
      },
      expect.objectContaining({
        type: "session.warning",
        source: "tool_outcome_unknown",
        details: { outcome: "dispatched_unknown", tool_use_id: "tu_w_mcp" },
      }),
      {
        type: "agent.mcp_tool_result",
        mcp_tool_use_id: "tu_w_mcp",
        parent_event_id: "tu_w_mcp",
        content: [{ type: "text", text: DISPATCHED_UNKNOWN_TOOL_RESULT_TEXT }],
        is_error: true,
      },
    ]);
  });

  it("closes interrupted builtin and MCP tool uses and preserves custom tool multimodal + is_error", () => {
    const history = makeHistory([
      { type: "agent.tool_use", id: "tu_open_builtin", name: "bash", input: {} } as SessionEvent,
      { type: "agent.mcp_tool_use", id: "tu_open_mcp", mcp_server_name: "gh", name: "mcp__gh__get", input: {} } as SessionEvent,
      { type: "agent.tool_use", id: "tu_done", name: "read", input: {} } as SessionEvent,
      { type: "agent.tool_result", tool_use_id: "tu_done", content: [{ type: "text", text: "done" }] } as SessionEvent,
    ]);
    const broadcastLog: SessionEvent[] = [];
    const unparked: string[] = [];

    const closed = closeSessionDoToolUsesAfterInterrupt(
      {
        broadcastEvent: (ev) => broadcastLog.push(ev),
        broadcastEventIgnoringExecutionFence: (ev) => broadcastLog.push(ev),
        unparkCall: (_thread, id) => unparked.push(id),
      },
      history,
    );

    expect(closed).toBe(2);
    expect(unparked).toEqual(["tu_open_builtin", "tu_open_mcp"]);
    expect(broadcastLog.map(stripEnvelope)).toEqual([
      {
        type: "agent.tool_result",
        tool_use_id: "tu_open_builtin",
        parent_event_id: "tu_open_builtin",
        content: [{ type: "text", text: INTERRUPTED_TOOL_RESULT_TEXT }],
        is_error: true,
      },
      {
        type: "agent.mcp_tool_result",
        mcp_tool_use_id: "tu_open_mcp",
        parent_event_id: "tu_open_mcp",
        content: [{ type: "text", text: INTERRUPTED_TOOL_RESULT_TEXT }],
        is_error: true,
      },
    ]);

    const projectedCustom = customToolResultTranscript({
      custom_tool_use_id: "tu_custom_err",
      content: [
        { type: "text", text: "custom error" },
        { type: "image", source: { type: "base64", media_type: "image/png", data: "Zm9v" } } as unknown as { type: string; text?: string },
      ],
      is_error: true,
    });
    expect(projectedCustom).toEqual({
      type: "agent.tool_result",
      tool_use_id: "tu_custom_err",
      parent_event_id: "tu_custom_err",
      content: [
        { type: "text", text: "custom error" },
        { type: "image", source: { type: "base64", media_type: "image/png", data: "Zm9v" } },
      ],
      is_error: true,
      transcript_only: true,
    });
  });
});
