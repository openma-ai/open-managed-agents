import { describe, expect, it, vi } from "vitest";
import {
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
  getCurrentSystemPrompt,
  getCurrentTools,
  Type,
} from "@earendil-works/pi-ai";
import { z } from "zod";
import type { SessionEvent } from "@open-managed-agents/shared";
import type { HarnessContext, HarnessRuntime } from "../../src/interface";
import { PiHarness } from "../../src/pi-loop";
import { createPiToolAssembly } from "../../src/assembly/adapters/pi";
import { CONTEXT_REASSEMBLED_WARNING_SOURCE } from "../../src/assembly/context-reassembled-state";
import { SKILL_ASSEMBLY_WARNING_SOURCE } from "../../src/assembly/loaded-skills-state";
import { TOOL_ASSEMBLY_WARNING_SOURCE } from "../../src/assembly/loaded-tools-state";
import { WINDOW_NOTES_WARNING_SOURCE } from "../../src/assembly/window-notes-state";
import {
  registerContextWindowPolicy,
  unregisterContextWindowPolicy,
  type ContextWindowPolicyStrategy,
} from "../../src/assembly/strategies/context-window";
import { eventsToMessages } from "../../src/history/events-to-messages";
import { createInMemoryToolDispatcher } from "../helpers/in-memory-tool-dispatcher";

function makeWindowResetHarness(options: {
  events?: SessionEvent[];
  metadata?: Record<string, unknown>;
  tools?: HarnessContext["tools"];
  agentToolsConfig?: HarnessContext["agent"]["tools"];
  skillMounts?: HarnessContext["skillMounts"];
  contextWindow?: number;
  maxTokens?: number;
  nativeToolLoading?: boolean;
} = {}) {
  const faux = fauxProvider({ tokensPerSecond: 100_000 });
  const models = createModels();
  models.setProvider(faux.provider);
  const baseModel = faux.getModel();
  const model = {
    ...baseModel,
    contextWindow: options.contextWindow ?? 20_000,
    maxTokens: options.maxTokens ?? 4_096,
    ...(options.nativeToolLoading !== false
      ? { compat: { supportsMidConvoSystemMessages: true, supportsMidConvoToolChanges: true } }
      : {}),
  };

  let nextId = 1;
  const events: SessionEvent[] = options.events ? [...options.events] : [
    { id: "sevt_0", type: "user.message", content: [{ type: "text", text: "Start task" }] },
  ];

  const runtime = {
    history: {
      getEvents: () => events,
      getMessages: () => eventsToMessages(events),
      append: (event: SessionEvent) => events.push(event),
    },
    sandbox: {},
    broadcast: (event: SessionEvent) => {
      const stamped = event.id ? event : { ...event, id: `sevt_${nextId++}` };
      events.push(stamped);
    },
    broadcastStreamStart: vi.fn(async () => undefined),
    broadcastChunk: vi.fn(async () => undefined),
    broadcastStreamEnd: vi.fn(async () => undefined),
    broadcastThinkingStart: vi.fn(async () => undefined),
    broadcastThinkingChunk: vi.fn(async () => undefined),
    broadcastThinkingEnd: vi.fn(async () => undefined),
    broadcastToolInputStart: vi.fn(async () => undefined),
    broadcastToolInputChunk: vi.fn(async () => undefined),
    broadcastToolInputEnd: vi.fn(async () => undefined),
    reportUsage: vi.fn(async () => undefined),
    pendingConfirmations: [],
  } as unknown as HarnessRuntime;

  const ctx = {
    agent: {
      id: "agent-wr",
      model: model.id,
      tools: options.agentToolsConfig ?? [],
      metadata: {
        context_window_policy: "window_reset",
        ...options.metadata,
      },
    },
    userMessage: events[0],
    session_id: "session-wr",
    tools: options.tools ?? {
      read: {
        description: "Read a file",
        inputSchema: z.object({ path: z.string() }),
        execute: async () => "file-content",
      },
    },
    model: {} as HarnessContext["model"],
    pi: { models, model, thinkingLevel: "off", speed: "standard" },
    systemPrompt: "Base system prompt.",
    ...(options.skillMounts ? { skillMounts: options.skillMounts } : {}),
    env: { ANTHROPIC_API_KEY: "unused" },
    runtime,
  } as unknown as HarnessContext;

  runtime.toolDispatcher = createInMemoryToolDispatcher(() => ctx.tools).dispatcher;
  return { ctx, events, faux, models, model };
}

/** Mimic Node ManagedNodeHarnessRuntime camelCase -> snake_case persistence round-trip. */
function roundTripNodeCodec(events: SessionEvent[]): SessionEvent[] {
  const camel = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(camel);
    if (v === null || typeof v !== "object") return v;
    return Object.fromEntries(
      Object.entries(v).map(([k, val]) => [
        k.replace(/_([a-z0-9])/gu, (_, c: string) => c.toUpperCase()),
        camel(val),
      ]),
    );
  };
  const snake = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(snake);
    if (v === null || typeof v !== "object") return v;
    return Object.fromEntries(
      Object.entries(v).map(([k, val]) => [
        k.replace(/[A-Z]/gu, (c) => `_${c.toLowerCase()}`),
        snake(val),
      ]),
    );
  };
  return events.map((e) => snake(camel(structuredClone(e))) as SessionEvent);
}

describe("window_reset end-to-end PiHarness integration", () => {
  it("injects usage hint when nearing threshold without triggering reset early", async () => {
    // contextWindow=20_000, maxTokens=4_096, reserve=4_096 -> budget=11_808
    // compaction_trigger_fraction=0.1 -> triggerTokens=1_180.8; warning@0.5 -> ~590 tokens
    const { ctx, events, faux } = makeWindowResetHarness({
      metadata: {
        compaction_trigger_fraction: 0.1,
        window_reset_warning_fraction: 0.5,
      },
      events: [
        { id: "u1", type: "user.message", content: [{ type: "text", text: "Context filler " + "w".repeat(2_800) }] },
      ],
    });
    let seenSystemPrompt = "";
    let seenToolNames: string[] = [];
    faux.setResponses([
      (context) => {
        seenSystemPrompt = getCurrentSystemPrompt(context.messages) ?? "";
        seenToolNames = getCurrentTools(context.messages).map((t) => t.name);
        return fauxAssistantMessage("ack nearing limit");
      },
    ]);

    await new PiHarness().run(ctx);

    expect(events.some((e) => e.type === "agent.thread_context_compacted")).toBe(false);
    expect(seenSystemPrompt).toContain('<context-window-policy mode="window_reset" window="0"');
    expect(seenSystemPrompt).toContain("<context-window-usage");
    expect(seenSystemPrompt).toContain('status="nearing_limit"');
    expect(seenToolNames).toContain("history");
    expect(seenToolNames).toContain("notes");
  });

  it("writes notes, triggers fresh window_reset without LLM summary, reads notes & searches prior history", async () => {
    const { ctx, events, faux, models } = makeWindowResetHarness({
      metadata: {
        compaction_trigger_fraction: 0.05, // budget=11_808 -> trigger=~590 tokens
      },
      events: [
        { id: "u0", type: "user.message", content: [{ type: "text", text: "Audit ALPHA_MARKER_777 in repo" }] },
      ],
    });
    const completeSimpleSpy = vi.spyOn(models, "completeSimple");

    // Turn 1 (Window 0): model writes a durable working note and emits a bulky response
    faux.setResponses([
      fauxAssistantMessage(
        [fauxToolCall("notes", { action: "write", path: "audit.md", content: "ALPHA_MARKER_777 lives in billing.ts" }, { id: "note-write-1" })],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("Window 0 detailed report: " + "detail ".repeat(500)),
    ]);
    await new PiHarness().run(ctx);

    expect(events).toContainEqual(expect.objectContaining({
      type: "agent.tool_use",
      id: "note-write-1",
      name: "notes",
    }));
    expect(events).toContainEqual(expect.objectContaining({
      type: "session.warning",
      source: WINDOW_NOTES_WARNING_SOURCE,
    }));

    // Turn 2: user sends follow-up; total tokens exceed triggerTokens (~590) -> fresh window_reset!
    events.push({
      id: "u1",
      type: "user.message",
      content: [{ type: "text", text: "Now verify billing fix from notes and history" }],
    });

    let window1Prompt = "";
    let window1MessagesText = "";
    let noteReadOutput = "";
    let historySearchOutput = "";
    faux.setResponses([
      (context) => {
        window1Prompt = getCurrentSystemPrompt(context.messages) ?? "";
        window1MessagesText = JSON.stringify(context.messages);
        return fauxAssistantMessage(
          [
            fauxToolCall("notes", { action: "read", path: "audit.md" }, { id: "note-read-1" }),
            fauxToolCall("history", { action: "search", window: 0, query: "ALPHA_MARKER_777" }, { id: "hist-search-1" }),
          ],
          { stopReason: "toolUse" },
        );
      },
      (context) => {
        for (const msg of context.messages) {
          if (msg.role === "toolResult" && msg.toolCallId === "note-read-1") {
            noteReadOutput = JSON.stringify(msg.content);
          }
          if (msg.role === "toolResult" && msg.toolCallId === "hist-search-1") {
            historySearchOutput = JSON.stringify(msg.content);
          }
        }
        return fauxAssistantMessage("Verified in Window 1");
      },
    ]);

    await new PiHarness().run(ctx);

    // Zero LLM summarization calls
    expect(completeSimpleSpy).not.toHaveBeenCalled();

    // Persisted window_reset boundary + reassembly marker
    const boundaries = events.filter((e) => e.type === "agent.thread_context_compacted");
    expect(boundaries).toHaveLength(1);
    expect(boundaries[0]).toMatchObject({
      type: "agent.thread_context_compacted",
      policy: "window_reset",
      window_index: 1,
    });
    expect(events).toContainEqual(expect.objectContaining({
      type: "session.warning",
      source: CONTEXT_REASSEMBLED_WARNING_SOURCE,
    }));

    // Fresh window starts cleanly from <window-reset> without Window 0 bulky prose
    expect(window1Prompt).toContain('<context-window-policy mode="window_reset" window="1"');
    expect(window1MessagesText).toContain("<window-reset>");
    expect(window1MessagesText).toContain("audit.md");
    expect(window1MessagesText).not.toContain("Window 0 detailed report:");

    // Model successfully read persisted note and searched prior window 0 history
    expect(noteReadOutput).toContain("ALPHA_MARKER_777 lives in billing.ts");
    expect(historySearchOutput).toContain("ALPHA_MARKER_777");
  });

  it("reassembles loaded skills within budget and retained tools while strictly enforcing tool & skill permissions", async () => {
    const mcpAllowed = "mcp__gh__list_prs";
    const mcpAsk = "mcp__gh__merge_pr";
    const mcpRemoved = "mcp__gh__deleted_tool";
    const askExecuteSpy = vi.fn();

    const { ctx, events, faux } = makeWindowResetHarness({
      metadata: {
        compaction_trigger_fraction: 0.05,
        tool_search: "on",
        tool_search_post_compaction_retention: "recent",
        tool_search_post_compaction_recent_limit: 2,
        skill_mount: "tool",
        skill_reassembly_per_skill_tokens: 500,
        skill_reassembly_total_tokens: 600,
        skill_visibility: {
          skill_off: "off",
          skill_user_only: "user-only",
          skill_name_only: "name-only",
        },
        skill_permissions: {
          "secret_*": "deny",
          skill_ask: "ask",
        },
      },
      tools: {
        read: {
          description: "Read file",
          inputSchema: z.object({ path: z.string() }),
          execute: async () => "ok",
        },
        [mcpAllowed]: {
          description: "List PRs",
          inputSchema: z.object({}),
          execute: async () => ({ prs: [] }),
        },
        [mcpAsk]: {
          description: "Merge PR (requires confirmation)",
          inputSchema: z.object({ pr: z.number() }),
          // always_ask tools have no execute function on ctx.tools
        },
      },
      skillMounts: [
        {
          skillId: "skill_allowed",
          name: "Allowed Skill",
          description: "Permitted skill",
          mountRoot: "/oma/skills/skill_allowed/latest/",
          body: "ALLOWED_SKILL_BODY",
          source: "custom",
        },
        {
          skillId: "skill_over_budget",
          name: "Huge Skill",
          description: "Exceeds per-skill budget",
          mountRoot: "/oma/skills/skill_over_budget/latest/",
          body: "HUGE_BODY_" + "z".repeat(4_000),
          source: "custom",
        },
        {
          skillId: "secret_denied",
          name: "Secret Skill",
          description: "Denied by glob",
          mountRoot: "/oma/skills/secret_denied/latest/",
          body: "TOP_SECRET_DENIED_BODY",
          source: "custom",
        },
        {
          skillId: "skill_off",
          name: "Off Skill",
          description: "Hidden",
          mountRoot: "/oma/skills/skill_off/latest/",
          body: "OFF_SKILL_BODY",
          source: "custom",
        },
        {
          skillId: "skill_user_only",
          name: "User Only Skill",
          description: "Manual only",
          mountRoot: "/oma/skills/skill_user_only/latest/",
          body: "USER_ONLY_BODY",
          source: "custom",
        },
        {
          skillId: "skill_ask",
          name: "Ask Skill",
          description: "Needs confirmation",
          mountRoot: "/oma/skills/skill_ask/latest/",
          body: "ASK_SKILL_BODY",
          source: "custom",
        },
        {
          skillId: "skill_name_only",
          name: "Name Only Skill",
          description: "HIDDEN_DESC",
          mountRoot: "/oma/skills/skill_name_only/latest/",
          body: "NAME_ONLY_BODY",
          source: "custom",
        },
      ],
      events: [
        {
          id: "w_skill",
          type: "session.warning",
          source: SKILL_ASSEMBLY_WARNING_SOURCE,
          message: "loaded skills",
          details: {
            loadedSkillIds: [
              "skill_allowed",
              "skill_over_budget",
              "secret_denied",
              "skill_off",
              "skill_user_only",
              "skill_ask",
              "skill_name_only",
            ],
          },
        },
        {
          id: "w_tool",
          type: "session.warning",
          source: TOOL_ASSEMBLY_WARNING_SOURCE,
          message: "loaded tools",
          details: { loadedToolNames: [mcpRemoved, mcpAllowed, mcpAsk] },
        },
        { id: "u0", type: "user.message", content: [{ type: "text", text: "Old turn " + "a".repeat(2_500) }] },
        { id: "a0", type: "agent.message", message_id: "a0", content: [{ type: "text", text: "Old reply " + "b".repeat(2_500) }] },
        { id: "u1", type: "user.message", content: [{ type: "text", text: "Try merge PR" }] },
      ],
    });

    let seenSystemPrompt = "";
    let seenTools: string[] = [];
    faux.setResponses([
      (context) => {
        seenSystemPrompt = getCurrentSystemPrompt(context.messages) ?? "";
        seenTools = getCurrentTools(context.messages).map((t) => t.name);
        // Attempt to call the retained always_ask MCP tool in the fresh window
        return fauxAssistantMessage(
          [fauxToolCall(mcpAsk, { pr: 42 }, { id: "call-merge-42" })],
          { stopReason: "toolUse" },
        );
      },
    ]);

    await new PiHarness().run(ctx);

    // 1. Fresh window reassembly preserved allowed skill body within budget, pointed to over-budget skill,
    //    and strictly excluded denied/off/user-only/ask/name-only bodies.
    expect(seenSystemPrompt).toContain("<post-compaction-loaded-skills>");
    expect(seenSystemPrompt).toContain("ALLOWED_SKILL_BODY");
    expect(seenSystemPrompt).toContain('name="Huge Skill" reload="true"');
    expect(seenSystemPrompt).not.toContain("HUGE_BODY_");
    expect(seenSystemPrompt).not.toContain("TOP_SECRET_DENIED_BODY");
    expect(seenSystemPrompt).not.toContain("OFF_SKILL_BODY");
    expect(seenSystemPrompt).not.toContain("USER_ONLY_BODY");
    expect(seenSystemPrompt).not.toContain("ASK_SKILL_BODY");
    expect(seenSystemPrompt).not.toContain("NAME_ONLY_BODY");

    // 2. Disabled/removed tool was NOT retained; permitted tools WERE retained
    expect(seenTools).toContain(mcpAllowed);
    expect(seenTools).toContain(mcpAsk);
    expect(seenTools).not.toContain(mcpRemoved);

    // 3. always_ask permission was NOT bypassed after window_reset — call parked for confirmation
    expect(askExecuteSpy).not.toHaveBeenCalled();
    expect(ctx.runtime.pendingConfirmations).toContain("call-merge-42");
    expect(events.some((e) => e.type === "agent.mcp_tool_result")).toBe(false);

    // 4. skill tool also enforces deny/off/ask
    const assembly = createPiToolAssembly(ctx);
    const skillTool = assembly.initialTools.find((t) => t.name === "skill");
    expect(skillTool).toBeDefined();
    const deniedResult = await skillTool!.execute("sk-1", { skill_id: "secret_denied" });
    expect(deniedResult.isError).toBe(true);
    const askResult = await skillTool!.execute("sk-2", { skill_id: "skill_ask" });
    expect((askResult.details as { openmaPendingConfirmation?: boolean })?.openmaPendingConfirmation).toBe(true);
    expect(ctx.runtime.pendingConfirmations).toContain("sk-2");
  });

  it("honors explicit agent_toolset_20260401 enabled=false and always_ask on history/notes tools", async () => {
    const { ctx, faux, events } = makeWindowResetHarness({
      agentToolsConfig: [
        {
          type: "agent_toolset_20260401",
          configs: [
            { name: "history", enabled: false },
            { name: "notes", enabled: true, permission_policy: { type: "always_ask" } },
          ],
        },
      ],
    });
    let exposed: string[] = [];
    faux.setResponses([
      (context) => {
        exposed = getCurrentTools(context.messages).map((t) => t.name);
        return fauxAssistantMessage(
          [fauxToolCall("notes", { action: "write", path: "p.md", content: "secret" }, { id: "ask-note-1" })],
          { stopReason: "toolUse" },
        );
      },
    ]);

    await new PiHarness().run(ctx);

    expect(exposed).not.toContain("history");
    expect(exposed).toContain("notes");
    expect(ctx.runtime.pendingConfirmations).toEqual(["ask-note-1"]);
    expect(events).toContainEqual(expect.objectContaining({
      type: "agent.tool_use",
      id: "ask-note-1",
      name: "notes",
      evaluated_permission: "ask",
    }));
    expect(events.some((e) => e.type === "session.warning" && e.source === WINDOW_NOTES_WARNING_SOURCE)).toBe(false);
  });

  it("defers history and notes behind tool_search when window_reset_defer_tools is enabled", async () => {
    const { ctx, faux } = makeWindowResetHarness({
      metadata: {
        tool_search: "on",
        window_reset_defer_tools: true,
      },
    });
    const turnToolNames: string[][] = [];
    faux.setResponses([
      (context) => {
        turnToolNames.push(getCurrentTools(context.messages).map((t) => t.name));
        return fauxAssistantMessage(
          [fauxToolCall("tool_search", { query: "select:notes,history" }, { id: "search-wr-tools" })],
          { stopReason: "toolUse" },
        );
      },
      (context) => {
        turnToolNames.push(getCurrentTools(context.messages).map((t) => t.name));
        return fauxAssistantMessage("tools loaded");
      },
    ]);

    await new PiHarness().run(ctx);

    expect(turnToolNames[0]).toContain("tool_search");
    expect(turnToolNames[0]).not.toContain("notes");
    expect(turnToolNames[0]).not.toContain("history");
    expect(turnToolNames[1]).toContain("notes");
    expect(turnToolNames[1]).toContain("history");
  });

  it("recovers identically across a window_reset boundary on both Cloudflare (verbatim) and Node (snake_case codec + shifted index)", async () => {
    const mcpTool = "mcp__docs__lookup";
    const skillMounts = [
      {
        skillId: "skill_arch",
        name: "Architecture Skill",
        description: "System architecture guide",
        mountRoot: "/oma/skills/skill_arch/latest/",
        body: "ARCHITECTURE_GUIDE_BODY",
        source: "custom" as const,
      },
    ];
    const tools = {
      read: {
        description: "Read",
        inputSchema: z.object({ path: z.string() }),
        execute: async () => "ok",
      },
      [mcpTool]: {
        description: "Lookup docs",
        inputSchema: z.object({ q: z.string() }),
        execute: async () => "doc-result",
      },
    };
    const metadata = {
      context_window_policy: "window_reset",
      compaction_trigger_fraction: 0.05,
      tool_search: "on",
      tool_search_post_compaction_retention: "all",
    };

    const initial = makeWindowResetHarness({
      metadata,
      tools,
      skillMounts,
      events: [
        {
          id: "w_skill_0",
          type: "session.warning",
          source: SKILL_ASSEMBLY_WARNING_SOURCE,
          message: "loaded skill",
          details: { loadedSkillIds: ["skill_arch"] },
        },
        {
          id: "w_tool_0",
          type: "session.warning",
          source: TOOL_ASSEMBLY_WARNING_SOURCE,
          message: "loaded tool",
          details: { loadedToolNames: [mcpTool] },
        },
        {
          id: "w_note_0",
          type: "session.warning",
          source: WINDOW_NOTES_WARNING_SOURCE,
          message: "Saved note",
          details: { action: "write", path: "state.md", content: "Checkpoint #42", window_index: 0 },
        },
        { id: "u_old", type: "user.message", content: [{ type: "text", text: "OLD_WINDOW_TASK " + "q".repeat(2_500) }] },
        { id: "a_old", type: "agent.message", message_id: "a_old", content: [{ type: "text", text: "OLD_WINDOW_ANSWER " + "r".repeat(2_500) }] },
        { id: "u_cur", type: "user.message", content: [{ type: "text", text: "Continue after reset" }] },
      ],
    });
    initial.faux.setResponses([fauxAssistantMessage("Window 1 first response")]);
    await new PiHarness().run(initial.ctx);

    // Add a new user turn after a simulated process crash & restart
    const nextUserEvent: SessionEvent = {
      id: "u_after_crash",
      type: "user.message",
      content: [{ type: "text", text: "Resume after crash" }],
    };

    // (A) Cloudflare-style verbatim event log recovery
    const cfEvents = [...structuredClone(initial.events), structuredClone(nextUserEvent)];
    const cfRecovered = makeWindowResetHarness({ metadata, tools, skillMounts, events: cfEvents });
    let cfMessages: unknown;
    let cfSystemPrompt = "";
    let cfTools: string[] = [];
    cfRecovered.faux.setResponses([
      (context) => {
        cfMessages = context.messages;
        cfSystemPrompt = getCurrentSystemPrompt(context.messages) ?? "";
        cfTools = getCurrentTools(context.messages).map((t) => t.name);
        return fauxAssistantMessage("CF recovered");
      },
    ]);
    await new PiHarness().run(cfRecovered.ctx);

    // (B) Node-style recovery: camelCase -> snake_case codec AND leading bootstrap event shifting array indices!
    const nodeEvents: SessionEvent[] = [
      { id: "bootstrap_0", type: "session.status_running" } as SessionEvent,
      ...roundTripNodeCodec([...initial.events, nextUserEvent]),
    ];
    const nodeRecovered = makeWindowResetHarness({ metadata, tools, skillMounts, events: nodeEvents });
    let nodeMessages: unknown;
    let nodeSystemPrompt = "";
    let nodeTools: string[] = [];
    let nodeNoteRead = "";
    nodeRecovered.faux.setResponses([
      (context) => {
        nodeMessages = context.messages;
        nodeSystemPrompt = getCurrentSystemPrompt(context.messages) ?? "";
        nodeTools = getCurrentTools(context.messages).map((t) => t.name);
        return fauxAssistantMessage(
          [fauxToolCall("notes", { action: "read", path: "state.md" }, { id: "rec-note-1" })],
          { stopReason: "toolUse" },
        );
      },
      (context) => {
        const res = context.messages.find((m) => m.role === "toolResult" && m.toolCallId === "rec-note-1");
        nodeNoteRead = JSON.stringify(res?.content ?? []);
        return fauxAssistantMessage("Node recovered");
      },
    ]);
    await new PiHarness().run(nodeRecovered.ctx);

    // Both hosts must produce identical rebuilt system prompts, tool sets, and projected messages
    expect(nodeSystemPrompt).toBe(cfSystemPrompt);
    expect(nodeSystemPrompt).toContain("ARCHITECTURE_GUIDE_BODY");
    expect(nodeSystemPrompt).toContain('<context-window-policy mode="window_reset" window="1"');
    expect(nodeTools).toEqual(cfTools);
    expect(nodeTools).toContain(mcpTool);
    expect(nodeTools).toContain("history");
    expect(nodeTools).toContain("notes");

    // Projected history is identical across hosts and excludes pre-reset window 0 turns
    const normalizeEphemeral = (msgs: unknown) =>
      JSON.parse(JSON.stringify(msgs, (k, v) => (k === "timestamp" || k === "api" ? 0 : v)));
    expect(normalizeEphemeral(nodeMessages)).toEqual(normalizeEphemeral(cfMessages));
    expect(JSON.stringify(nodeMessages)).toContain("<window-reset>");
    expect(JSON.stringify(nodeMessages)).toContain("Window 1 first response");
    expect(JSON.stringify(nodeMessages)).toContain("Resume after crash");
    expect(JSON.stringify(nodeMessages)).not.toContain("OLD_WINDOW_ANSWER");

    // Neither host re-emits duplicate oma.context_reassembled markers on recovery
    expect(
      cfRecovered.events.filter((e) => e.type === "session.warning" && e.source === CONTEXT_REASSEMBLED_WARNING_SOURCE),
    ).toHaveLength(1);
    expect(
      nodeRecovered.events.filter((e) => e.type === "session.warning" && e.source === CONTEXT_REASSEMBLED_WARNING_SOURCE),
    ).toHaveLength(1);

    // Durable notes survived both reset AND Node snake_case recovery
    expect(nodeNoteRead).toContain("Checkpoint #42");
  });

  it("performs forced window_reset recovery on provider context overflow without LLM summary", async () => {
    const { ctx, events, faux, models } = makeWindowResetHarness({
      contextWindow: 10_000,
      events: [
        { id: "u0", type: "user.message", content: [{ type: "text", text: "First question" }] },
        { id: "a0", type: "agent.message", message_id: "a0", content: [{ type: "text", text: "First answer" }] },
        { id: "u1", type: "user.message", content: [{ type: "text", text: "Second question" }] },
      ],
    });
    const completeSimpleSpy = vi.spyOn(models, "completeSimple");
    // Only 1 overflow error + 1 recovered answer — window_reset makes zero LLM summary calls!
    faux.setResponses([
      fauxAssistantMessage([], {
        stopReason: "error",
        errorMessage: "prompt is too long: 12000 tokens > 10000 maximum",
      }),
      fauxAssistantMessage("Recovered cleanly in fresh window"),
    ]);

    await new PiHarness().run(ctx);

    expect(faux.state.callCount).toBe(2);
    expect(completeSimpleSpy).not.toHaveBeenCalled();
    expect(events).toContainEqual(expect.objectContaining({
      type: "agent.thread_context_compacted",
      policy: "window_reset",
      window_index: 1,
    }));
    expect(events).toContainEqual(expect.objectContaining({
      type: "agent.message",
      content: [{ type: "text", text: "Recovered cleanly in fresh window" }],
    }));
  });

  it("supports plugging in a custom context-window policy via registry without modifying PiHarness", async () => {
    const customToolCalls: string[] = [];
    const customPolicy: ContextWindowPolicyStrategy = {
      name: "ephemeral_custom",
      shouldTransition: () => true,
      transition: async ({ runtime, messages, usage }) => {
        const boundaryEvent: SessionEvent = {
          type: "agent.thread_context_compacted",
          policy: "window_reset",
          window_index: 1,
          original_message_count: messages.length,
          compacted_message_count: 1,
          summary: [{ type: "text", text: "Custom policy handoff" }],
          trigger: "auto",
          pre_tokens: usage.usedTokens,
        };
        runtime.broadcast(boundaryEvent);
        return { transitioned: true, boundaryEvent };
      },
      createTools: () => [{
        name: "custom_checkpoint",
        label: "custom_checkpoint",
        description: "Record a custom checkpoint",
        parameters: Type.Object({ tag: Type.String() }),
        execute: async (_id, params) => {
          const tag = (params as { tag: string }).tag;
          customToolCalls.push(tag);
          return { content: [{ type: "text", text: `checkpoint:${tag}` }], details: { tag } };
        },
      }],
      buildSystemPromptSection: () => "<custom-window-policy>enabled</custom-window-policy>",
      buildUsageHint: () => "<custom-usage-hint>low-room</custom-usage-hint>",
    };
    registerContextWindowPolicy("ephemeral_custom", () => customPolicy);
    try {
      const { ctx, faux } = makeWindowResetHarness({
        metadata: { context_window_policy: "ephemeral_custom" },
        events: [
          { id: "u0", type: "user.message", content: [{ type: "text", text: "Turn 0" }] },
          { id: "a0", type: "agent.message", message_id: "a0", content: [{ type: "text", text: "Reply 0" }] },
          { id: "u1", type: "user.message", content: [{ type: "text", text: "Turn 1" }] },
        ],
      });
      let seenPrompt = "";
      faux.setResponses([
        (context) => {
          seenPrompt = getCurrentSystemPrompt(context.messages) ?? "";
          return fauxAssistantMessage(
            [fauxToolCall("custom_checkpoint", { tag: "v1" }, { id: "cp-1" })],
            { stopReason: "toolUse" },
          );
        },
        fauxAssistantMessage("custom policy done"),
      ]);

      await new PiHarness().run(ctx);

      expect(seenPrompt).toContain("<custom-window-policy>enabled</custom-window-policy>");
      expect(seenPrompt).toContain("<custom-usage-hint>low-room</custom-usage-hint>");
      expect(customToolCalls).toEqual(["v1"]);
    } finally {
      unregisterContextWindowPolicy("ephemeral_custom");
    }
  });
});
