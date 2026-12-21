import Anthropic from "@anthropic-ai/sdk";
import { describe, expect, it } from "vitest";
import {
  createManagedDeltaState,
  isEphemeralDeltaFrameType,
  reduceManagedDeltaFrame,
  type ManagedDeltaState,
} from "./managed-stream";

function feedAll(
  frames: ReadonlyArray<Record<string, unknown>>,
  initial: ManagedDeltaState = createManagedDeltaState(),
) {
  let state = initial;
  const actions: Array<ReturnType<typeof reduceManagedDeltaFrame>["action"]> = [];
  for (const frame of frames) {
    const reduced = reduceManagedDeltaFrame(state, frame);
    state = reduced.state;
    if (reduced.action) actions.push(reduced.action);
  }
  return { state, actions };
}

describe("reduceManagedDeltaFrame", () => {
  it("correlates official event_start and event_delta frames (default index 0)", () => {
    let state: ManagedDeltaState = { kinds: new Map(), text: new Map() };

    state = reduceManagedDeltaFrame(state, {
      type: "event_start",
      event: { id: "msg_01", type: "agent.message" },
    }).state;
    const reduced = reduceManagedDeltaFrame(state, {
      type: "event_delta",
      event_id: "msg_01",
      delta: { type: "content_delta", content: { type: "text", text: "Hi" } },
    });

    expect(reduced.action).toEqual({
      type: "append",
      stream: "agent.message",
      id: "msg_01",
      index: 0,
      text: "Hi",
      content: "Hi",
      threadId: "sthr_primary",
    });
    expect(reduced.state.text.get("msg_01")).toBe("Hi");
  });

  it("keeps thinking deltas separate and closes on the canonical event", () => {
    let state = reduceManagedDeltaFrame(
      createManagedDeltaState(),
      {
        type: "event_start",
        event: { id: "think_01", type: "agent.thinking" },
      },
    ).state;
    state = reduceManagedDeltaFrame(state, {
      type: "event_delta",
      event_id: "think_01",
      delta: { type: "content_delta", content: { type: "text", text: "Reason" } },
    }).state;
    const reduced = reduceManagedDeltaFrame(state, {
      id: "think_01",
      type: "agent.thinking",
      processed_at: "2026-08-29T00:00:00.000Z",
    });

    expect(reduced.action).toEqual({
      type: "close",
      stream: "agent.thinking",
      id: "think_01",
      threadId: "sthr_primary",
    });
    expect(reduced.state.kinds.has("think_01")).toBe(false);
    expect(reduced.state.text.has("think_01")).toBe(false);
  });

  it("tracks multi-block delta.index cleanly without resetting on index 0 or mixing interleaved blocks", () => {
    const { state } = feedAll([
      { type: "event_start", event: { id: "msg_multi", type: "agent.message" } },
      { type: "event_delta", event_id: "msg_multi", delta: { type: "content_delta", index: 0, content: { type: "text", text: "First " } } },
      { type: "event_delta", event_id: "msg_multi", delta: { type: "content_delta", index: 2, content: { type: "text", text: "Third" } } },
      { type: "event_delta", event_id: "msg_multi", delta: { type: "content_delta", index: 0, content: { type: "text", text: "block" } } },
      { type: "event_delta", event_id: "msg_multi", delta: { type: "content_delta", index: 1, content: { type: "text", text: "Second " } } },
      { type: "event_delta", event_id: "msg_multi", delta: { type: "content_delta", index: 1, content: { type: "text", text: "block" } } },
    ]);

    expect(state.blocks?.get("msg_multi")?.get(0)).toBe("First block");
    expect(state.blocks?.get("msg_multi")?.get(1)).toBe("Second block");
    expect(state.blocks?.get("msg_multi")?.get(2)).toBe("Third");
    expect(state.text.get("msg_multi")).toBe("First block\nSecond block\nThird");
  });

  it("keeps interleaved event_ids isolated across concurrent message and thinking streams", () => {
    const { state } = feedAll([
      { type: "event_start", event: { id: "msg_a", type: "agent.message" } },
      { type: "event_start", event: { id: "think_a", type: "agent.thinking" } },
      { type: "event_start", event: { id: "msg_b", type: "agent.message" } },
      { type: "event_delta", event_id: "msg_a", delta: { type: "content_delta", index: 0, content: { type: "text", text: "Alpha-" } } },
      { type: "event_delta", event_id: "msg_b", delta: { type: "content_delta", index: 0, content: { type: "text", text: "Beta-" } } },
      { type: "event_delta", event_id: "think_a", delta: { type: "content_delta", index: 0, content: { type: "text", text: "Plan" } } },
      { type: "event_delta", event_id: "msg_a", delta: { type: "content_delta", index: 0, content: { type: "text", text: "1" } } },
      { type: "event_delta", event_id: "msg_b", delta: { type: "content_delta", index: 0, content: { type: "text", text: "2" } } },
    ]);

    expect(state.text.get("msg_a")).toBe("Alpha-1");
    expect(state.text.get("msg_b")).toBe("Beta-2");
    expect(state.text.get("think_a")).toBe("Plan");
  });

  it("ignores duplicate event_start while open and prevents resurrection from late deltas or starts after canonical close", () => {
    const opened = feedAll([
      { type: "event_start", event: { id: "msg_01", type: "agent.message" } },
      { type: "event_delta", event_id: "msg_01", delta: { type: "content_delta", index: 0, content: { type: "text", text: "Hello" } } },
      // Duplicate event_start while open must NOT wipe accumulated text.
      { type: "event_start", event: { id: "msg_01", type: "agent.message" } },
    ]);
    expect(opened.state.text.get("msg_01")).toBe("Hello");
    expect(opened.actions).toHaveLength(2);

    // Canonical event closes the preview.
    const closed = reduceManagedDeltaFrame(opened.state, {
      id: "msg_01",
      type: "agent.message",
      content: [{ type: "text", text: "Hello world" }],
    });
    expect(closed.action).toEqual({ type: "close", stream: "agent.message", id: "msg_01", threadId: "sthr_primary" });
    expect(closed.state.kinds.size).toBe(0);

    // Late delta and duplicate event_start after close must be ignored.
    const afterLate = feedAll(
      [
        { type: "event_delta", event_id: "msg_01", delta: { type: "content_delta", index: 0, content: { type: "text", text: " stale" } } },
        { type: "event_start", event: { id: "msg_01", type: "agent.message" } },
        { type: "event_delta", event_id: "msg_01", delta: { type: "content_delta", index: 0, content: { type: "text", text: " zombie" } } },
      ],
      closed.state,
    );
    expect(afterLate.actions).toEqual([]);
    expect(afterLate.state.kinds.size).toBe(0);
    expect(afterLate.state.text.size).toBe(0);
  });

  it("records already-canonicalized events from history so late SSE previews cannot open duplicates", () => {
    const afterHistory = reduceManagedDeltaFrame(createManagedDeltaState(), {
      id: "msg_hist",
      type: "agent.message",
      content: [{ type: "text", text: "Committed" }],
    });
    expect(afterHistory.action).toBeUndefined();

    const afterStaleSse = feedAll(
      [
        { type: "event_start", event: { id: "msg_hist", type: "agent.message" } },
        { type: "event_delta", event_id: "msg_hist", delta: { type: "content_delta", content: { type: "text", text: "Committed" } } },
      ],
      afterHistory.state,
    );
    expect(afterStaleSse.actions).toEqual([]);
    expect(afterStaleSse.state.kinds.size).toBe(0);
  });

  it("closes unbuffered preview on terminal span.model_request_end (error or interrupt) without clobbering concurrent requests or other threads", () => {
    const active = feedAll([
      { id: "req_primary_1", type: "span.model_request_start" },
      { type: "event_start", event: { id: "msg_p1", type: "agent.message" } },
      { type: "event_delta", event_id: "msg_p1", delta: { type: "content_delta", content: { type: "text", text: "Primary 1 partial" } } },

      // Concurrent request on the same thread.
      { id: "req_primary_2", type: "span.model_request_start" },
      { type: "event_start", event: { id: "msg_p2", type: "agent.message" } },
      { type: "event_delta", event_id: "msg_p2", delta: { type: "content_delta", content: { type: "text", text: "Primary 2 live" } } },

      // Concurrent subagent thread request.
      { id: "req_child_1", type: "span.model_request_start", session_thread_id: "sthr_child" },
      { type: "event_start", session_thread_id: "sthr_child", event: { id: "msg_c1", type: "agent.message" } },
      { type: "event_delta", event_id: "msg_c1", delta: { type: "content_delta", content: { type: "text", text: "Child live" } } },
    ]);

    expect(active.state.kinds.size).toBe(3);

    // Primary request 1 fails mid-stream with no buffered agent.message.
    const afterReq1Fail = reduceManagedDeltaFrame(active.state, {
      id: "end_p1",
      type: "span.model_request_end",
      model_request_start_id: "req_primary_1",
      is_error: true,
    });
    expect(afterReq1Fail.action).toEqual({
      type: "close",
      stream: "agent.message",
      id: "msg_p1",
      threadId: "sthr_primary",
    });
    expect(afterReq1Fail.state.kinds.has("msg_p1")).toBe(false);
    expect(afterReq1Fail.state.text.get("msg_p2")).toBe("Primary 2 live");
    expect(afterReq1Fail.state.text.get("msg_c1")).toBe("Child live");

    // Late delta for msg_p1 cannot resurrect it.
    const afterLate = reduceManagedDeltaFrame(afterReq1Fail.state, {
      type: "event_delta",
      event_id: "msg_p1",
      delta: { type: "content_delta", content: { type: "text", text: " ghost" } },
    });
    expect(afterLate.action).toBeUndefined();
    expect(afterLate.state.kinds.has("msg_p1")).toBe(false);

    // Child request interrupted (is_error: false, no buffered event) closes only child preview.
    const afterChildInterrupt = reduceManagedDeltaFrame(afterLate.state, {
      id: "end_c1",
      type: "span.model_request_end",
      model_request_start_id: "req_child_1",
      session_thread_id: "sthr_child",
      is_error: false,
    });
    expect(afterChildInterrupt.action).toEqual({
      type: "close",
      stream: "agent.message",
      id: "msg_c1",
      threadId: "sthr_child",
    });
    expect(afterChildInterrupt.state.kinds.has("msg_c1")).toBe(false);
    expect(afterChildInterrupt.state.text.get("msg_p2")).toBe("Primary 2 live");
  });

  it("closes mid-stream joined previews (missed span.model_request_start) on span.model_request_end for that thread only", () => {
    const joined = feedAll([
      { type: "event_start", event: { id: "msg_orphan", type: "agent.message" } },
      { type: "event_delta", event_id: "msg_orphan", delta: { type: "content_delta", content: { type: "text", text: "Joined mid-stream" } } },
      { id: "req_child", type: "span.model_request_start", session_thread_id: "sthr_child" },
      { type: "event_start", session_thread_id: "sthr_child", event: { id: "msg_child", type: "agent.message" } },
      { type: "event_delta", event_id: "msg_child", delta: { type: "content_delta", content: { type: "text", text: "Child intact" } } },
    ]);

    const ended = reduceManagedDeltaFrame(joined.state, {
      id: "end_primary",
      type: "span.model_request_end",
      model_request_start_id: "req_unseen",
      is_error: true,
    });
    expect(ended.action).toEqual({
      type: "close",
      stream: "agent.message",
      id: "msg_orphan",
      threadId: "sthr_primary",
    });
    expect(ended.state.kinds.has("msg_orphan")).toBe(false);
    expect(ended.state.text.get("msg_child")).toBe("Child intact");
  });

  it("handles legacy message_stream_end safely: holds completed until canonical, closes errored/aborted immediately", () => {
    const streaming = feedAll([
      { type: "agent.message_stream_start", message_id: "leg_ok" },
      { type: "agent.message_chunk", message_id: "leg_ok", delta: "Done text" },
      { type: "agent.message_stream_end", message_id: "leg_ok", status: "completed" },
    ]);
    // Normal stream_end holds preview until canonical event reconciles it.
    expect(streaming.state.text.get("leg_ok")).toBe("Done text");

    const reconciled = reduceManagedDeltaFrame(streaming.state, {
      id: "evt_leg_ok",
      message_id: "leg_ok",
      type: "agent.message",
      content: [{ type: "text", text: "Done text" }],
    });
    expect(reconciled.action).toEqual({
      type: "close",
      stream: "agent.message",
      id: "leg_ok",
      threadId: "sthr_primary",
    });

    // Aborted/errored legacy stream_end closes immediately (no buffered event required).
    const failed = feedAll(
      [
        { type: "agent.message_stream_start", message_id: "leg_err" },
        { type: "agent.message_chunk", message_id: "leg_err", delta: "Partial" },
        { type: "agent.message_stream_end", message_id: "leg_err", status: "aborted" },
        { type: "agent.message_chunk", message_id: "leg_err", delta: " late" },
      ],
      reconciled.state,
    );
    expect(failed.state.kinds.has("leg_err")).toBe(false);
    expect(failed.actions.at(-1)).toEqual({
      type: "close",
      stream: "agent.message",
      id: "leg_err",
      threadId: "sthr_primary",
    });
  });

  it("identifies ephemeral preview frame types that must never enter canonical history", () => {
    expect(isEphemeralDeltaFrameType("event_start")).toBe(true);
    expect(isEphemeralDeltaFrameType("event_delta")).toBe(true);
    expect(isEphemeralDeltaFrameType("agent.message_chunk")).toBe(true);
    expect(isEphemeralDeltaFrameType("agent.message_stream_end")).toBe(true);
    expect(isEphemeralDeltaFrameType("agent.message")).toBe(false);
    expect(isEphemeralDeltaFrameType("span.model_request_end")).toBe(false);
  });

  it("reconciles a real @anthropic-ai/sdk SSE event stream across retry failure and multi-index recovery", async () => {
    const wireEvents: Array<Record<string, unknown>> = [
      { id: "run_1", type: "session.status_running", processed_at: "2026-12-20T00:00:00Z" },
      { id: "req_1", type: "span.model_request_start", processed_at: "2026-12-20T00:00:01Z" },
      { type: "event_start", event: { id: "msg_attempt_1", type: "agent.message" } },
      { type: "event_delta", event_id: "msg_attempt_1", delta: { type: "content_delta", index: 0, content: { type: "text", text: "Partial before 429" } } },
      {
        id: "end_1",
        type: "span.model_request_end",
        model_request_start_id: "req_1",
        is_error: true,
        model_usage: { input_tokens: 10, output_tokens: 3, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
        processed_at: "2026-12-20T00:00:02Z",
      },
      {
        id: "err_1",
        type: "session.error",
        error: { type: "model_rate_limited_error", message: "HTTP 429", retry_status: { type: "retrying" } },
        processed_at: "2026-12-20T00:00:02Z",
      },
      { id: "resched_1", type: "session.status_rescheduled", processed_at: "2026-12-20T00:00:02Z" },
      // Late delta from attempt 1 arriving after close.
      { type: "event_delta", event_id: "msg_attempt_1", delta: { type: "content_delta", index: 0, content: { type: "text", text: " stale" } } },
      { id: "run_2", type: "session.status_running", processed_at: "2026-12-20T00:00:04Z" },
      { id: "req_2", type: "span.model_request_start", processed_at: "2026-12-20T00:00:05Z" },
      { type: "event_start", event: { id: "msg_attempt_2", type: "agent.message" } },
      { type: "event_delta", event_id: "msg_attempt_2", delta: { type: "content_delta", index: 0, content: { type: "text", text: "Line A" } } },
      { type: "event_delta", event_id: "msg_attempt_2", delta: { type: "content_delta", index: 1, content: { type: "text", text: "Line B" } } },
      {
        id: "msg_attempt_2",
        type: "agent.message",
        content: [
          { type: "text", text: "Line A final" },
          { type: "text", text: "Line B final" },
        ],
        processed_at: "2026-12-20T00:00:06Z",
      },
      {
        id: "end_2",
        type: "span.model_request_end",
        model_request_start_id: "req_2",
        is_error: false,
        model_usage: { input_tokens: 10, output_tokens: 8, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
        processed_at: "2026-12-20T00:00:06Z",
      },
      { id: "idle_1", type: "session.status_idle", stop_reason: { type: "end_turn" }, processed_at: "2026-12-20T00:00:07Z" },
    ];

    const sseBody = wireEvents
      .map((ev) => `event: ${String(ev.type)}\ndata: ${JSON.stringify(ev)}\n\n`)
      .join("");
    const client = new Anthropic({
      apiKey: "test-key",
      baseURL: "http://openma.test",
      maxRetries: 0,
      dangerouslyAllowBrowser: true,
      fetch: async () =>
        new Response(sseBody, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        }),
    });

    const stream = await client.beta.sessions.events.stream("sesn_test", {
      event_deltas: ["agent.message", "agent.thinking"],
    });

    let state = createManagedDeltaState();
    const snapshots: Array<{ type: string; openIds: string[]; previewText?: string }> = [];
    for await (const event of stream) {
      const reduced = reduceManagedDeltaFrame(state, event as unknown as Record<string, unknown>);
      state = reduced.state;
      snapshots.push({
        type: event.type,
        openIds: [...state.kinds.keys()],
        previewText: state.text.get("msg_attempt_2"),
      });
    }

    // Attempt 1 preview closed immediately at span.model_request_end (index 4).
    expect(snapshots[3]).toMatchObject({ type: "event_delta", openIds: ["msg_attempt_1"] });
    expect(snapshots[4]).toMatchObject({ type: "span.model_request_end", openIds: [] });
    // Late delta at index 7 did not resurrect msg_attempt_1.
    expect(snapshots[7]).toMatchObject({ type: "event_delta", openIds: [] });
    // Attempt 2 merged both blocks before canonical reconciliation.
    expect(snapshots[12]).toMatchObject({
      type: "event_delta",
      openIds: ["msg_attempt_2"],
      previewText: "Line A\nLine B",
    });
    // Canonical agent.message closed the preview cleanly.
    expect(snapshots[13]).toMatchObject({ type: "agent.message", openIds: [] });
    expect(state.kinds.size).toBe(0);
  });
});
