import { describe, expect, it } from "vitest";
import {
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
} from "@earendil-works/pi-ai";
import {
  InMemoryEventProjectionStore,
  InProcessWakeScheduler,
} from "@open-managed-agents/session-runtime-contract/projection";
import {
  createHarnessSession,
  createHarnessSlotRunner,
  type HarnessStreamFrame,
} from "../src/harness-session";
import type { PiModelRuntime } from "../src/pi-provider";

function makeFauxPi(responses: ReturnType<typeof fauxAssistantMessage>[]): PiModelRuntime {
  const faux = fauxProvider({ tokensPerSecond: 100_000 });
  faux.setResponses(responses);
  const models = createModels();
  models.setProvider(faux.provider);
  return {
    models,
    model: faux.getModel(),
    thinkingLevel: "off",
    speed: "standard",
  };
}

describe("OMA HarnessSession primitives (Local Agent + pi-bot + Serverless)", () => {
  it("runs inline host tools, streams live frames, and matches rebuilt projection", async () => {
    const sent: Array<{ to: string; text: string }> = [];
    const pi = makeFauxPi([
      fauxAssistantMessage([fauxToolCall("send_message", { to: "alice", text: "ping" }, { id: "tu_send" })]),
      fauxAssistantMessage("Message delivered to alice."),
    ]);

    const session = createHarnessSession({
      sessionId: "sess_inline",
      pi,
      hostTools: [
        {
          name: "send_message",
          description: "Send a chat reply",
          inputSchema: {
            type: "object",
            properties: { to: { type: "string" }, text: { type: "string" } },
            required: ["to", "text"],
          },
          mode: "inline",
          execute: async (args) => {
            sent.push({ to: String(args.to), text: String(args.text) });
            return { ok: true, id: "msg_1" };
          },
        },
      ],
    });

    const frames: HarnessStreamFrame[] = [];
    const off = session.subscribe((frame) => frames.push(frame));

    const result = await session.prompt("Say ping to alice");
    off();

    expect(result.status).toBe("idle");
    expect(result.stopReason).toBe("end_turn");
    expect(result.assistantText).toContain("Message delivered to alice.");
    expect(sent).toEqual([{ to: "alice", text: "ping" }]);
    expect(frames.some((f) => f.type === "text_delta")).toBe(true);
    expect(frames.some((f) => f.type === "event_committed")).toBe(true);

    const before = await session.getProjection();
    const rebuilt = await session.rebuildProjection();
    expect(rebuilt.thread).toEqual(before.thread);
    expect([...rebuilt.openCalls.entries()]).toEqual([...before.openCalls.entries()]);

    await session.dispose();
  });

  it("parks durably on client_callback custom tools (ask_user / OpenMatter callback) and resumes cleanly", async () => {
    const pi = makeFauxPi([
      fauxAssistantMessage([
        fauxToolCall("ask_user", { question: "Deploy to prod?" }, { id: "ct_ask_1" }),
      ]),
      fauxAssistantMessage("Understood, deploying to staging instead."),
    ]);

    const session = createHarnessSession({
      sessionId: "sess_custom",
      pi,
      hostTools: [
        {
          name: "ask_user",
          description: "Ask the user a question",
          inputSchema: {
            type: "object",
            properties: { question: { type: "string" } },
            required: ["question"],
          },
          mode: "client_callback",
        },
      ],
    });

    const paused = await session.prompt("Deploy the app");
    expect(paused.status).toBe("requires_action");
    expect(paused.stopReason).toBe("requires_action");
    expect(paused.openCalls).toHaveLength(1);
    expect(paused.openCalls[0]?.callId).toBe("ct_ask_1");
    expect(paused.openCalls[0]?.lane).toBe("client");

    await session.submitCustomToolResult("ct_ask_1", "No, deploy to staging only.");
    const finished = await session.runUntilSettled();
    expect(finished.status).toBe("idle");
    expect(finished.openCalls).toHaveLength(0);
    expect(finished.assistantText).toContain("staging");

    await session.dispose();
  });

  it("holds long-running tools (agent.tool_held), releases slot immediately, and resumes via resolveHeldTool", async () => {
    const pi = makeFauxPi([
      fauxAssistantMessage([
        fauxToolCall("coding_worker", { task: "fix auth" }, { id: "tu_job_1" }),
      ]),
      fauxAssistantMessage("The coding worker fixed auth cleanly."),
    ]);

    const startedJobs: string[] = [];
    const session = createHarnessSession({
      sessionId: "sess_held",
      pi,
      hostTools: [
        {
          name: "coding_worker",
          description: "Start an async coding job",
          inputSchema: {
            type: "object",
            properties: { task: { type: "string" } },
            required: ["task"],
          },
          mode: "holdable",
          execute: async (args, ctx) => {
            const jobId = `job_${String(args.task).replace(/\s+/g, "_")}`;
            startedJobs.push(jobId);
            return ctx.hold(jobId, "Background coding job started");
          },
        },
      ],
    });

    const parked = await session.prompt("Run a coding worker to fix auth");
    expect(startedJobs).toEqual(["job_fix_auth"]);
    expect(parked.status).toBe("parked_worker");
    expect(parked.openCalls).toHaveLength(1);
    expect(parked.openCalls[0]?.state).toBe("held");
    expect(parked.openCalls[0]?.externalHandle).toBe("job_fix_auth");

    // Verify rebuild from Event Log preserves held state across restarts!
    const rebuilt = await session.rebuildProjection();
    expect(rebuilt.thread.phase).toBe("parked_worker");
    expect(rebuilt.openCalls.get("tu_job_1")?.state).toBe("held");
    expect(rebuilt.openCalls.get("tu_job_1")?.externalHandle).toBe("job_fix_auth");

    // Background job finishes asynchronously and delivers its result.
    await session.resolveHeldTool("tu_job_1", { content: "Auth bug fixed and tests green." });
    const resumed = await session.runUntilSettled();
    expect(resumed.status).toBe("idle");
    expect(resumed.openCalls).toHaveLength(0);
    expect(resumed.assistantText).toContain("fixed auth");

    await session.dispose();
  });

  it("enforces durable tool approval (ask -> allow / deny)", async () => {
    let executed = 0;
    const pi = makeFauxPi([
      fauxAssistantMessage([fauxToolCall("dangerous_op", { target: "cache" }, { id: "tu_appr_1" })]),
      fauxAssistantMessage("Cache cleared safely."),
    ]);

    const session = createHarnessSession({
      sessionId: "sess_approval",
      pi,
      approvalPolicy: "always_ask",
      hostTools: [
        {
          name: "dangerous_op",
          description: "Dangerous operation",
          inputSchema: { type: "object", properties: { target: { type: "string" } } },
          mode: "inline",
          execute: async () => {
            executed += 1;
            return "cleared";
          },
        },
      ],
    });

    const waiting = await session.prompt("Clear the cache");
    expect(waiting.status).toBe("requires_action");
    expect(executed).toBe(0);
    expect(waiting.openCalls[0]?.state).toBe("pending_confirm");

    await session.confirmTool("tu_appr_1", "allow");
    expect(executed).toBe(1);

    const done = await session.runUntilSettled();
    expect(done.status).toBe("idle");
    expect(done.assistantText).toContain("Cache cleared safely.");

    await session.dispose();
  });

  it("drives multiple independent sessions through createHarnessSlotRunner with push-wake and bounded slots", async () => {
    const projectionStore = new InMemoryEventProjectionStore();
    const wakeScheduler = new InProcessWakeScheduler();

    const sessA = createHarnessSession({
      workspaceId: "ws_bots",
      sessionId: "bot_alpha",
      pi: makeFauxPi([fauxAssistantMessage("Alpha ready.")]),
      projectionStore,
      wakeScheduler,
    });
    const sessB = createHarnessSession({
      workspaceId: "ws_bots",
      sessionId: "bot_beta",
      pi: makeFauxPi([fauxAssistantMessage("Beta ready.")]),
      projectionStore,
      wakeScheduler,
    });

    const sessions = new Map([
      ["bot_alpha", sessA],
      ["bot_beta", sessB],
    ]);

    const slotRunner = createHarnessSlotRunner({
      ownerId: "pibot_daemon",
      maxSlots: 2,
      projectionStore,
      wakeScheduler,
      resolveSession: ({ sessionId }) => sessions.get(sessionId) ?? null,
    });

    // Enqueue prompts without inline execution — let the slot runner schedule them!
    await sessA.prompt("Ping alpha", { autoRun: false });
    await sessB.prompt("Ping beta", { autoRun: false });

    const pass = await slotRunner.drainOnce();
    expect(pass.claimed).toBe(2);

    const projA = await sessA.getProjection();
    const projB = await sessB.getProjection();
    expect(projA.thread.phase).toBe("idle");
    expect(projB.thread.phase).toBe("idle");

    await Promise.all([sessA.dispose(), sessB.dispose()]);
  });

  it("supports per-turn dynamic host tools, non-blocking background compaction, and isolated sub-threads", async () => {
    const projectionStore = new InMemoryEventProjectionStore();
    const wakeScheduler = new InProcessWakeScheduler();
    const invoked: string[] = [];

    const session = createHarnessSession({
      workspaceId: "ws_ma",
      sessionId: "sess_primitives",
      projectionStore,
      wakeScheduler,
      pi: makeFauxPi([
        fauxAssistantMessage([fauxToolCall("op_v1", { x: 1 }, { id: "tu_v1" })]),
        fauxAssistantMessage("Turn 1 done."),
        fauxAssistantMessage([fauxToolCall("op_v2", { y: 2 }, { id: "tu_v2" })]),
        fauxAssistantMessage("Turn 2 done."),
      ]),
      resolveHostTools: ({ turnStep }) =>
        turnStep === 1
          ? [{
              name: "op_v1",
              description: "Turn 1 operation",
              inputSchema: { type: "object", properties: { x: { type: "number" } } },
              execute: async (a) => { invoked.push(`v1:${a.x}`); return "ok1"; },
            }]
          : [{
              name: "op_v2",
              description: "Turn 2 operation",
              inputSchema: { type: "object", properties: { y: { type: "number" } } },
              execute: async (a) => { invoked.push(`v2:${a.y}`); return "ok2"; },
            }],
      summarizeContext: async ({ events }) => `Summary of ${events.length} events.`,
    });

    const t1 = await session.prompt("Run v1");
    expect(t1.status).toBe("idle");
    const t2 = await session.prompt("Run v2");
    expect(t2.status).toBe("idle");
    expect(invoked).toEqual(["v1:1", "v2:2"]);

    // Non-blocking compaction requested -> picked up cleanly by slot runner!
    await session.requestCompaction();
    const beforeCompact = await session.getProjection();
    expect(beforeCompact.thread.readyKind).toBe("compact");

    const runner = createHarnessSlotRunner({
      ownerId: "compact_runner",
      maxSlots: 1,
      projectionStore,
      wakeScheduler,
      resolveSession: () => session,
    });
    const pass = await runner.drainOnce();
    expect(pass.claimed).toBe(1);

    const afterCompact = await session.getProjection();
    expect(afterCompact.thread.readyKind).toBe("none");
    expect(afterCompact.thread.lastCompactedSeq).toBeGreaterThan(0);

    // Multi-thread isolation sharing the same Event Log + Projection Store
    const sub = session.openThread("sthr_sub_1", {
      pi: makeFauxPi([fauxAssistantMessage("Sub-thread isolated answer.")]),
    });
    const subRes = await sub.prompt("Work on sub-task");
    expect(subRes.status).toBe("idle");
    expect(subRes.assistantText).toContain("Sub-thread isolated answer.");
    expect(sub.getEvents().every((r) => (r.event as { session_thread_id?: string }).session_thread_id === "sthr_sub_1")).toBe(true);

    await sub.dispose();
    await session.dispose();
  });
});
