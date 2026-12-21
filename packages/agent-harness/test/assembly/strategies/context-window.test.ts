import { afterEach, describe, expect, it, vi } from "vitest";
import { fauxAssistantMessage, type Api, type Message, type Model, type Models } from "@earendil-works/pi-ai";
import type { SessionEvent } from "@open-managed-agents/shared";
import type { HarnessRuntime } from "../../../src/interface";
import { eventsToMessages, eventsToMessagesAsync } from "../../../src/history/events-to-messages";
import { resolveReassemblyConfig } from "../../../src/assembly/reassembly-config";
import {
  listRegisteredContextWindowPolicies,
  measureContextWindowUsage,
  registerContextWindowPolicy,
  resolveContextWindowPolicy,
  SummaryContextWindowPolicy,
  unregisterContextWindowPolicy,
  WindowResetContextWindowPolicy,
  type ContextWindowPolicyStrategy,
} from "../../../src/assembly/strategies/context-window";
import { WINDOW_NOTES_WARNING_SOURCE } from "../../../src/assembly/window-notes-state";

const model = {
  id: "test-model",
  provider: "faux",
  api: "faux",
  contextWindow: 20_000,
  maxTokens: 4_096,
} as Model<Api>;

describe("pluggable context-window policy strategies", () => {
  afterEach(() => {
    unregisterContextWindowPolicy("custom_test_policy");
  });

  it("resolves summary by default, window_reset by config/alias, and custom registered policies", () => {
    expect(resolveContextWindowPolicy("summary")).toBeInstanceOf(SummaryContextWindowPolicy);
    expect(resolveContextWindowPolicy("window_reset")).toBeInstanceOf(WindowResetContextWindowPolicy);
    expect(resolveContextWindowPolicy("window-reset")).toBeInstanceOf(WindowResetContextWindowPolicy);

    const parsed = resolveReassemblyConfig({
      id: "agent-1",
      model: "test-model",
      metadata: {
        context_window_policy: "window_reset",
        window_reset_warning_fraction: 0.75,
        window_reset_note_max_chars: 4_096,
        window_reset_max_notes: 12,
        window_reset_defer_tools: true,
      },
    } as never);
    expect(parsed.contextWindowPolicy).toBe("window_reset");
    expect(parsed.windowResetWarningFraction).toBe(0.75);
    expect(parsed.windowResetNoteMaxChars).toBe(4_096);
    expect(parsed.windowResetMaxNotes).toBe(12);
    expect(parsed.windowResetDeferTools).toBe(true);

    const customStrategy: ContextWindowPolicyStrategy = {
      name: "custom_test_policy",
      shouldTransition: () => false,
      transition: async () => ({ transitioned: false }),
    };
    registerContextWindowPolicy("custom_test_policy", () => customStrategy);
    expect(listRegisteredContextWindowPolicies()).toContain("custom_test_policy");
    const customConfig = resolveReassemblyConfig({
      id: "agent-2",
      model: "test-model",
      metadata: { context_window_policy: "custom_test_policy" },
    } as never);
    expect(resolveContextWindowPolicy(customConfig)).toBe(customStrategy);
  });

  it("injects usage hint only when nearing threshold and reports remaining budget + saved notes", () => {
    const policy = new WindowResetContextWindowPolicy();
    const events: SessionEvent[] = [
      {
        type: "session.warning",
        source: WINDOW_NOTES_WARNING_SOURCE,
        message: "Saved note",
        details: { action: "write", path: "plan.md", content: "keep going", window_index: 0 },
      },
    ];
    const config = resolveReassemblyConfig({
      id: "agent-1",
      model: "test-model",
      metadata: { context_window_policy: "window_reset", window_reset_warning_fraction: 0.8 },
    } as never);

    const below = measureContextWindowUsage({
      events,
      messages: [{ role: "user", content: "short", timestamp: 1 }],
      systemPrompt: "sys",
      tools: [],
      model,
      triggerTokens: 1_000,
    });
    expect(policy.buildUsageHint({ usage: below, events, config })).toBeUndefined();

    const nearing = measureContextWindowUsage({
      events,
      messages: [{ role: "user", content: "x".repeat(3_400), timestamp: 1 }],
      systemPrompt: "sys",
      tools: [],
      model,
      triggerTokens: 1_000,
    });
    expect(nearing.usageFraction).toBeGreaterThanOrEqual(0.8);
    const hint = policy.buildUsageHint({ usage: nearing, events, config });
    expect(hint).toBeDefined();
    expect(hint).toContain("<context-window-usage");
    expect(hint).toContain('status="nearing_limit"');
    expect(hint).toContain('saved_notes="1"');
    expect(hint).toContain("`notes`");
  });

  it("triggers fresh window reset without calling any LLM and guards against duplicate empty resets", async () => {
    const policy = new WindowResetContextWindowPolicy();
    const completeSimple = vi.fn();
    const events: SessionEvent[] = [
      { type: "user.message", content: [{ type: "text", text: "Initial project goal: build parser" }] },
      { type: "agent.message", message_id: "a1", content: [{ type: "text", text: "Working on lexer " + "a".repeat(2_000) }] },
      {
        type: "session.warning",
        source: WINDOW_NOTES_WARNING_SOURCE,
        message: "Saved note",
        details: { action: "write", path: "lexer.md", content: "Token table finalized", window_index: 0 },
      },
      { type: "user.message", content: [{ type: "text", text: "Now implement AST nodes" }] },
    ];
    const messages: Message[] = [
      { role: "user", content: "Initial project goal: build parser", timestamp: 1 },
      fauxAssistantMessage("Working on lexer " + "a".repeat(2_000), { timestamp: 2 }),
      { role: "user", content: "Now implement AST nodes", timestamp: 3 },
    ];
    const runtime = {
      broadcast: (e: SessionEvent) => events.push(e),
    } as unknown as HarnessRuntime;
    const config = resolveReassemblyConfig({
      id: "agent-1",
      model: "test-model",
      metadata: { context_window_policy: "window_reset" },
    } as never);
    const usage = measureContextWindowUsage({
      events,
      messages,
      systemPrompt: "sys",
      tools: [],
      model,
      triggerTokens: 400,
    });
    const transitionCtx = {
      events,
      usage,
      messages,
      model,
      models: { completeSimple } as unknown as Models,
      systemPrompt: "sys",
      tools: [],
      runtime,
      agent: { id: "agent-1", model: "test-model" } as never,
      config,
      force: false,
    };

    expect(policy.shouldTransition(transitionCtx)).toBe(true);
    const result = await policy.transition(transitionCtx);

    expect(result.transitioned).toBe(true);
    expect(completeSimple).not.toHaveBeenCalled();
    expect(events.some((e) => e.type === "span.compaction_summarize_start")).toBe(false);
    const boundary = events.find((e) => e.type === "agent.thread_context_compacted");
    expect(boundary).toMatchObject({
      type: "agent.thread_context_compacted",
      policy: "window_reset",
      window_index: 1,
      trigger: "auto",
    });
    const handoff = boundary?.type === "agent.thread_context_compacted"
      ? JSON.stringify(boundary.summary)
      : "";
    expect(handoff).toContain("Window 1 started");
    expect(handoff).toContain("lexer.md");
    expect(handoff).toContain("Initial project goal: build parser");
    expect(handoff).toContain("Now implement AST nodes");

    // A second immediate transition before any post-boundary conversation must be a no-op
    const second = await policy.transition({
      ...transitionCtx,
      events,
      force: true,
    });
    expect(second.transitioned).toBe(false);
    expect(events.filter((e) => e.type === "agent.thread_context_compacted")).toHaveLength(1);
  });

  it("projects window_reset boundaries cleanly without replaying pre-boundary tail (sync and async)", async () => {
    const events: SessionEvent[] = [
      { type: "user.message", content: [{ type: "text", text: "OLD_SECRET_TURN_0" }] },
      { type: "agent.message", message_id: "m0", content: [{ type: "text", text: "OLD_REPLY_0" }] },
      {
        type: "agent.thread_context_compacted",
        id: "sevt_reset_1",
        policy: "window_reset",
        window_index: 1,
        original_message_count: 2,
        compacted_message_count: 1,
        summary: [{ type: "text", text: "Window 1 handoff: finish step 2" }],
      },
      { type: "agent.message", message_id: "m1", content: [{ type: "text", text: "NEW_WINDOW_REPLY" }] },
      { type: "user.message", content: [{ type: "text", text: "NEW_WINDOW_FOLLOWUP" }] },
    ];

    const syncMsgs = eventsToMessages(events);
    const asyncMsgs = await eventsToMessagesAsync(events, async () => null);
    expect(asyncMsgs).toEqual(syncMsgs);
    expect(syncMsgs).toHaveLength(3);
    expect(syncMsgs[0]?.role).toBe("user");
    const serialized = JSON.stringify(syncMsgs);
    expect(serialized).toContain("<window-reset>");
    expect(serialized).toContain("Window 1 handoff: finish step 2");
    expect(serialized).toContain("NEW_WINDOW_REPLY");
    expect(serialized).toContain("NEW_WINDOW_FOLLOWUP");
    expect(serialized).not.toContain("OLD_SECRET_TURN_0");
    expect(serialized).not.toContain("OLD_REPLY_0");
    expect(serialized).not.toContain("<conversation-summary>");
  });
});
