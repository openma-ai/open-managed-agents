import { describe, expect, it } from "vitest";
import type { LiveEventRecord } from "../src/http-transport.ts";
import { projectEventsToTurns } from "../src/turn-projection.ts";

describe("Console v2 headless turn projection", () => {
  it("groups user.message, pairs tool_use/tool_result and mcp calls, and unwraps agent.message content.text", () => {
    const events: LiveEventRecord[] = [
      {
        workspace_id: "default",
        session_id: "sess_1",
        thread_id: "main",
        thread_seq: 1,
        event_id: "e1",
        event_type: "user.message",
        payload: { text: "Check docs" },
        created_at_ms: 1000,
      },
      {
        workspace_id: "default",
        session_id: "sess_1",
        thread_id: "main",
        thread_seq: 2,
        event_id: "e2",
        event_type: "session.status_running",
        payload: { epoch: 1 },
        created_at_ms: 1010,
      },
      {
        workspace_id: "default",
        session_id: "sess_1",
        thread_id: "main",
        thread_seq: 3,
        event_id: "e3",
        event_type: "agent.tool_use",
        payload: { call_id: "c1", name: "tool_search", input: { query: "docs" } },
        created_at_ms: 1100,
      },
      {
        workspace_id: "default",
        session_id: "sess_1",
        thread_id: "main",
        thread_seq: 4,
        event_id: "e4",
        event_type: "agent.tool_result",
        payload: { call_id: "c1", name: "tool_search", output: { matches: ["search_docs"] } },
        created_at_ms: 1200,
      },
      {
        workspace_id: "default",
        session_id: "sess_1",
        thread_id: "main",
        thread_seq: 5,
        event_id: "e5",
        event_type: "agent.mcp_tool_use",
        payload: {
          call_id: "c2",
          server_name: "openma-docs",
          tool_name: "search_docs",
          input: { q: "v2" },
        },
        created_at_ms: 1300,
      },
      {
        workspace_id: "default",
        session_id: "sess_1",
        thread_id: "main",
        thread_seq: 6,
        event_id: "e6",
        event_type: "session.mcp_delivered",
        payload: { call_id: "c2" },
        created_at_ms: 1350,
      },
      {
        workspace_id: "default",
        session_id: "sess_1",
        thread_id: "main",
        thread_seq: 7,
        event_id: "e7",
        event_type: "user.mcp_tool_result",
        payload: { call_id: "c2", output: { ok: true } },
        created_at_ms: 1500,
      },
      {
        workspace_id: "default",
        session_id: "sess_1",
        thread_id: "main",
        thread_seq: 8,
        event_id: "e8",
        event_type: "agent.mcp_tool_result",
        payload: { call_id: "c2", tool_name: "search_docs", output: { ok: true } },
        created_at_ms: 1550,
      },
      {
        workspace_id: "default",
        session_id: "sess_1",
        thread_id: "main",
        thread_seq: 9,
        event_id: "e9",
        event_type: "agent.message",
        payload: { content: { text: "All docs verified." }, budget_spent_steps: 2 },
        created_at_ms: 3000,
      },
      {
        workspace_id: "default",
        session_id: "sess_1",
        thread_id: "main",
        thread_seq: 10,
        event_id: "e10",
        event_type: "session.status_idle",
        payload: {},
        created_at_ms: 3010,
      },
    ];

    const turns = projectEventsToTurns(events);
    expect(turns).toHaveLength(1);
    const t = turns[0]!;
    expect(t.userText).toBe("Check docs");
    expect(t.assistantText).toBe("All docs verified.");
    expect(t.status).toBe("completed");
    expect(t.elapsedSeconds).toBe(2);
    expect(t.tools).toHaveLength(2);
    expect(t.tools[0]).toMatchObject({ id: "c1", name: "tool_search", status: "completed" });
    expect(t.tools[1]).toMatchObject({
      id: "c2",
      name: "search_docs",
      kind: "mcp",
      serverName: "openma-docs",
      status: "completed",
    });
  });
});
