import { describe, expect, it } from "vitest";
import {
  createManagedDeltaState,
  isEphemeralDeltaFrameType,
  liveEventToManagedFrame,
  parseSseBlocks,
  projectEventsToTurns,
  reduceManagedDeltaFrame,
  type LiveEventRecord,
} from "../src/index.ts";

describe("CMA #585 streaming preview & reconciliation reducer", () => {
  it("merges multi-index delta blocks without treating index=0 as reset and seals on canonical event", () => {
    expect(isEphemeralDeltaFrameType("event_start")).toBe(true);
    expect(isEphemeralDeltaFrameType("event_delta")).toBe(true);
    expect(isEphemeralDeltaFrameType("agent.message")).toBe(false);

    let st = createManagedDeltaState();
    st = reduceManagedDeltaFrame(st, {
      type: "event_start",
      session_thread_id: "main",
      event: { id: "msg_01", type: "agent.message" },
    }).state;
    st = reduceManagedDeltaFrame(st, {
      type: "event_delta",
      event_id: "msg_01",
      delta: { type: "content_delta", index: 0, content: { type: "text", text: "Hello " } },
    }).state;
    st = reduceManagedDeltaFrame(st, {
      type: "event_delta",
      event_id: "msg_01",
      delta: { type: "content_delta", index: 1, content: { type: "text", text: "World!" } },
    }).state;
    st = reduceManagedDeltaFrame(st, {
      type: "event_delta",
      event_id: "msg_01",
      delta: { type: "content_delta", index: 0, content: { type: "text", text: "CMA " } },
    }).state;
    expect(st.text.get("msg_01")).toBe("Hello CMA World!");

    // Canonical agent.message with matching event_id replaces & seals preview
    const closedRes = reduceManagedDeltaFrame(st, {
      type: "agent.message",
      id: "msg_01",
      session_thread_id: "main",
    });
    expect(closedRes.action).toEqual({
      type: "close",
      stream: "agent.message",
      id: "msg_01",
      threadId: "main",
    });
    st = closedRes.state;
    expect(st.kinds.size).toBe(0);

    // Late delta and duplicate event_start after close MUST NOT resurrect ghost previews
    const afterLate = reduceManagedDeltaFrame(st, {
      type: "event_delta",
      event_id: "msg_01",
      delta: { type: "content_delta", index: 0, content: { type: "text", text: " zombie" } },
    });
    expect(afterLate.state.kinds.size).toBe(0);
    const afterDupStart = reduceManagedDeltaFrame(afterLate.state, {
      type: "event_start",
      event: { id: "msg_01", type: "agent.message" },
    });
    expect(afterDupStart.state.kinds.size).toBe(0);
  });

  it("closes only matching (thread, request) preview on span.model_request_end without clobbering siblings", () => {
    let st = createManagedDeltaState();
    st = reduceManagedDeltaFrame(st, {
      type: "span.model_request_start",
      id: "mreq_main_1",
      session_thread_id: "main",
    }).state;
    st = reduceManagedDeltaFrame(st, {
      type: "event_start",
      session_thread_id: "main",
      model_request_start_id: "mreq_main_1",
      event: { id: "msg_main_1", type: "agent.message" },
    }).state;
    st = reduceManagedDeltaFrame(st, {
      type: "event_delta",
      event_id: "msg_main_1",
      delta: { type: "content_delta", index: 0, content: { type: "text", text: "Aborted main" } },
    }).state;

    st = reduceManagedDeltaFrame(st, {
      type: "span.model_request_start",
      id: "mreq_child_1",
      session_thread_id: "sub_1",
    }).state;
    st = reduceManagedDeltaFrame(st, {
      type: "event_start",
      session_thread_id: "sub_1",
      model_request_start_id: "mreq_child_1",
      event: { id: "msg_child_1", type: "agent.message" },
    }).state;
    st = reduceManagedDeltaFrame(st, {
      type: "event_delta",
      event_id: "msg_child_1",
      delta: { type: "content_delta", index: 0, content: { type: "text", text: "Child still live" } },
    }).state;

    // Abort main request via span.model_request_end -> closes msg_main_1 ONLY, keeps sub_1 intact!
    st = reduceManagedDeltaFrame(st, {
      type: "span.model_request_end",
      session_thread_id: "main",
      model_request_start_id: "mreq_main_1",
      is_error: false,
    }).state;
    expect(st.kinds.has("msg_main_1")).toBe(false);
    expect(st.closed.has("msg_main_1")).toBe(true);
    expect(st.kinds.has("msg_child_1")).toBe(true);
    expect(st.text.get("msg_child_1")).toBe("Child still live");
  });

  it("separates canonical SSE events from ephemeral previews and projects live turns without duplication", () => {
    const rawSse =
      'id: ev_1\nevent: user.message\ndata: {"workspace_id":"w","session_id":"s","thread_id":"main","thread_seq":1,"event_id":"ev_1","event_type":"user.message","payload":{"text":"hi"},"created_at_ms":1000}\n\n' +
      'event: event_start\ndata: {"type":"event_start","session_thread_id":"main","event":{"id":"msg_9","type":"agent.message"}}\n\n' +
      'event: event_delta\ndata: {"type":"event_delta","event_id":"msg_9","delta":{"type":"content_delta","index":0,"content":{"type":"text","text":"Live..."}}}\n\n';

    const parsed = parseSseBlocks(rawSse);
    expect(parsed.events).toHaveLength(1);
    expect(parsed.previewFrames).toHaveLength(2);

    let st = createManagedDeltaState();
    for (const f of parsed.previewFrames) {
      st = reduceManagedDeltaFrame(st, f).state;
    }

    const liveTurns = projectEventsToTurns(parsed.events, st);
    expect(liveTurns).toHaveLength(1);
    expect(liveTurns[0]!.assistantText).toBe("Live...");

    // Once canonical agent.message arrives with id="msg_9", preview seals cleanly with zero duplication
    const canonical: LiveEventRecord = {
      workspace_id: "w",
      session_id: "s",
      thread_id: "main",
      thread_seq: 2,
      event_id: "msg_9",
      event_type: "agent.message",
      payload: { content: { text: "Live... done!" } },
      created_at_ms: 1020,
    };
    st = reduceManagedDeltaFrame(st, liveEventToManagedFrame(canonical)).state;
    const settledTurns = projectEventsToTurns([...parsed.events, canonical], st);
    expect(settledTurns[0]!.assistantText).toBe("Live... done!");
  });
});
