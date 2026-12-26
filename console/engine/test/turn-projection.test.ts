import { describe, expect, it } from "vitest";
import type { LiveEventRecord } from "../src/http-transport.ts";
import { computeInterruptedCallKeys, projectEventsToTurns } from "../src/turn-projection.ts";

function mkEvent(
  partial: Partial<LiveEventRecord> & Pick<LiveEventRecord, "event_id" | "event_type">,
): LiveEventRecord {
  return {
    workspace_id: "default",
    session_id: "sess_1",
    thread_id: "main",
    thread_seq: 1,
    payload: {},
    created_at_ms: 1000,
    ...partial,
  };
}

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

  it("nests parallel child sub-agent threads without splitting the primary turn", () => {
    const events: LiveEventRecord[] = [
      mkEvent({
        event_id: "e1",
        thread_id: "main",
        thread_seq: 1,
        event_type: "user.message",
        payload: { text: "Audit security and docs in parallel" },
        created_at_ms: 1000,
      }),
      mkEvent({
        event_id: "e2",
        thread_id: "main",
        thread_seq: 2,
        event_type: "agent.tool_use",
        payload: {
          call_id: "call_sub_1",
          name: "general_subagent",
          input: { task: "Inspect README" },
        },
        created_at_ms: 1100,
      }),
      mkEvent({
        event_id: "e3",
        thread_id: "main",
        thread_seq: 3,
        event_type: "agent.tool_use",
        payload: {
          call_id: "call_sub_2",
          name: "call_agent_security_auditor",
          input: { task: "Audit auth" },
        },
        created_at_ms: 1110,
      }),
      mkEvent({
        event_id: "e4",
        thread_id: "main",
        thread_seq: 4,
        event_type: "session.thread_created",
        payload: {
          child_thread_id: "sub_docs",
          parent_thread_id: "main",
          call_id: "call_sub_1",
          agent_id: "agt_docs",
          agent_name: "Docs Specialist",
          task: "Inspect README",
          shield_level: "read_only",
        },
        created_at_ms: 1120,
      }),
      mkEvent({
        event_id: "e5",
        thread_id: "main",
        thread_seq: 5,
        event_type: "session.thread_created",
        payload: {
          child_thread_id: "sub_sec",
          parent_thread_id: "main",
          call_id: "call_sub_2",
          agent_id: "agt_sec",
          agent_name: "Security Auditor",
          task: "Audit auth",
          shield_level: "strict",
        },
        created_at_ms: 1130,
      }),
      // Child 1 events (must NEVER create a new primary turn!)
      mkEvent({
        event_id: "c1_1",
        thread_id: "sub_docs",
        thread_seq: 1,
        event_type: "user.message",
        payload: { text: "Inspect README" },
        created_at_ms: 1200,
      }),
      mkEvent({
        event_id: "c1_2",
        thread_id: "sub_docs",
        thread_seq: 2,
        event_type: "agent.tool_use",
        payload: { call_id: "inner_read", name: "read_file", input: { path: "README.md" } },
        created_at_ms: 1250,
      }),
      mkEvent({
        event_id: "c1_3",
        thread_id: "sub_docs",
        thread_seq: 3,
        event_type: "agent.tool_result",
        payload: { call_id: "inner_read", name: "read_file", output: { text: "# OpenMA v2" } },
        created_at_ms: 1300,
      }),
      mkEvent({
        event_id: "c1_4",
        thread_id: "sub_docs",
        thread_seq: 4,
        event_type: "agent.message",
        payload: { text: "README looks consistent." },
        created_at_ms: 1400,
      }),
      mkEvent({
        event_id: "c1_5",
        thread_id: "sub_docs",
        thread_seq: 5,
        event_type: "session.thread_status_idle",
        payload: { thread_id: "sub_docs", stop_reason: "end_turn", interrupted: false },
        created_at_ms: 1410,
      }),
      // Child 2 events
      mkEvent({
        event_id: "c2_1",
        thread_id: "sub_sec",
        thread_seq: 1,
        event_type: "user.message",
        payload: { text: "Audit auth" },
        created_at_ms: 1210,
      }),
      mkEvent({
        event_id: "c2_2",
        thread_id: "sub_sec",
        thread_seq: 2,
        event_type: "session.thread_status_idle",
        payload: {
          thread_id: "sub_sec",
          stop_reason: "end_turn",
          interrupted: false,
          output_text: "No auth leaks detected.",
        },
        created_at_ms: 1450,
      }),
      // Parent tool results + final synthesis
      mkEvent({
        event_id: "e6",
        thread_id: "main",
        thread_seq: 6,
        event_type: "agent.tool_result",
        payload: {
          call_id: "call_sub_1",
          name: "general_subagent",
          child_thread_id: "sub_docs",
          output: { text: "README looks consistent." },
        },
        created_at_ms: 1500,
      }),
      mkEvent({
        event_id: "e7",
        thread_id: "main",
        thread_seq: 7,
        event_type: "agent.tool_result",
        payload: {
          call_id: "call_sub_2",
          name: "call_agent_security_auditor",
          child_thread_id: "sub_sec",
          output: { text: "No auth leaks detected." },
        },
        created_at_ms: 1510,
      }),
      mkEvent({
        event_id: "e8",
        thread_id: "main",
        thread_seq: 8,
        event_type: "agent.message",
        payload: { text: "Both sub-agents completed cleanly." },
        created_at_ms: 1600,
      }),
      mkEvent({
        event_id: "e9",
        thread_id: "main",
        thread_seq: 9,
        event_type: "session.status_idle",
        payload: { stop_reason: "end_turn" },
        created_at_ms: 1610,
      }),
    ];

    const turns = projectEventsToTurns(events);
    expect(turns).toHaveLength(1);
    const turn = turns[0]!;
    expect(turn.userText).toBe("Audit security and docs in parallel");
    expect(turn.assistantText).toBe("Both sub-agents completed cleanly.");
    expect(turn.status).toBe("completed");
    expect(turn.subThreads).toHaveLength(2);

    const sub1 = turn.tools[0]!;
    expect(sub1.kind).toBe("subagent");
    expect(sub1.childThreadId).toBe("sub_docs");
    expect(sub1.childThread).toMatchObject({
      threadId: "sub_docs",
      agentName: "Docs Specialist",
      shieldLevel: "read_only",
      status: "completed",
      assistantText: "README looks consistent.",
    });
    expect(sub1.childThread?.tools).toHaveLength(1);
    expect(sub1.childThread?.tools[0]).toMatchObject({
      id: "inner_read",
      name: "read_file",
      status: "completed",
    });

    const sub2 = turn.tools[1]!;
    expect(sub2.kind).toBe("subagent");
    expect(sub2.childThread).toMatchObject({
      threadId: "sub_sec",
      agentName: "Security Auditor",
      shieldLevel: "strict",
      status: "completed",
      assistantText: "No auth leaks detected.",
    });
  });

  it("Issue #777: marks pending child tool calls interrupted via session.thread_status_idle(interrupted=true) without child user.interrupt", () => {
    const events: LiveEventRecord[] = [
      mkEvent({
        event_id: "m1",
        thread_id: "main",
        thread_seq: 1,
        event_type: "user.message",
        payload: { text: "Run long subagent" },
      }),
      mkEvent({
        event_id: "m2",
        thread_id: "main",
        thread_seq: 2,
        event_type: "agent.tool_use",
        payload: { call_id: "call_parent", name: "general_subagent", input: { task: "Long job" } },
      }),
      mkEvent({
        event_id: "m3",
        thread_id: "main",
        thread_seq: 3,
        event_type: "session.thread_created",
        payload: { child_thread_id: "sub_long", parent_thread_id: "main", call_id: "call_parent" },
      }),
      mkEvent({
        event_id: "c1",
        thread_id: "sub_long",
        thread_seq: 1,
        event_type: "agent.tool_use",
        payload: { call_id: "call_hang", name: "bash", input: { cmd: "sleep 60" } },
      }),
      mkEvent({
        event_id: "c2",
        thread_id: "sub_long",
        thread_seq: 2,
        event_type: "session.thread_status_idle",
        // stop_reason is "end_turn" while interrupted=true — exact #777 child abort shape
        payload: { thread_id: "sub_long", stop_reason: "end_turn", interrupted: true },
      }),
    ];

    const interrupted = computeInterruptedCallKeys(events);
    expect(interrupted.has("sub_long::call_hang")).toBe(true);
    expect(interrupted.has("main::call_parent")).toBe(false);

    const turns = projectEventsToTurns(events);
    const child = turns[0]!.tools[0]!.childThread!;
    expect(child.status).toBe("interrupted");
    expect(child.tools[0]).toMatchObject({
      id: "call_hang",
      status: "interrupted",
      interrupted: true,
    });
  });

  it("Issue #777: late tool_result beats interruption, queued interrupts do not fire, requires_action does not confirm stop, and sibling call_ids stay thread-isolated", () => {
    const events: LiveEventRecord[] = [
      // Thread 1 (main): queued interrupt + requires_action pause must NOT mark call_shared interrupted
      mkEvent({
        event_id: "m1",
        thread_id: "main",
        thread_seq: 1,
        event_type: "user.message",
        payload: { text: "Deploy change" },
      }),
      mkEvent({
        event_id: "m2",
        thread_id: "main",
        thread_seq: 2,
        event_type: "agent.tool_use",
        payload: { call_id: "call_shared", name: "write_file", input: { path: "a.txt" } },
      }),
      mkEvent({
        event_id: "m3",
        thread_id: "main",
        thread_seq: 3,
        event_type: "user.interrupt",
        payload: { delivery: "queued", processed_at: null },
      }),
      mkEvent({
        event_id: "m4",
        thread_id: "main",
        thread_seq: 4,
        event_type: "session.status_idle",
        payload: { stop_reason: "requires_action" },
      }),
      // Thread 2 (sub_a): same call_id "call_shared" IS interrupted (no result)
      mkEvent({
        event_id: "a1",
        thread_id: "sub_a",
        thread_seq: 1,
        event_type: "agent.tool_use",
        payload: { call_id: "call_shared", name: "bash", input: { cmd: "sleep 30" } },
      }),
      mkEvent({
        event_id: "a2",
        thread_id: "sub_a",
        thread_seq: 2,
        event_type: "session.thread_status_idle",
        payload: { thread_id: "sub_a", interrupted: true },
      }),
      // Thread 3 (sub_b): late concrete tool_result arrives BEFORE/AFTER interrupt -> completed wins!
      mkEvent({
        event_id: "b1",
        thread_id: "sub_b",
        thread_seq: 1,
        event_type: "agent.tool_use",
        payload: { call_id: "call_shared", name: "read_file", input: { path: "b.txt" } },
      }),
      mkEvent({
        event_id: "b2",
        thread_id: "sub_b",
        thread_seq: 2,
        event_type: "agent.tool_result",
        payload: { call_id: "call_shared", name: "read_file", output: { ok: true } },
      }),
      mkEvent({
        event_id: "b3",
        thread_id: "sub_b",
        thread_seq: 3,
        event_type: "session.thread_status_idle",
        payload: { thread_id: "sub_b", interrupted: true },
      }),
    ];

    const interrupted = computeInterruptedCallKeys(events);
    expect(interrupted.has("main::call_shared")).toBe(false);
    expect(interrupted.has("sub_a::call_shared")).toBe(true);
    expect(interrupted.has("sub_b::call_shared")).toBe(false);

    const turns = projectEventsToTurns(events);
    expect(turns).toHaveLength(1);
    expect(turns[0]!.status).toBe("awaiting");
    expect(turns[0]!.tools[0]!.status).toBe("running");
  });

  it("projects multi-iteration outcome evaluations with nested ReadOnly grader child threads", () => {
    const events: LiveEventRecord[] = [
      mkEvent({
        event_id: "u1",
        thread_id: "main",
        thread_seq: 1,
        event_type: "user.message",
        payload: { text: "Implement health check and verify tests" },
        created_at_ms: 1000,
      }),
      mkEvent({
        event_id: "u2",
        thread_id: "main",
        thread_seq: 2,
        event_type: "user.define_outcome",
        payload: { outcome_id: "out_health", description: "Health file exists with OK", max_iterations: 3 },
        created_at_ms: 1001,
      }),
      mkEvent({
        event_id: "m1",
        thread_id: "main",
        thread_seq: 3,
        event_type: "agent.message",
        payload: { content: { text: "First draft done." } },
        created_at_ms: 1100,
      }),
      mkEvent({
        event_id: "oevs_0",
        thread_id: "main",
        thread_seq: 4,
        event_type: "span.outcome_evaluation_start",
        payload: {
          outcome_id: "out_health",
          iteration: 0,
          max_iterations: 3,
          description: "Health file exists with OK",
          grader_thread_id: "eval_out_health_i0",
        },
        created_at_ms: 1110,
      }),
      mkEvent({
        event_id: "thrc_0",
        thread_id: "main",
        thread_seq: 5,
        event_type: "session.thread_created",
        payload: {
          child_thread_id: "eval_out_health_i0",
          parent_thread_id: "main",
          call_id: "oevs_0",
          agent_id: "outcome_grader",
          agent_name: "Outcome Grader",
          role: "outcome_grader",
          shield_level: "read_only",
          task: "Health file exists with OK",
        },
        created_at_ms: 1111,
      }),
      mkEvent({
        event_id: "g0_1",
        thread_id: "eval_out_health_i0",
        thread_seq: 1,
        event_type: "agent.tool_use",
        payload: { call_id: "vc_0", name: "verify_command", input: { command: "cat health.txt" } },
        created_at_ms: 1120,
      }),
      mkEvent({
        event_id: "g0_2",
        thread_id: "eval_out_health_i0",
        thread_seq: 2,
        event_type: "agent.tool_result",
        payload: { call_id: "vc_0", name: "verify_command", output: { exit_code: 1 } },
        created_at_ms: 1130,
      }),
      mkEvent({
        event_id: "g0_3",
        thread_id: "eval_out_health_i0",
        thread_seq: 3,
        event_type: "session.thread_status_idle",
        payload: { thread_id: "eval_out_health_i0", stop_reason: "end_turn", interrupted: false },
        created_at_ms: 1140,
      }),
      mkEvent({
        event_id: "oeve_0",
        thread_id: "main",
        thread_seq: 6,
        event_type: "span.outcome_evaluation_end",
        payload: {
          outcome_id: "out_health",
          outcome_evaluation_start_id: "oevs_0",
          result: "needs_revision",
          iteration: 0,
          explanation: "health.txt is missing",
          grader_thread_id: "eval_out_health_i0",
          evidence: [{ kind: "command", target: "cat health.txt", exit_code: 1, summary: "missing" }],
        },
        created_at_ms: 1150,
      }),
      mkEvent({
        event_id: "orev_1",
        thread_id: "main",
        thread_seq: 7,
        event_type: "user.outcome_revision",
        payload: { outcome_id: "out_health", iteration: 1, text: "Please create health.txt" },
        created_at_ms: 1155,
      }),
      mkEvent({
        event_id: "m2",
        thread_id: "main",
        thread_seq: 8,
        event_type: "agent.message",
        payload: { content: { text: "Created health.txt with OK." } },
        created_at_ms: 1200,
      }),
      mkEvent({
        event_id: "oevs_1",
        thread_id: "main",
        thread_seq: 9,
        event_type: "span.outcome_evaluation_start",
        payload: {
          outcome_id: "out_health",
          iteration: 1,
          max_iterations: 3,
          grader_thread_id: "eval_out_health_i1",
        },
        created_at_ms: 1210,
      }),
      mkEvent({
        event_id: "oeve_1",
        thread_id: "main",
        thread_seq: 10,
        event_type: "span.outcome_evaluation_end",
        payload: {
          outcome_id: "out_health",
          outcome_evaluation_start_id: "oevs_1",
          result: "satisfied",
          iteration: 1,
          explanation: "Verified OK in health.txt",
          grader_thread_id: "eval_out_health_i1",
          evidence: [{ kind: "file", target: "health.txt", summary: "read 2 bytes" }],
        },
        created_at_ms: 1250,
      }),
      mkEvent({
        event_id: "idle_1",
        thread_id: "main",
        thread_seq: 11,
        event_type: "session.status_idle",
        payload: { stop_reason: "end_turn" },
        created_at_ms: 1260,
      }),
    ];

    const turns = projectEventsToTurns(events);
    expect(turns).toHaveLength(1);
    const turn = turns[0]!;
    expect(turn.outcomes).toHaveLength(2);
    expect(turn.outcomes[0]).toMatchObject({
      outcomeId: "out_health",
      iteration: 0,
      status: "needs_revision",
      explanation: "health.txt is missing",
      graderThreadId: "eval_out_health_i0",
    });
    expect(turn.outcomes[0]!.graderThread?.tools).toHaveLength(1);
    expect(turn.outcomes[0]!.graderThread?.tools[0]).toMatchObject({
      id: "vc_0",
      name: "verify_command",
      status: "completed",
    });
    expect(turn.outcomes[1]).toMatchObject({
      outcomeId: "out_health",
      iteration: 1,
      status: "satisfied",
      explanation: "Verified OK in health.txt",
    });
  });
});
