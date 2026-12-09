import type { Api, Model, Models } from "@earendil-works/pi-ai";
import type { SessionEvent, UserMessageEvent } from "@open-managed-agents/shared";
import { describe, expect, it, vi } from "vitest";
import type { HarnessContext } from "../src/interface";
import {
  AcpRecoveryFenceError,
  buildAcpSemanticRecoveryPrompt,
  createPiRecoverySummarizer,
  rebuildAcpContext,
  recoverAcpContext,
  renderAcpRecoveryPrompt,
  selectAcpRecoveryWindow,
  type AcpCompactionBoundaryPayload,
  type AcpRecoveryEvent,
} from "../src/acp-recovery";

describe("ACP semantic recovery prompt", () => {
  it("does not describe a failed builtin outcome as completed during native recovery", () => {
    const prompt = buildAcpSemanticRecoveryPrompt([
      { id: "effect", type: "agent.tool_use", name: "bash", input: { command: "secret-input" } },
      { type: "agent.tool_result", tool_use_id: "effect", content: "outcome unknown; may have committed", is_error: true },
    ], user("continue"), { reason: "execution-lost" });
    expect(prompt).not.toContain("Completed tool bash");
    expect(prompt).toContain("Failed tool bash");
    expect(prompt).not.toContain("secret-input");
  });

  it("uses only consumed non-cancelled CF inputs while retaining all legal history", () => {
    const current = user("current legal input", "current");
    const events = [
      user("consumed original request"),
      { ...user("future pending instruction"), _queued: true },
      { ...user("cancelled instruction"), cancelled_at_ms: 1 },
      user("consumed later reply"),
      current,
    ] as SessionEvent[];
    const prompt = buildAcpSemanticRecoveryPrompt(events, current, { reason: "execution-lost" });
    expect(prompt).toContain("consumed original request");
    expect(prompt).toContain("consumed later reply");
    expect(prompt).toContain("current legal input");
    expect(prompt).not.toContain("future pending instruction");
    expect(prompt).not.toContain("cancelled instruction");
  });

  it("honors the last compaction boundary and emits the current request once", () => {
    const current = user("continue", "current");
    const events: SessionEvent[] = [
      user("discarded history"),
      {
        type: "agent.thread_context_compacted",
        original_message_count: 12,
        compacted_message_count: 1,
        summary: [{ type: "text", text: "the repository was initialized" }],
      },
      {
        type: "agent.message",
        content: [{ type: "text", text: "ready for the next change" }],
      },
      current,
    ];

    const prompt = buildAcpSemanticRecoveryPrompt(events, current, {
      reason: "native-state-missing",
    });

    expect(prompt).toContain("<conversation-summary>");
    expect(prompt).toContain("the repository was initialized");
    expect(prompt).toContain("Assistant: ready for the next change");
    expect(prompt).not.toContain("discarded history");
    expect(prompt.match(/continue/g)).toHaveLength(1);
  });

  it("preserves an earlier user turn that happens to equal the current text", () => {
    const prompt = buildAcpSemanticRecoveryPrompt(
      [user("retry the build")],
      user("retry the build"),
      { reason: "native-state-missing" },
    );

    expect(prompt.match(/retry the build/g)).toHaveLength(2);
  });

  it("keeps attachment references without embedding their bytes", () => {
    const prompt = buildAcpSemanticRecoveryPrompt([
      {
        type: "user.message",
        content: [
          { type: "text", text: "inspect these" },
          { type: "image", source: { type: "file", file_id: "file_image" } },
          {
            type: "document",
            title: "spec",
            source: { type: "file", file_id: "file_spec" },
          },
        ],
      },
    ], user("continue"), { reason: "native-state-missing" });

    expect(prompt).toContain("[image: file_image]");
    expect(prompt).toContain("[document spec: file_spec]");
  });

  it("serializes completed built-in, MCP, and custom tool outcomes without inputs", () => {
    const prompt = buildAcpSemanticRecoveryPrompt([
      {
        type: "agent.tool_use",
        id: "builtin",
        name: "write",
        input: { command: "never-copy-this-input" },
      },
      {
        type: "agent.tool_use",
        name: "missing-id",
        input: {},
      },
      {
        type: "agent.tool_result",
        tool_use_id: "builtin",
        content: [
          { type: "text", text: "wrote file" },
          { type: "image", source: { type: "url", url: "https://example.test/a.png" } },
        ],
      },
      {
        type: "agent.mcp_tool_use",
        id: "mcp-ok",
        mcp_server_name: "github",
        name: "create_issue",
        input: { title: "never-copy-this-title" },
      },
      {
        type: "agent.mcp_tool_use",
        id: "mcp-incomplete",
        name: "no_server",
        input: {},
      },
      {
        type: "agent.mcp_tool_result",
        mcp_tool_use_id: "mcp-ok",
        content: "issue 42 created",
      },
      {
        type: "agent.mcp_tool_result",
        mcp_tool_use_id: "missing-use",
        content: "request rejected",
        is_error: true,
      },
      {
        type: "agent.mcp_tool_result",
        mcp_tool_use_id: "mcp-ok",
        content: [{ type: "text", text: "mcp array payload" }],
      },
      {
        type: "agent.custom_tool_use",
        id: "custom",
        name: "deploy",
        input: { token: "never-copy-this-token" },
      },
      {
        type: "user.custom_tool_result",
        custom_tool_use_id: "custom",
        content: [{
          type: "document",
          source: { type: "url", url: "https://example.test/deploy.log" },
        }],
      },
      { type: "agent.message", content: [] },
      { type: "session.status_running" },
    ] as SessionEvent[], user("continue"), { reason: "native-state-missing" });

    expect(prompt).toContain("Completed tool write: wrote file");
    expect(prompt).toContain("[image: https://example.test/a.png]");
    expect(prompt).toContain("Completed tool github/create_issue: issue 42 created");
    expect(prompt).toContain("Completed tool github/create_issue: mcp array payload");
    expect(prompt).toContain("Failed tool unknown: request rejected");
    expect(prompt).toContain("Completed tool deploy: [document: https://example.test/deploy.log]");
    expect(prompt).not.toContain("never-copy-this");
  });

  it("never drops older history or truncates a huge current request via character slicing", () => {
    const events = Array.from({ length: 12 }, (_, index) =>
      user(`history-${index}-${"x".repeat(120)}`)
    );
    events.push({
      type: "user.message",
      content: [{ type: "text", text: "" }],
    });

    const prompt = buildAcpSemanticRecoveryPrompt(
      events,
      user(`current-${"y".repeat(4_000)}`),
      { reason: "native-state-missing", maxCharacters: 1_024 },
    );

    expect(prompt).not.toContain("earlier history omitted");
    expect(prompt).not.toContain("[current request truncated]");
    expect(prompt).toContain("history-0-");
    expect(prompt).toContain("history-11-");
    expect(prompt).toContain(`current-${"y".repeat(4_000)}`);
    expect(prompt).toContain("</openma-recovery>");
  });

  it("uses the full payload for the current request when no history remains", () => {
    const current = user("only current", "current-only");

    const prompt = buildAcpSemanticRecoveryPrompt([current], current, {
      reason: "native-state-missing",
      maxCharacters: 1_024,
    });

    expect(prompt).not.toContain("User: only current");
    expect(prompt).toContain("Current request:\nonly current");
  });

  it("matches a durably reloaded current message by id rather than text", () => {
    const persisted = user("same bytes", "durable-current");
    const reloaded = user("same bytes", "durable-current");

    const prompt = buildAcpSemanticRecoveryPrompt(
      [user("earlier"), persisted],
      reloaded,
      { reason: "native-state-missing" },
    );

    expect(prompt.match(/same bytes/g)).toHaveLength(1);
    expect(prompt).toContain("User: earlier");
  });

  it("ignores empty compaction records and uses the previous usable summary", () => {
    const prompt = buildAcpSemanticRecoveryPrompt([
      user("discarded"),
      {
        type: "agent.thread_context_compacted",
        original_message_count: 4,
        compacted_message_count: 1,
        summary: [{ type: "text", text: "usable summary" }],
      },
      user("after summary"),
      {
        type: "agent.thread_context_compacted",
        original_message_count: 2,
        compacted_message_count: 0,
        summary: [],
      },
    ], user("continue"), { reason: "native-state-missing" });

    expect(prompt).toContain("usable summary");
    expect(prompt).toContain("User: after summary");
    expect(prompt).not.toContain("discarded");
  });

  it("treats a compaction record without a summary as unusable", () => {
    const prompt = buildAcpSemanticRecoveryPrompt([
      user("history remains"),
      {
        type: "agent.thread_context_compacted",
        original_message_count: 1,
        compacted_message_count: 0,
      },
    ] as SessionEvent[], user("continue"), { reason: "native-state-missing" });

    expect(prompt).toContain("User: history remains");
  });

  it("omits empty or malformed non-array tool/message content safely", () => {
    const prompt = buildAcpSemanticRecoveryPrompt([
      { type: "user.message", content: "not-an-array" },
      { type: "agent.message", content: "not-an-array" },
      { type: "agent.tool_result", content: 123 },
      { type: "agent.mcp_tool_result", content: 123 },
      { type: "user.custom_tool_result", content: "not-an-array" },
      {
        type: "agent.tool_result",
        tool_use_id: "missing-string-tool",
        content: "string result",
      },
      {
        type: "agent.tool_result",
        tool_use_id: "empty-built-in",
        content: "   ",
      },
      {
        type: "agent.mcp_tool_result",
        mcp_tool_use_id: "empty-mcp",
        content: "   ",
      },
      {
        type: "user.custom_tool_result",
        custom_tool_use_id: "empty-custom",
        content: [],
      },
      {
        type: "user.custom_tool_result",
        custom_tool_use_id: "missing-custom-tool",
        content: [{ type: "text", text: "custom result" }],
      },
    ] as unknown as SessionEvent[], user("continue"), { reason: "native-state-missing" });

    expect(prompt).toContain("Completed tool unknown: string result");
    expect(prompt).toContain("Completed tool unknown: custom result");
    expect(prompt).not.toContain("empty-built-in");
    expect(prompt).not.toContain("empty-mcp");
    expect(prompt).not.toContain("empty-custom");
  });

  it("keeps media type labels when an attachment has no durable reference", () => {
    const prompt = buildAcpSemanticRecoveryPrompt([
      {
        type: "user.message",
        content: [
          { type: "image", source: { type: "file" } },
          { type: "document", source: { type: "file" } },
        ],
      },
    ] as SessionEvent[], user("continue"), { reason: "native-state-missing" });

    expect(prompt).toContain("User: [image]\n[document]");
  });
});

describe("selectAcpRecoveryWindow canonical compaction window selection", () => {
  it("selects latest valid same-thread compaction summary and all subsequent events by source_position", () => {
    const events: AcpRecoveryEvent[] = [
      positioned("u1", "user.message", 1, 0, [{ type: "text", text: "turn 1" }]),
      positioned("a1", "agent.message", 2, 0, [{ type: "text", text: "reply 1" }]),
      // Current/interleaved input landed at (3,0) BEFORE compaction event at (5,0)
      positioned("u2", "user.message", 3, 0, [{ type: "text", text: "turn 2 earlier in array" }]),
      positioned("a2", "agent.message", 4, 0, [{ type: "text", text: "reply 2" }]),
      // Wrong-thread compaction is ignored
      {
        id: "comp_other_thread",
        type: "agent.thread_context_compacted",
        session_thread_id: "sthr_child",
        source_position: { revision: 5, index: 0 },
        summary: [{ type: "text", text: "wrong thread summary" }],
      },
      // Valid compaction covering (1,0)..(2,0) appended at (6,0) AFTER (3,0) and (4,0)!
      {
        id: "comp_valid",
        type: "agent.thread_context_compacted",
        session_thread_id: "sthr_primary",
        source_position: { revision: 6, index: 0 },
        summary: [{ type: "text", text: "summary through reply 1" }],
        coverage: {
          session_thread_id: "sthr_primary",
          from_revision: 1,
          from_index: 0,
          through_revision: 2,
          through_index: 0,
          through_event_id: "a1",
          snapshot_revision: 3,
          snapshot_index: 0,
        },
      },
      // Unpositioned event after boundary is also retained
      { type: "agent.message", content: [{ type: "text", text: "unpositioned tail" }] },
    ];

    const window = selectAcpRecoveryWindow(events);

    expect(window.summary).toBe("summary through reply 1");
    expect(window.historyLines).toEqual([
      "User: turn 2 earlier in array",
      "Assistant: reply 2",
      "Assistant: unpositioned tail",
    ]);
    expect(window.coverageRange).toEqual({
      fromPosition: { revision: 1, index: 0 },
      throughPosition: { revision: 4, index: 0 },
      throughEventId: "a2",
    });
    expect(window.snapshotPosition).toEqual({ revision: 6, index: 0 });
  });

  it("ignores malformed, wrong-thread, future, mismatched-target, stale, and regressive compaction boundaries", () => {
    const events: AcpRecoveryEvent[] = [
      // Unpositioned event before any valid boundary (skipped once valid coverage boundary applies)
      { type: "user.message", content: [{ type: "text", text: "unpositioned before boundary" }] },
      positioned("u1", "user.message", 1, 0, [{ type: "text", text: "first" }]),
      positioned("a1", "agent.message", 2, 0, [{ type: "text", text: "reply-1" }]),
      {
        id: "cancelled_event",
        type: "agent.message",
        cancelled_at_ms: 100,
        source_position: { revision: 2, index: 1 },
        content: [{ type: "text", text: "cancelled" }],
      },
      {
        id: "child_event",
        type: "agent.message",
        sessionThreadId: "sthr_other",
        source_position: { revision: 2, index: 2 },
        content: [{ type: "text", text: "child" }],
      },
      positioned("u2", "user.message", 3, 0, [{ type: "text", text: "second" }]),
      positioned("a2", "agent.message", 4, 0, [{ type: "text", text: "reply-2" }]),
      // Valid compaction #1 covering through a2 (4,0), camelCase coverage shape
      {
        id: "comp_good_1",
        type: "agent.thread_context_compacted",
        source_position: { revision: 5, index: 0 },
        summary: [{ type: "text", text: "valid frontier 4:0 (first)" }],
        coverage: {
          sessionThreadId: "sthr_primary",
          fromRevision: 1,
          fromIndex: 0,
          throughRevision: 4,
          throughIndex: 0,
          throughEventId: "a2",
          snapshotRevision: 4,
          snapshotIndex: 0,
        },
      },
      // Tie on frontier 4:0 at later index wins
      {
        id: "comp_good_tie",
        type: "agent.thread_context_compacted",
        source_position: { revision: 5, index: 1 },
        summary: [{ type: "text", text: "valid frontier 4:0 (tie winner)" }],
        coverage: {
          session_thread_id: "sthr_primary",
          from_revision: 1,
          from_index: 0,
          through_revision: 4,
          through_index: 0,
          through_event_id: "a2",
          snapshot_revision: 4,
          snapshot_index: 0,
        },
      },
      // Regressive compaction covering only through a1 (2,0) MUST NOT overwrite 4:0
      {
        id: "comp_regressive",
        type: "agent.thread_context_compacted",
        source_position: { revision: 6, index: 0 },
        summary: [{ type: "text", text: "regressive older frontier" }],
        coverage: {
          session_thread_id: "sthr_primary",
          from_revision: 1,
          from_index: 0,
          through_revision: 2,
          through_index: 0,
          through_event_id: "a1",
          snapshot_revision: 4,
          snapshot_index: 0,
        },
      },
      // Malformed coverage variants (null, array, missing ids, bad numbers, reversed order)
      { id: "c_null", type: "agent.thread_context_compacted", summary: [{ type: "text", text: "x" }], coverage: null },
      { id: "c_arr", type: "agent.thread_context_compacted", summary: [{ type: "text", text: "x" }], coverage: [] },
      { id: "c_empty", type: "agent.thread_context_compacted", summary: [{ type: "text", text: "x" }], coverage: {} },
      {
        id: "c_bad_order",
        type: "agent.thread_context_compacted",
        summary: [{ type: "text", text: "x" }],
        coverage: {
          session_thread_id: "sthr_primary",
          from_revision: 5,
          from_index: 0,
          through_revision: 4,
          through_index: 0,
          through_event_id: "a2",
          snapshot_revision: 5,
          snapshot_index: 0,
        },
      },
      {
        id: "c_through_after_snapshot",
        type: "agent.thread_context_compacted",
        summary: [{ type: "text", text: "x" }],
        coverage: {
          session_thread_id: "sthr_primary",
          from_revision: 1,
          from_index: 0,
          through_revision: 4,
          through_index: 0,
          through_event_id: "a2",
          snapshot_revision: 3,
          snapshot_index: 0,
        },
      },
      // Coverage thread mismatch
      {
        id: "c_thread_mismatch",
        type: "agent.thread_context_compacted",
        session_thread_id: "sthr_primary",
        summary: [{ type: "text", text: "x" }],
        coverage: {
          session_thread_id: "sthr_other",
          from_revision: 1,
          from_index: 0,
          through_revision: 4,
          through_index: 0,
          through_event_id: "a2",
          snapshot_revision: 4,
          snapshot_index: 0,
        },
      },
      // Future through_position >= compaction event position
      {
        id: "c_future_through",
        type: "agent.thread_context_compacted",
        source_position: { revision: 7, index: 0 },
        summary: [{ type: "text", text: "x" }],
        coverage: {
          session_thread_id: "sthr_primary",
          from_revision: 1,
          from_index: 0,
          through_revision: 7,
          through_index: 0,
          through_event_id: "a2",
          snapshot_revision: 7,
          snapshot_index: 0,
        },
      },
      // Future snapshot_position >= compaction event position
      {
        id: "c_future_snapshot",
        type: "agent.thread_context_compacted",
        source_position: { revision: 7, index: 1 },
        summary: [{ type: "text", text: "x" }],
        coverage: {
          session_thread_id: "sthr_primary",
          from_revision: 1,
          from_index: 0,
          through_revision: 4,
          through_index: 0,
          through_event_id: "a2",
          snapshot_revision: 7,
          snapshot_index: 1,
        },
      },
      // Cancelled through_event_id target
      {
        id: "c_cancelled_target",
        type: "agent.thread_context_compacted",
        source_position: { revision: 8, index: 0 },
        summary: [{ type: "text", text: "x" }],
        coverage: {
          session_thread_id: "sthr_primary",
          from_revision: 1,
          from_index: 0,
          through_revision: 2,
          through_index: 1,
          through_event_id: "cancelled_event",
          snapshot_revision: 4,
          snapshot_index: 0,
        },
      },
      // Wrong-thread through_event_id target
      {
        id: "c_wrong_thread_target",
        type: "agent.thread_context_compacted",
        source_position: { revision: 8, index: 1 },
        summary: [{ type: "text", text: "x" }],
        coverage: {
          session_thread_id: "sthr_primary",
          from_revision: 1,
          from_index: 0,
          through_revision: 2,
          through_index: 2,
          through_event_id: "child_event",
          snapshot_revision: 4,
          snapshot_index: 0,
        },
      },
      // Mismatched position on through_event_id target
      {
        id: "c_wrong_pos_target",
        type: "agent.thread_context_compacted",
        source_position: { revision: 8, index: 2 },
        summary: [{ type: "text", text: "x" }],
        coverage: {
          session_thread_id: "sthr_primary",
          from_revision: 1,
          from_index: 0,
          through_revision: 3,
          through_index: 0,
          through_event_id: "a2",
          snapshot_revision: 4,
          snapshot_index: 0,
        },
      },
      // Missing through_event_id when earlier positioned events exist
      {
        id: "c_missing_target",
        type: "agent.thread_context_compacted",
        source_position: { revision: 8, index: 3 },
        summary: [{ type: "text", text: "x" }],
        coverage: {
          session_thread_id: "sthr_primary",
          from_revision: 1,
          from_index: 0,
          through_revision: 4,
          through_index: 0,
          through_event_id: "does_not_exist",
          snapshot_revision: 4,
          snapshot_index: 0,
        },
      },
      // Invalid source_position shape on normal event is ignored gracefully
      {
        id: "bad_pos_msg",
        type: "agent.message",
        source_position: [] as unknown as { revision?: unknown; index?: unknown },
        content: [{ type: "text", text: "tail after bad pos" }],
      },
      {
        id: "bad_pos_pair",
        type: "agent.message",
        source_position: { revision: 0, index: -1 },
        content: [{ type: "text", text: "tail after bad pair" }],
      },
      positioned("u3", "user.message", 9, 0, [{ type: "text", text: "after compactions" }]),
    ];

    const window = selectAcpRecoveryWindow(events, {
      snapshotPosition: { revision: 10, index: 0 },
    });

    expect(window.summary).toBe("valid frontier 4:0 (tie winner)");
    expect(window.historyLines).toEqual([
      "User: after compactions",
      "Assistant: tail after bad pos",
      "Assistant: tail after bad pair",
    ]);
    expect(window.snapshotPosition).toEqual({ revision: 10, index: 0 });
  });

  it("accepts a trimmed-prefix compaction whose through_event_id precedes all retained positioned events and tracks fromPosition from boundary.position", () => {
    const trimmed = selectAcpRecoveryWindow([
      {
        id: "comp_trimmed",
        type: "agent.thread_context_compacted",
        source_position: { revision: 5, index: 0 },
        summary: [{ type: "text", text: "trimmed prefix summary" }],
        coverage: {
          session_thread_id: "sthr_primary",
          from_revision: 1,
          from_index: 0,
          through_revision: 2,
          through_index: 0,
          through_event_id: "pruned_event",
          snapshot_revision: 2,
          snapshot_index: 0,
        },
      },
      positioned("u5", "user.message", 6, 0, [{ type: "text", text: "after trimmed" }]),
    ]);
    expect(trimmed.summary).toBe("trimmed prefix summary");
    expect(trimmed.historyLines).toEqual(["User: after trimmed"]);

    // Legacy compaction with source_position (no coverage object) uses boundary.position as fromPosition
    const legacy = selectAcpRecoveryWindow([
      {
        id: "comp_legacy_1",
        type: "agent.thread_context_compacted",
        source_position: { revision: 2, index: 0 },
        summary: [{ type: "text", text: "first legacy" }],
      },
      {
        id: "comp_legacy_2",
        type: "agent.thread_context_compacted",
        source_position: { revision: 3, index: 0 },
        summary: [{ type: "text", text: "second legacy" }],
      },
      positioned("u6", "user.message", 4, 0, [{ type: "text", text: "after legacy" }]),
    ]);
    expect(legacy.summary).toBe("second legacy");
    expect(legacy.coverageRange).toEqual({
      fromPosition: { revision: 3, index: 0 },
      throughPosition: { revision: 4, index: 0 },
      throughEventId: "u6",
    });

    // Unpositioned compaction compares by array index
    const unpositioned = selectAcpRecoveryWindow([
      { type: "agent.thread_context_compacted", summary: [{ type: "text", text: "first unpositioned" }] },
      { type: "agent.thread_context_compacted", summary: [{ type: "text", text: "second unpositioned" }] },
      positioned("u7", "user.message", 2, 0, [{ type: "text", text: "after unpositioned" }]),
    ]);
    expect(unpositioned.summary).toBe("second unpositioned");
    expect(unpositioned.coverageRange).toEqual({
      fromPosition: { revision: 2, index: 0 },
      throughPosition: { revision: 2, index: 0 },
      throughEventId: "u7",
    });
  });

  it("excludes exhausted turns with zero agent output while preserving turns that succeeded or produced output", () => {
    const events: AcpRecoveryEvent[] = [
      // Exhausted turn matched via consumed_by_execution_id (no output)
      {
        id: "bootstrap_s:0",
        type: "user.message",
        source_position: { revision: 1, index: 0, consumed_by_execution_id: "bootstrap_s:0" },
        content: [{ type: "text", text: "exhausted-consumed" }],
      },
      {
        id: "idle_1",
        type: "session.status_idle",
        stop_reason: { type: "retries_exhausted" },
        source_position: { revision: 2, index: 0, execution_id: "bootstrap_s:0" },
      },
      // Exhausted turn matched via source_position.execution_id (camelCase stopReason)
      {
        id: "u_exec",
        type: "user.message",
        source_position: { revision: 2, index: 1, execution_id: "turn_exec" },
        content: [{ type: "text", text: "exhausted-exec" }],
      },
      {
        id: "idle_exec",
        type: "session.status_idle",
        stopReason: { type: "retries_exhausted" },
        source_position: { revision: 2, index: 2, execution_id: "turn_exec" },
      },
      // Exhausted turn matched via event.id (no source_position)
      {
        id: "turn_by_id",
        type: "user.message",
        content: [{ type: "text", text: "exhausted-by-id" }],
      },
      {
        id: "idle_by_id",
        type: "session.status_idle",
        stop_reason: { type: "retries_exhausted" },
        source_position: { revision: 2, index: 3, execution_id: "turn_by_id" },
      },
      // User message with no id and non-object source_position still passes through
      {
        type: "user.message",
        source_position: null as unknown as { revision?: unknown; index?: unknown },
        content: [{ type: "text", text: "anonymous-user" }],
      },
      // Exhausted turn that DID emit agent output is preserved
      {
        id: "u_with_reply",
        type: "user.message",
        source_position: { revision: 3, index: 0, consumed_by_execution_id: "turn_replied" },
        content: [{ type: "text", text: "had-reply" }],
      },
      {
        id: "a_with_reply",
        type: "agent.message",
        source_position: { revision: 3, index: 1, execution_id: "turn_replied" },
        content: [{ type: "text", text: "partial reply" }],
      },
      {
        id: "a_no_exec",
        type: "agent.message",
        source_position: { revision: 3, index: 2, execution_id: "" },
        content: [{ type: "text", text: "unattributed reply" }],
      },
      {
        id: "idle_replied",
        type: "session.status_idle",
        stop_reason: { type: "retries_exhausted" },
        source_position: { revision: 3, index: 3, execution_id: "turn_replied" },
      },
      // Normal end_turn idle does not exclude its user message
      {
        id: "u_ok",
        type: "user.message",
        source_position: { revision: 4, index: 0, consumed_by_execution_id: "u_ok" },
        content: [{ type: "text", text: "completed-turn" }],
      },
      {
        id: "idle_ok",
        type: "session.status_idle",
        stop_reason: { type: "end_turn" },
        source_position: { revision: 4, index: 1, execution_id: "u_ok" },
      },
    ];

    const window = selectAcpRecoveryWindow(events);
    expect(window.historyLines).toEqual([
      "User: anonymous-user",
      "User: had-reply",
      "Assistant: partial reply",
      "Assistant: unattributed reply",
      "User: completed-turn",
    ]);
  });

  it("renders stale native-state headers and platform wrappers cleanly via structured builder", () => {
    const prompt = renderAcpRecoveryPrompt({
      reason: "native-state-stale",
      platformInstructions: "System policy\n",
      summary: "condensed state",
      historyLines: ["User: next step"],
      currentRequest: "finish task",
      compactionStatus: { state: "not_needed" },
    });
    expect(prompt).toMatch(/^<openma-platform>\nSystem policy\n<\/openma-platform>\n\n<openma-recovery version="1" reason="native-state-stale">/);
    expect(prompt).toContain("does not cover the latest canonical completed turn");
    expect(prompt).toContain("User: <conversation-summary>\ncondensed state\n</conversation-summary>");
    expect(prompt).toContain("Current request:\nfinish task\n</openma-recovery>");
  });
});

describe("recoverAcpContext and createPiRecoverySummarizer", () => {
  it("skips compaction when recovered window fits budget", async () => {
    const summarize = vi.fn();
    const result = await recoverAcpContext({
      events: [positioned("u1", "user.message", 1, 0, [{ type: "text", text: "hello" }])],
      currentRequest: "next",
      reason: "native-state-missing",
      budgetTokens: 4_000,
      summarize,
    });

    expect(summarize).not.toHaveBeenCalled();
    expect(result.compacted).toBe(false);
    expect(result.persisted).toBe(false);
    expect(result.exceedsLimit).toBe(false);
    expect(result.stillExceedsLimit).toBe(false);
    expect(result.prompt).toContain("User: hello");
    expect(result.prompt).toContain("Current request:\nnext");
  });

  it("compacts oversized recovered history using injected PiSummaryCompactionPolicy and persists exact coverage", async () => {
    const completeSimple = vi.fn(async () => ({
      role: "assistant" as const,
      content: [{ type: "text" as const, text: "Goal: ship feature.\nProgress: tests drafted." }],
      api: "anthropic-messages",
      provider: "anthropic",
      model: "claude-sonnet-4-6",
      usage: { input: 200, output: 30, cacheRead: 0, cacheWrite: 0, totalTokens: 230, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      stopReason: "stop" as const,
      timestamp: Date.now(),
    }));
    const model = fakePiModel();
    const summarizer = createPiRecoverySummarizer({
      models: { completeSimple } as unknown as Models,
      model,
      requestOptions: () => ({ maxTokens: 512 }),
    });

    const persistedBoundaries: AcpCompactionBoundaryPayload[] = [];
    const currentId = "u_current";
    const events: AcpRecoveryEvent[] = [
      {
        id: "comp_old",
        type: "agent.thread_context_compacted",
        source_position: { revision: 1, index: 0 },
        summary: [{ type: "text", text: "prior summary " + "p".repeat(600) }],
      },
      positioned("u1", "user.message", 2, 0, [{ type: "text", text: "duplicate-text " + "a".repeat(800) }]),
      positioned("a1", "agent.message", 3, 0, [{ type: "text", text: "assistant work " + "b".repeat(800) }]),
      positioned(currentId, "user.message", 4, 0, [{ type: "text", text: "duplicate-text" }]),
    ];

    const result = await recoverAcpContext({
      events,
      currentRequest: "duplicate-text",
      reason: "native-state-missing",
      excludeEventIds: new Set([currentId]),
      platformInstructions: "Pinned instructions",
      budgetTokens: 150,
      summarize: summarizer,
      persistCompaction: async (boundary) => {
        persistedBoundaries.push(boundary);
        return { status: "persisted" };
      },
    });

    expect(completeSimple).toHaveBeenCalledTimes(1);
    expect(result.compacted).toBe(true);
    expect(result.persisted).toBe(true);
    expect(result.exceedsLimit).toBe(true);
    expect(result.stillExceedsLimit).toBe(false);
    expect(result.prompt).toContain("<openma-platform>\nPinned instructions\n</openma-platform>");
    expect(result.prompt).toContain("Goal: ship feature.");
    expect(result.prompt).toContain("Current request:\nduplicate-text\n</openma-recovery>");
    expect(persistedBoundaries).toHaveLength(1);
    expect(persistedBoundaries[0]).toMatchObject({
      type: "agent.thread_context_compacted",
      session_thread_id: "sthr_primary",
      trigger: "auto",
      coverage: {
        session_thread_id: "sthr_primary",
        from_revision: 1,
        from_index: 0,
        through_revision: 3,
        through_index: 0,
        through_event_id: "a1",
        snapshot_revision: 4,
        snapshot_index: 0,
      },
    });
  });

  it("handles oversized recovery without compactable history, without summarizer, and on summarizer failure or empty output", async () => {
    const noHistory = await recoverAcpContext({
      events: [],
      currentRequest: "huge-request-" + "z".repeat(1_000),
      reason: "native-state-missing",
      budgetTokens: 50,
    });
    expect(noHistory.compacted).toBe(false);
    expect(noHistory.stillExceedsLimit).toBe(true);
    expect(noHistory.compactionError).toBe("no_compactable_history");
    expect(noHistory.prompt).toContain("huge-request-" + "z".repeat(1_000));
    expect(noHistory.prompt).toContain("Warning: Recovered history exceeded");

    const historyEvents = [positioned("u1", "user.message", 1, 0, [{ type: "text", text: "history-" + "h".repeat(800) }])];

    const noSummarizer = await recoverAcpContext({
      events: historyEvents,
      currentRequest: "keep-me-verbatim",
      reason: "native-state-missing",
      budgetTokens: 50,
    });
    expect(noSummarizer.compactionError).toBe("summarizer_unavailable");
    expect(noSummarizer.prompt).toContain("history-" + "h".repeat(800));
    expect(noSummarizer.prompt).toContain("keep-me-verbatim");

    const errorThrown = await recoverAcpContext({
      events: historyEvents,
      currentRequest: "keep-me-verbatim",
      reason: "native-state-missing",
      budgetTokens: 50,
      summarize: async () => { throw new Error("upstream 503"); },
    });
    expect(errorThrown.compactionError).toBe("summarizer_failed: upstream 503");
    expect(errorThrown.prompt).toContain("history-" + "h".repeat(800));

    const stringThrown = await recoverAcpContext({
      events: historyEvents,
      currentRequest: "keep-me-verbatim",
      reason: "native-state-missing",
      budgetTokens: 50,
      summarize: async () => { throw "raw-failure"; },
    });
    expect(stringThrown.compactionError).toBe("summarizer_failed: raw-failure");

    const emptySummary = await recoverAcpContext({
      events: historyEvents,
      currentRequest: "keep-me-verbatim",
      reason: "native-state-missing",
      budgetTokens: 50,
      summarize: async () => ({
        summary: [{ type: "text", text: "   " }],
        original_message_count: 1,
        compacted_message_count: 1,
        pre_tokens: 200,
      }),
    });
    expect(emptySummary.compactionError).toBe("empty_summary");

    const nullSummary = await recoverAcpContext({
      events: historyEvents,
      currentRequest: "keep-me-verbatim",
      reason: "native-state-missing",
      budgetTokens: 50,
      summarize: async () => null,
    });
    expect(nullSummary.compactionError).toBe("empty_summary");
  });

  it("respects abort signals and fenced compaction persistence outcomes", async () => {
    const historyEvents = [positioned("u1", "user.message", 1, 0, [{ type: "text", text: "long-" + "x".repeat(800) }])];
    const okSummary = async () => ({
      summary: [{ type: "text" as const, text: "short summary" }],
      original_message_count: 1,
      compacted_message_count: 1,
      pre_tokens: 250,
    });

    // Claim loss & interrupt throw AcpRecoveryFenceError
    await expect(recoverAcpContext({
      events: historyEvents,
      currentRequest: "next",
      reason: "native-state-missing",
      budgetTokens: 50,
      summarize: okSummary,
      persistCompaction: async () => ({ status: "fenced", reason: "claim_lost" }),
    })).rejects.toThrow(AcpRecoveryFenceError);

    await expect(recoverAcpContext({
      events: historyEvents,
      currentRequest: "next",
      reason: "native-state-missing",
      budgetTokens: 50,
      summarize: okSummary,
      persistCompaction: async () => ({ status: "fenced", reason: "interrupted" }),
    })).rejects.toMatchObject({ name: "AcpRecoveryFenceError", reason: "interrupted" });

    // Concurrent input / stale coverage / failed persistence retain usable context and report failure explicitly
    const concurrent = await recoverAcpContext({
      events: historyEvents,
      currentRequest: "next",
      reason: "native-state-missing",
      budgetTokens: 50,
      summarize: okSummary,
      persistCompaction: async () => ({ status: "fenced", reason: "concurrent_input" }),
    });
    expect(concurrent.compacted).toBe(false);
    expect(concurrent.persisted).toBe(false);
    expect(concurrent.compactionError).toBe("compaction_fenced: concurrent_input");
    expect(concurrent.prompt).toContain("long-" + "x".repeat(800));

    const failedPersist = await recoverAcpContext({
      events: historyEvents,
      currentRequest: "next",
      reason: "native-state-missing",
      budgetTokens: 50,
      summarize: okSummary,
      persistCompaction: async () => ({ status: "failed", message: "db timeout" }),
    });
    expect(failedPersist.compacted).toBe(false);
    expect(failedPersist.compactionError).toBe("compaction_persistence_failed: db timeout");

    // Without persistCompaction or with unpositioned history, compaction succeeds in-memory and reports stillExceedsLimit if huge request remains oversize
    const stillOversize = await recoverAcpContext({
      events: [user("unpositioned-long-" + "m".repeat(800))],
      currentRequest: "huge-current-" + "q".repeat(1_000),
      reason: "native-state-missing",
      budgetTokens: 100,
      maxCharacters: 500,
      summarize: okSummary,
    });
    expect(stillOversize.compacted).toBe(true);
    expect(stillOversize.persisted).toBe(false);
    expect(stillOversize.stillExceedsLimit).toBe(true);
    expect(stillOversize.coverage).toBeUndefined();
    expect(stillOversize.prompt).toContain("compacted_prompt_exceeds_budget");
    expect(stillOversize.prompt).toContain("huge-current-" + "q".repeat(1_000));

    // Still exceeds via maxCharacters even when token count fits budgetTokens
    const stillOversizeChars = await recoverAcpContext({
      events: [user("long-" + "m".repeat(500))],
      currentRequest: "medium-" + "q".repeat(400),
      reason: "native-state-missing",
      budgetTokens: 50_000,
      maxCharacters: 450,
      summarize: okSummary,
    });
    expect(stillOversizeChars.compacted).toBe(true);
    expect(stillOversizeChars.stillExceedsLimit).toBe(true);

    // Abort during summarize catch, post-summarize, and post-persist
    const abortCatch = new AbortController();
    await expect(recoverAcpContext({
      events: historyEvents,
      currentRequest: "next",
      reason: "native-state-missing",
      budgetTokens: 50,
      abortSignal: abortCatch.signal,
      summarize: async () => {
        abortCatch.abort(new Error("aborted-in-summarize"));
        throw new Error("transport cancelled");
      },
    })).rejects.toThrow("aborted-in-summarize");

    const abortAfterSummarize = new AbortController();
    await expect(recoverAcpContext({
      events: historyEvents,
      currentRequest: "next",
      reason: "native-state-missing",
      budgetTokens: 50,
      abortSignal: abortAfterSummarize.signal,
      summarize: async () => {
        abortAfterSummarize.abort(new Error("aborted-after-summarize"));
        return okSummary();
      },
    })).rejects.toThrow("aborted-after-summarize");

    const abortAfterPersist = new AbortController();
    await expect(recoverAcpContext({
      events: historyEvents,
      currentRequest: "next",
      reason: "native-state-missing",
      budgetTokens: 50,
      abortSignal: abortAfterPersist.signal,
      summarize: okSummary,
      persistCompaction: async () => {
        abortAfterPersist.abort(new Error("aborted-after-persist"));
        return { status: "persisted" };
      },
    })).rejects.toThrow("aborted-after-persist");
  });
});

describe("rebuildAcpContext", () => {
  it("throws when canonical history has no usable conversation", async () => {
    const current = user("only request", "u_only");
    const ctx = fakeHarnessContext({ events: [current], userMessage: current });
    await expect(rebuildAcpContext(ctx, "execution-lost")).rejects.toThrow("contains no usable conversation");
  });

  it("rebuilds from acpRecoveryHistory without pi and compacts with pi + broadcasts compaction boundary", async () => {
    const noPiCtx = fakeHarnessContext({
      acpRecoveryHistory: [user("earlier work")],
      userMessage: user("continue"),
    });
    const rebuiltNoPi = await rebuildAcpContext(noPiCtx, "native-state-missing");
    expect(rebuiltNoPi.compacted).toBe(false);
    expect(rebuiltNoPi.prompt).toContain("User: earlier work");
    expect(rebuiltNoPi.prompt).toContain("Current request:\ncontinue");

    const broadcasted: unknown[] = [];
    const completeSimple = vi.fn(async () => ({
      role: "assistant" as const,
      content: [{ type: "text" as const, text: "compacted summary via pi" }],
      api: "anthropic-messages",
      provider: "anthropic",
      model: "claude-sonnet-4-6",
      usage: { input: 500, output: 40, cacheRead: 0, cacheWrite: 0, totalTokens: 540, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      stopReason: "stop" as const,
      timestamp: Date.now(),
    }));
    const model = { ...fakePiModel(), contextWindow: 1_000, maxTokens: 500 };
    const current = user("finish", "u_cur");
    const piCtx = fakeHarnessContext({
      events: [
        positioned("u1", "user.message", 1, 0, [{ type: "text", text: "huge-history-" + "x".repeat(4_000) }]),
        current,
      ],
      userMessage: current,
      broadcast: (event) => broadcasted.push(event),
      pi: {
        models: { completeSimple } as unknown as Models,
        model,
      },
    });
    const rebuiltPi = await rebuildAcpContext(piCtx, "execution-lost");
    expect(rebuiltPi.compacted).toBe(true);
    expect(rebuiltPi.exceedsLimit).toBe(true);
    expect(rebuiltPi.prompt).toContain("compacted summary via pi");
    const compactionEvents = broadcasted.filter(
      (event): event is Record<string, unknown> =>
        typeof event === "object" && event !== null && (event as { type?: string }).type === "agent.thread_context_compacted",
    );
    expect(compactionEvents).toHaveLength(1);
    expect(compactionEvents[0]).toMatchObject({ type: "agent.thread_context_compacted" });
  });

  it("handles camelCase domain tool and attachment fields alongside failed custom tool results", () => {
    const window = selectAcpRecoveryWindow([
      {
        id: "u_attach",
        type: "user.message",
        content: [{ type: "document", title: "Spec", source: { fileId: "file_camel_1" } } as unknown as { type: "text"; text: string }],
      },
      { id: "t_builtin", type: "agent.tool_use", name: "bash" },
      { id: "r_builtin", type: "agent.tool_result", toolUseId: "t_builtin", isError: true, content: "exit 2" },
      { id: "r_builtin_missing", type: "agent.tool_result", content: "orphan builtin" },
      { id: "t_mcp", type: "agent.mcp_tool_use", mcpServerName: "github", name: "get_pr" },
      { id: "t_mcp_noserver", type: "agent.mcp_tool_use", name: "ignored" },
      { id: "r_mcp", type: "agent.mcp_tool_result", mcpToolUseId: "t_mcp", isError: false, content: "PR #686" },
      { id: "r_mcp_missing", type: "agent.mcp_tool_result", content: "orphan mcp" },
      { id: "t_custom", type: "agent.custom_tool_use", name: "deploy" },
      { id: "r_custom_str", type: "user.custom_tool_result", customToolUseId: "t_custom", isError: true, content: "rolled back" },
      { id: "r_custom_missing", type: "user.custom_tool_result", content: [{ type: "text", text: "orphan custom" }] },
      { id: "r_custom_malformed", type: "user.custom_tool_result", content: null as unknown as string },
    ]);

    expect(window.historyLines).toEqual([
      "User: [document Spec: file_camel_1]",
      "Failed tool bash: exit 2",
      "Completed tool unknown: orphan builtin",
      "Completed tool github/get_pr: PR #686",
      "Completed tool unknown: orphan mcp",
      "Failed tool deploy: rolled back",
      "Completed tool unknown: orphan custom",
    ]);
  });
});

function user(text: string, id?: string): UserMessageEvent {
  return {
    ...(id ? { id } : {}),
    type: "user.message",
    content: [{ type: "text", text }],
  };
}

function positioned(
  id: string,
  type: "user.message" | "agent.message",
  revision: number,
  index: number,
  content: Array<{ type: "text"; text: string }>,
): AcpRecoveryEvent {
  return {
    id,
    type,
    source_position: { revision, index },
    content,
  };
}

function fakePiModel(): Model<Api> {
  return {
    id: "claude-sonnet-4-6",
    name: "claude-sonnet-4-6",
    api: "anthropic-messages",
    provider: "anthropic",
    baseUrl: "https://api.anthropic.com",
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 200_000,
    maxTokens: 8_192,
  } as Model<Api>;
}

function fakeHarnessContext(input: {
  events?: SessionEvent[];
  acpRecoveryHistory?: SessionEvent[];
  userMessage: UserMessageEvent;
  broadcast?: (event: unknown) => void;
  pi?: { models: Models; model: Model<Api> };
}): HarnessContext {
  return {
    session_id: "sess_test",
    userMessage: input.userMessage,
    acpRecoveryHistory: input.acpRecoveryHistory,
    pi: input.pi as HarnessContext["pi"],
    runtime: {
      history: { getEvents: () => input.events ?? [] },
      broadcast: input.broadcast ?? (() => {}),
      abortSignal: new AbortController().signal,
    },
  } as unknown as HarnessContext;
}
