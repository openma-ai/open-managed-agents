import { describe, expect, it } from "vitest";
import { SessionExecutionLostError } from "../src/coordination";
import { UNKNOWN_TOOL_RESULT_TEXT } from "../src/history";
import {
  buildCustomToolResultProjection,
  buildDeniedToolConfirmationResultEvent,
  buildDispatchedUnknownWarningEvent,
  buildInterruptedToolResultEvent,
  buildToolResultEvent,
  classifyToolExecutionError,
  DEFAULT_TOOL_DENY_MESSAGE,
  DISPATCHED_UNKNOWN_TOOL_RESULT_TEXT,
  DISPATCHED_UNKNOWN_WARNING_MESSAGE,
  emitDeniedToolConfirmation,
  emitInterruptedToolResult,
  emitToolResult,
  emitWorkerToolResult,
  executeConfirmedToolViaBroadcast,
  formatDeniedToolMessage,
  hasDispatchedUnknownWarning,
  INTERRUPTED_TOOL_RESULT_TEXT,
  isMcpToolName,
  normalizeToolResultContentBlocks,
  resolveToolResultFamily,
  toolResultFamilyForToolName,
  toolResultFamilyForUseType,
  toToolRequestErrorResult,
  toToolResultDomainContentBlocks,
  toToolResultWireContentBlocks,
  type HarnessBroadcastPort,
  type ToolResultBroadcastEvent,
} from "../src/tool-result";
import {
  customToolResultTranscript,
  workerToolResultTranscript,
} from "../src/worker-continuation";

function makeBroadcastPort(initialEvents: object[] = [], sessionThreadId?: string) {
  const events: object[] = [...initialEvents];
  const emitted: ToolResultBroadcastEvent[] = [];
  const port: HarnessBroadcastPort = {
    ...(sessionThreadId ? { sessionThreadId } : {}),
    history: { getEvents: () => events },
    broadcast(event) {
      events.push(event);
      emitted.push(event);
    },
  };
  return { port, events, emitted };
}

class FakeToolFailureError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ToolFailureError";
  }
}

describe("shared tool-result contract (#412 / #413)", () => {
  it("makes stored tool text publishable when replaying an older worker result", () => {
    const text = "a\0b\uD83D";
    const expected = [{ type: "text", text: "a\uFFFDb\uFFFD" }];
    for (const value of [text, [{ type: "text", text }]]) {
      expect(toToolResultDomainContentBlocks(value)).toEqual(expected);
      expect(toToolResultWireContentBlocks(value)).toEqual(expected);
    }
  });

  it("classifies builtin vs MCP families consistently by tool name, use type, and history", () => {
    expect(isMcpToolName("mcp__github__list_issues")).toBe(true);
    expect(isMcpToolName("mcp_github_call")).toBe(true);
    expect(isMcpToolName("mcp_invoke")).toBe(false);
    expect(isMcpToolName("bash")).toBe(false);

    expect(toolResultFamilyForToolName("mcp__fs__read")).toBe("mcp");
    expect(toolResultFamilyForToolName("mcp_invoke")).toBe("builtin");
    expect(toolResultFamilyForUseType("agent.mcp_tool_use")).toBe("mcp");
    expect(toolResultFamilyForUseType("agent.tool_use")).toBe("builtin");
    expect(toolResultFamilyForUseType("agent.custom_tool_use")).toBe("builtin");

    const history = [
      { type: "agent.mcp_tool_use", id: "tu_mcp_1", name: "mcp__github__get" },
      { type: "agent.tool_use", id: "tu_bash_1", name: "bash" },
    ];
    expect(resolveToolResultFamily(history, "tu_mcp_1", "bash")).toBe("mcp");
    expect(resolveToolResultFamily(history, "tu_bash_1", "mcp__github__get")).toBe("builtin");
    expect(resolveToolResultFamily(history, "tu_missing", "mcp__slack__post")).toBe("mcp");
  });

  it("normalizes strings, multimodal blocks, MCP CallToolResult payloads, and fallbacks identically for wire and domain", () => {
    expect(toToolResultWireContentBlocks("ok")).toEqual([{ type: "text", text: "ok" }]);
    expect(toToolResultWireContentBlocks(undefined)).toEqual([{ type: "text", text: "" }]);
    expect(toToolResultDomainContentBlocks(undefined)).toEqual([{ type: "text", text: "" }]);

    const mcpPayload = {
      content: [
        { type: "text", text: "Screenshot" },
        { type: "image", data: "aGVsbG8=", mimeType: "image/png" },
      ],
    };
    expect(toToolResultWireContentBlocks(mcpPayload)).toEqual([
      { type: "text", text: "Screenshot" },
      { type: "image", source: { type: "base64", data: "aGVsbG8=", media_type: "image/png" } },
    ]);
    expect(toToolResultDomainContentBlocks(mcpPayload)).toEqual([
      { type: "text", text: "Screenshot" },
      { type: "image", source: { type: "base64", data: "aGVsbG8=", mediaType: "image/png" } },
    ]);

    const camelDoc = {
      type: "document",
      source: { type: "file", fileId: "file_123" },
      title: "Spec",
      context: "ctx",
    };
    expect(toToolResultWireContentBlocks([camelDoc])).toEqual([
      { type: "document", source: { type: "file", file_id: "file_123" }, title: "Spec", context: "ctx" },
    ]);
    expect(toToolResultDomainContentBlocks([camelDoc])).toEqual([camelDoc]);

    const searchBlock = {
      type: "search_result",
      citations: { enabled: true },
      content: [{ type: "text", text: "match" }],
      source: "https://example.com",
      title: "Example",
    };
    expect(toToolResultDomainContentBlocks([searchBlock])).toEqual([searchBlock]);
    expect(toToolResultWireContentBlocks([searchBlock])).toEqual([
      {
        type: "text",
        text: JSON.stringify({
          title: "Example",
          source: "https://example.com",
          content: [{ type: "text", text: "match" }],
          citations: { enabled: true },
        }),
      },
    ]);

    expect(toToolResultWireContentBlocks({ content: [], structuredContent: { count: 2 } })).toEqual([
      { type: "text", text: '{"count":2}' },
    ]);
    expect(normalizeToolResultContentBlocks(undefined)).toEqual([]);
    expect(normalizeToolResultContentBlocks([])).toEqual([]);
  });

  it("locks canonical wire shape: omits is_error on success, sets is_error: true only on failure", () => {
    const builtinOk = buildToolResultEvent({
      family: "builtin",
      toolUseId: "tu_1",
      content: [{ type: "text", text: "done" }],
      isError: false,
      sessionThreadId: "sthr_primary",
    });
    expect(builtinOk).toEqual({
      type: "agent.tool_result",
      tool_use_id: "tu_1",
      content: [{ type: "text", text: "done" }],
      parent_event_id: "tu_1",
    });
    expect("is_error" in builtinOk).toBe(false);
    expect("session_thread_id" in builtinOk).toBe(false);

    const mcpErr = buildToolResultEvent({
      family: "mcp",
      toolUseId: "tu_mcp_1",
      content: [{ type: "text", text: "Error: boom" }],
      isError: true,
      sessionThreadId: "sthr_child",
    });
    expect(mcpErr).toEqual({
      type: "agent.mcp_tool_result",
      mcp_tool_use_id: "tu_mcp_1",
      content: [{ type: "text", text: "Error: boom" }],
      parent_event_id: "tu_mcp_1",
      is_error: true,
      session_thread_id: "sthr_child",
    });
  });

  it("classifies ToolFailureError, unexpected throws, dispatched_unknown, fence loss, and abort identically", () => {
    const toolFailure = classifyToolExecutionError(new FakeToolFailureError("Error: exit code 2"));
    expect(toolFailure).toMatchObject({
      kind: "tool_failure",
      source: "tool_failure_error",
      isError: true,
      text: "Error: exit code 2",
      content: [{ type: "text", text: "Error: exit code 2" }],
    });

    const cause = new Error("ECONNREFUSED");
    const unexpected = classifyToolExecutionError(new Error("upstream failed", { cause }));
    expect(unexpected).toMatchObject({
      kind: "tool_failure",
      source: "unexpected_throw",
      isError: true,
      text: "upstream failed\ncause: ECONNREFUSED",
      content: [{ type: "text", text: "upstream failed\ncause: ECONNREFUSED" }],
    });

    const unknownErr = Object.assign(new Error("transport dropped"), { outcome: "dispatched_unknown" });
    expect(classifyToolExecutionError(unknownErr)).toMatchObject({
      kind: "dispatched_unknown",
      isError: true,
      outcome: "dispatched_unknown",
      text: DISPATCHED_UNKNOWN_TOOL_RESULT_TEXT,
    });

    const fenceLost = new SessionExecutionLostError("lease superseded");
    expect(classifyToolExecutionError(fenceLost)).toEqual({
      kind: "rethrow",
      reason: "fence_lost",
      error: fenceLost,
    });

    const cfFenceLost = Object.assign(new Error("stale fence"), { name: "ExecutionFenceLostError" });
    expect(classifyToolExecutionError(cfFenceLost)).toEqual({
      kind: "rethrow",
      reason: "fence_lost",
      error: cfFenceLost,
    });

    const aborted = new AbortController();
    aborted.abort("user.interrupt");
    const abortErr = new Error("interrupted");
    expect(classifyToolExecutionError(abortErr, { signal: aborted.signal })).toEqual({
      kind: "rethrow",
      reason: "aborted",
      error: abortErr,
    });

    expect(() => toToolRequestErrorResult(fenceLost)).toThrow(fenceLost);
    expect(() => toToolRequestErrorResult(abortErr, { signal: aborted.signal })).toThrow(abortErr);
    expect(toToolRequestErrorResult(unknownErr)).toEqual({
      status: "failed",
      isError: true,
      outcome: "dispatched_unknown",
      content: DISPATCHED_UNKNOWN_TOOL_RESULT_TEXT,
    });
    expect(toToolRequestErrorResult(new Error("boom"))).toEqual({
      status: "failed",
      isError: true,
      content: "boom",
    });
  });

  it("formats deny confirmations, custom tool projections, worker transcripts, and interrupted placeholders canonically", () => {
    expect(formatDeniedToolMessage(undefined)).toBe(`Denied: ${DEFAULT_TOOL_DENY_MESSAGE}`);
    expect(formatDeniedToolMessage("")).toBe(`Denied: ${DEFAULT_TOOL_DENY_MESSAGE}`);
    expect(formatDeniedToolMessage("   ")).toBe(`Denied: ${DEFAULT_TOOL_DENY_MESSAGE}`);
    expect(formatDeniedToolMessage("unsafe rm")).toBe("Denied: unsafe rm");

    expect(
      buildDeniedToolConfirmationResultEvent({
        family: "mcp",
        toolUseId: "tu_mcp_deny",
        denyMessage: "not allowed",
      }),
    ).toEqual({
      type: "agent.mcp_tool_result",
      mcp_tool_use_id: "tu_mcp_deny",
      parent_event_id: "tu_mcp_deny",
      content: [{ type: "text", text: "Denied: not allowed" }],
      is_error: true,
    });

    const customErr = buildCustomToolResultProjection({
      customToolUseId: "tu_custom_1",
      content: [
        { type: "text", text: "lookup failed" },
        { type: "image", source: { type: "url", url: "https://example.com/err.png" } },
      ],
      isError: true,
      transcriptOnly: true,
    });
    expect(customErr).toEqual({
      type: "agent.tool_result",
      tool_use_id: "tu_custom_1",
      parent_event_id: "tu_custom_1",
      content: [
        { type: "text", text: "lookup failed" },
        { type: "image", source: { type: "url", url: "https://example.com/err.png" } },
      ],
      is_error: true,
      transcript_only: true,
    });

    expect(
      customToolResultTranscript({
        custom_tool_use_id: "tu_custom_1",
        content: [{ type: "text", text: "bad" }],
        is_error: true,
      }),
    ).toEqual({
      type: "agent.tool_result",
      tool_use_id: "tu_custom_1",
      parent_event_id: "tu_custom_1",
      content: [{ type: "text", text: "bad" }],
      is_error: true,
      transcript_only: true,
    });

    expect(
      workerToolResultTranscript(
        { type: "user.tool_result", tool_use_id: "tu_w1", content: [{ type: "text", text: "ok" }], is_error: false },
        { mcp: true },
      ),
    ).toEqual({
      type: "agent.mcp_tool_result",
      mcp_tool_use_id: "tu_w1",
      parent_event_id: "tu_w1",
      content: [{ type: "text", text: "ok" }],
    });

    expect(buildInterruptedToolResultEvent({ family: "mcp", toolUseId: "tu_int_1" })).toEqual({
      type: "agent.mcp_tool_result",
      mcp_tool_use_id: "tu_int_1",
      parent_event_id: "tu_int_1",
      content: [{ type: "text", text: INTERRUPTED_TOOL_RESULT_TEXT }],
      is_error: true,
    });
    expect(INTERRUPTED_TOOL_RESULT_TEXT).toBe(UNKNOWN_TOOL_RESULT_TEXT);
  });

  it("enforces idempotency on duplicate settles and deduplicates dispatched_unknown warnings", () => {
    const { port, emitted, events } = makeBroadcastPort();
    const first = emitWorkerToolResult(port, {
      family: "builtin",
      toolUseId: "tu_dup",
      content: [{ type: "text", text: "outcome unknown" }],
      isError: true,
      outcome: "dispatched_unknown",
    });
    const second = emitWorkerToolResult(port, {
      family: "builtin",
      toolUseId: "tu_dup",
      content: [{ type: "text", text: "late duplicate" }],
      isError: false,
    });
    const deniedLate = emitDeniedToolConfirmation(port, {
      family: "builtin",
      toolUseId: "tu_dup",
      denyMessage: "late deny",
    });
    const interruptedLate = emitInterruptedToolResult(port, {
      family: "builtin",
      toolUseId: "tu_dup",
    });

    expect(first).not.toBeNull();
    expect(second).toBeNull();
    expect(deniedLate).toBeNull();
    expect(interruptedLate).toBeNull();
    expect(hasDispatchedUnknownWarning(events, "tu_dup")).toBe(true);
    expect(emitted).toEqual([
      buildDispatchedUnknownWarningEvent("tu_dup"),
      {
        type: "agent.tool_result",
        tool_use_id: "tu_dup",
        parent_event_id: "tu_dup",
        content: [{ type: "text", text: "outcome unknown" }],
        is_error: true,
      },
    ]);
    expect(emitted[0]).toMatchObject({ message: DISPATCHED_UNKNOWN_WARNING_MESSAGE });
  });

  it("executes confirmed tools via HarnessBroadcastPort across pending, success, failure, unknown, fence loss, and missing tool", async () => {
    // 1. Pending durable dispatch parks without premature tool_result
    const pendingRig = makeBroadcastPort();
    let markedWorker = 0;
    const parked = await executeConfirmedToolViaBroadcast({
      port: pendingRig.port,
      family: "builtin",
      toolUseId: "tu_park",
      toolName: "bash",
      args: { command: "ls" },
      dispatcher: {
        dispatch: async () => ({ status: "succeeded", isError: false, pending: true, content: "queued" }),
      },
      onPendingDispatch: () => { markedWorker += 1; },
    });
    expect(parked).toBe("dispatched");
    expect(markedWorker).toBe(1);
    expect(pendingRig.emitted).toEqual([]);

    // 2. Direct MCP success preserves multimodal blocks and omits is_error
    const mcpRig = makeBroadcastPort();
    const mcpStatus = await executeConfirmedToolViaBroadcast({
      port: mcpRig.port,
      family: "mcp",
      toolUseId: "tu_mcp_ok",
      toolName: "mcp__github__snapshot",
      args: {},
      tool: {
        execute: async () => ({
          content: [
            { type: "text", text: "rendered" },
            { type: "image", data: "Zm9v", mimeType: "image/png" },
          ],
        }),
      },
    });
    expect(mcpStatus).toBe("answered");
    expect(mcpRig.emitted).toEqual([
      {
        type: "agent.mcp_tool_result",
        mcp_tool_use_id: "tu_mcp_ok",
        parent_event_id: "tu_mcp_ok",
        content: [
          { type: "text", text: "rendered" },
          { type: "image", source: { type: "base64", data: "Zm9v", media_type: "image/png" } },
        ],
      },
    ]);

    // 3. Unexpected throw -> is_error: true (#359)
    const errRig = makeBroadcastPort();
    await executeConfirmedToolViaBroadcast({
      port: errRig.port,
      family: "builtin",
      toolUseId: "tu_throw",
      toolName: "bash",
      args: {},
      tool: { execute: async () => { throw new Error("sandbox crashed"); } },
    });
    expect(errRig.emitted).toEqual([
      {
        type: "agent.tool_result",
        tool_use_id: "tu_throw",
        parent_event_id: "tu_throw",
        content: [{ type: "text", text: "sandbox crashed" }],
        is_error: true,
      },
    ]);

    // 4. Fence lost rethrows and publishes zero results
    const fenceRig = makeBroadcastPort();
    const lost = new SessionExecutionLostError("lease stolen");
    await expect(
      executeConfirmedToolViaBroadcast({
        port: fenceRig.port,
        family: "builtin",
        toolUseId: "tu_fence",
        toolName: "bash",
        args: {},
        tool: { execute: async () => { throw lost; } },
      }),
    ).rejects.toBe(lost);
    expect(fenceRig.emitted).toEqual([]);

    // 5. Missing executable emits canonical error result
    const missingRig = makeBroadcastPort();
    await executeConfirmedToolViaBroadcast({
      port: missingRig.port,
      family: "builtin",
      toolUseId: "tu_missing",
      toolName: "ghost_tool",
      args: {},
    });
    expect(missingRig.emitted).toEqual([
      {
        type: "agent.tool_result",
        tool_use_id: "tu_missing",
        parent_event_id: "tu_missing",
        content: [{ type: "text", text: "Confirmed tool ghost_tool is not executable" }],
        is_error: true,
      },
    ]);

    // 6. Direct emitToolResult deduplication skips already-answered calls
    expect(
      emitToolResult(missingRig.port, {
        family: "builtin",
        toolUseId: "tu_missing",
        content: "late",
        isError: false,
        deduplicate: true,
      }),
    ).toBeNull();
    expect(missingRig.emitted).toHaveLength(1);
  });
});
