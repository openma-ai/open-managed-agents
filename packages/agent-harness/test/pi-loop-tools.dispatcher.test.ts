import { describe, expect, it, vi } from "vitest";
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import type { SessionEvent } from "@open-managed-agents/shared";
import { toolsToPi } from "../src/pi-loop-tools";
import { PiHarness } from "../src/pi-loop";
import { buildTools } from "../src/tools";
import {
  createDispatcherForbiddenSandbox,
  filePathResourceKey,
  mcpToolExecutionCapability,
  resolveToolCapability,
  withToolExecutionCapability,
} from "../src/tool-capabilities";
import { eventsToMessages } from "../src/history/events-to-messages";
import type { HarnessContext, HarnessRuntime } from "../src/interface";
import { createInMemoryToolDispatcher } from "./helpers/in-memory-tool-dispatcher";

describe("Pi tool dispatcher boundary", () => {
  it("enqueues a capability-declared tool with normalized resourceKey instead of executing in the model loop", async () => {
    const execute = vi.fn(async () => "direct");
    const dispatch = vi.fn(async () => ({ status: "succeeded" as const, content: "worker-result", isError: false }));
    const readTool = withToolExecutionCapability(
      { description: "read", inputSchema: { type: "object" }, execute },
      { concurrency: "parallel_safe", sideEffects: false, resourceKey: filePathResourceKey },
    );
    const tools = toolsToPi({
      tools: { read: readTool },
      runtime: {
        history: { getEvents: () => [] },
        broadcast: vi.fn(),
        toolDispatcher: { dispatch },
      },
    } as unknown as HarnessContext);

    expect(tools[0]!.executionMode).toBe("parallel");
    const result = await tools[0]!.execute("call-1", { file_path: "/tmp/sub/../a" }, new AbortController().signal);
    expect(dispatch).toHaveBeenCalledWith({
      toolCallId: "call-1",
      toolName: "read",
      args: { file_path: "/tmp/sub/../a" },
      concurrency: "parallel_safe",
      resourceKey: "file:/tmp/a",
    }, expect.any(AbortSignal));
    expect(execute).not.toHaveBeenCalled();
    expect(result.content).toEqual([{ type: "text", text: "worker-result" }]);
  });

  it("fails closed to exclusive + sequential when a tool omits executionCapability (never guesses by name)", async () => {
    const execute = vi.fn(async () => "direct");
    const dispatch = vi.fn(async () => ({ status: "succeeded" as const, content: "ok", isError: false }));
    const tools = toolsToPi({
      tools: {
        // Named "read", but has no declared executionCapability.
        read: { description: "undeclared read", inputSchema: { type: "object" }, execute },
      },
      runtime: {
        history: { getEvents: () => [] },
        broadcast: vi.fn(),
        toolDispatcher: { dispatch },
      },
    } as unknown as HarnessContext);

    expect(tools[0]!.executionMode).toBe("sequential");
    await tools[0]!.execute("call-undeclared", { file_path: "/tmp/a" }, new AbortController().signal);
    expect(dispatch).toHaveBeenCalledWith({
      toolCallId: "call-undeclared",
      toolName: "read",
      args: { file_path: "/tmp/a" },
      concurrency: "exclusive",
    }, expect.any(AbortSignal));
    expect(execute).not.toHaveBeenCalled();
  });

  it("rejects non-MCP execution when toolDispatcher is absent (no synchronous fallback)", async () => {
    const execute = vi.fn(async () => "should-never-run");
    const tools = toolsToPi({
      tools: {
        bash: withToolExecutionCapability(
          { description: "bash", inputSchema: { type: "object" }, execute },
          { concurrency: "exclusive", sideEffects: true },
        ),
      },
      runtime: {
        history: { getEvents: () => [] },
        broadcast: vi.fn(),
      },
    } as unknown as HarnessContext);

    await expect(
      tools[0]!.execute("call-nosync", { command: "echo hi" }, new AbortController().signal),
    ).rejects.toThrow(/toolDispatcher/);
    expect(execute).not.toHaveBeenCalled();
  });

  it("routes MCP calls through toolDispatcher and defaults undeclared MCP tools to sequential", async () => {
    const execute = vi.fn(async () => ({ content: [{ type: "text", text: "direct-mcp-should-not-run" }] }));
    const dispatch = vi.fn(async () => ({
      status: "succeeded" as const,
      content: { content: [{ type: "text", text: "mcp-result" }] },
      isError: false,
    }));
    const tools = toolsToPi({
      tools: {
        "mcp__fake__echo": { description: "echo", inputSchema: { type: "object" }, execute },
      },
      runtime: {
        history: { getEvents: () => [] },
        broadcast: vi.fn(),
        toolDispatcher: { dispatch },
      },
    } as unknown as HarnessContext);

    expect(tools[0]!.executionMode).toBe("sequential");
    const result = await tools[0]!.execute("mcp-call-1", { value: "managed" }, new AbortController().signal);
    expect(dispatch).toHaveBeenCalledWith({
      toolCallId: "mcp-call-1",
      toolName: "mcp__fake__echo",
      args: { value: "managed" },
      concurrency: "exclusive",
    }, expect.any(AbortSignal));
    expect(execute).not.toHaveBeenCalled();
    expect(result.content).toEqual([{ type: "text", text: "mcp-result" }]);
  });

  it("attaches explicit capabilities across buildTools and forbids direct SandboxPort use in dispatcher", async () => {
    const forbidden = createDispatcherForbiddenSandbox("/workspace");
    await expect(forbidden.exec("echo hi")).rejects.toThrow(/Model dispatcher must not invoke SandboxPort/);
    await expect(forbidden.readFile("/workspace/a.txt")).rejects.toThrow(/Model dispatcher must not invoke SandboxPort/);
    await expect(forbidden.writeFile("/workspace/a.txt", "x")).rejects.toThrow(/Model dispatcher must not invoke SandboxPort/);

    const built = await buildTools(
      { id: "agent-cap", model: "test", tools: [{ type: "agent_toolset_20260401" }] } as never,
      forbidden,
      {},
    );
    const dispatched: Array<{ toolName: string; concurrency: string; resourceKey?: string }> = [];
    const piTools = toolsToPi({
      tools: built,
      runtime: {
        history: { getEvents: () => [] },
        broadcast: vi.fn(),
        toolDispatcher: {
          dispatch: async (input) => {
            dispatched.push({
              toolName: input.toolName,
              concurrency: input.concurrency,
              resourceKey: input.resourceKey,
            });
            return { status: "succeeded", content: "ok", isError: false };
          },
        },
      },
    } as unknown as HarnessContext);

    const byName = new Map(piTools.map((entry) => [entry.name, entry]));
    expect(byName.get("read")?.executionMode).toBe("parallel");
    expect(byName.get("glob")?.executionMode).toBe("parallel");
    expect(byName.get("grep")?.executionMode).toBe("parallel");
    expect(byName.get("web_fetch")?.executionMode).toBe("parallel");
    expect(byName.get("web_search")?.executionMode).toBe("parallel");
    expect(byName.get("write")?.executionMode).toBe("sequential");
    expect(byName.get("edit")?.executionMode).toBe("sequential");
    expect(byName.get("bash")?.executionMode).toBe("sequential");

    const sig = new AbortController().signal;
    await byName.get("read")!.execute("c1", { file_path: "src/a.ts" }, sig);
    await byName.get("write")!.execute("c2", { file_path: "/workspace/src/./a.ts", content: "x" }, sig);
    await byName.get("glob")!.execute("c3", { pattern: "*.ts" }, sig);
    await byName.get("bash")!.execute("c4", { command: "ls" }, sig);
    await byName.get("bash")!.execute("c5", { command: "rm -rf /tmp/x" }, sig);

    expect(dispatched).toEqual([
      { toolName: "read", concurrency: "parallel_safe", resourceKey: "file:/workspace/src/a.ts" },
      { toolName: "write", concurrency: "resource_serial", resourceKey: "file:/workspace/src/a.ts" },
      { toolName: "glob", concurrency: "parallel_safe", resourceKey: "dir:/" },
      { toolName: "bash", concurrency: "parallel_safe", resourceKey: "dir:/" },
      { toolName: "bash", concurrency: "exclusive", resourceKey: undefined },
    ]);
  });

  it("emits parallel Pi tool results in strict assistant admission order even when call #2 completes first", async () => {
    const faux = fauxProvider({ tokensPerSecond: 100_000 });
    faux.setResponses([
      fauxAssistantMessage([
        fauxToolCall("read", { file_path: "/workspace/slow.txt" }, { id: "call-slow" }),
        fauxToolCall("read", { file_path: "/workspace/fast.txt" }, { id: "call-fast" }),
      ], { stopReason: "toolUse" }),
      fauxAssistantMessage("both read"),
    ]);
    const models = createModels();
    models.setProvider(faux.provider);

    let active = 0;
    let peak = 0;
    const completionOrder: string[] = [];
    const readTool = withToolExecutionCapability(
      {
        description: "read",
        inputSchema: { type: "object", properties: { file_path: { type: "string" } }, required: ["file_path"] },
        execute: async ({ file_path }: { file_path: string }) => {
          active += 1;
          peak = Math.max(peak, active);
          await new Promise((resolve) => setTimeout(resolve, file_path.includes("slow") ? 40 : 5));
          active -= 1;
          completionOrder.push(file_path);
          return `content:${file_path}`;
        },
      },
      { concurrency: "parallel_safe", sideEffects: false, resourceKey: filePathResourceKey },
    );

    const events: SessionEvent[] = [{ type: "user.message", content: [{ type: "text", text: "read both" }] }];
    const runtime = {
      history: {
        getEvents: () => events,
        getMessages: () => [],
        append: (event: SessionEvent) => events.push(event),
      },
      sandbox: createDispatcherForbiddenSandbox(),
      broadcast: (event: SessionEvent) => events.push(event),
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
    const tools = { read: readTool };
    runtime.toolDispatcher = createInMemoryToolDispatcher(() => tools, { pollLimit: 4, maxSessionConcurrency: 4 }).dispatcher;

    await new PiHarness().run({
      agent: { id: "agent-order", model: faux.getModel().id },
      userMessage: events[0],
      session_id: "session-order",
      tools,
      model: {} as HarnessContext["model"],
      pi: { models, model: faux.getModel(), thinkingLevel: "off", speed: "standard" },
      systemPrompt: "concise",
      env: { ANTHROPIC_API_KEY: "unused" },
      runtime,
    } as unknown as HarnessContext);

    // Worker ran both concurrently and call-fast finished before call-slow...
    expect(peak).toBe(2);
    expect(completionOrder).toEqual(["/workspace/fast.txt", "/workspace/slow.txt"]);
    // ...but canonical agent.tool_result events were broadcast in exact admission order.
    const resultIds = events
      .filter((event) => event.type === "agent.tool_result")
      .map((event) => (event as { tool_use_id: string }).tool_use_id);
    expect(resultIds).toEqual(["call-slow", "call-fast"]);
  });

  it("deduplicates user.tool_result and canonical agent.tool_result in eventsToMessages", () => {
    const messages = eventsToMessages([
      { type: "user.message", content: [{ type: "text", text: "go" }] },
      { type: "agent.tool_use", id: "call-1", name: "read", input: { file_path: "/a" } },
      { type: "user.tool_result", tool_use_id: "call-1", content: [{ type: "text", text: "raw" }], is_error: false },
      { type: "agent.tool_result", tool_use_id: "call-1", content: [{ type: "text", text: "canonical" }], is_error: true },
    ] as SessionEvent[]);

    const toolMessages = messages.filter((m) => m.role === "tool");
    expect(toolMessages).toHaveLength(1);
    expect(toolMessages[0]!.content).toHaveLength(1);
    expect(toolMessages[0]!.content[0]).toMatchObject({
      type: "tool-result",
      toolCallId: "call-1",
      toolName: "read",
      output: { type: "error-json" },
    });
  });

  it("normalizes relative file/dir resource keys against custom WORKDIR and fails closed when cold/pending", async () => {
    const appTools = await buildTools(
      { id: "agent-app", model: "test", tools: [{ type: "agent_toolset_20260401" }] },
      createDispatcherForbiddenSandbox("/app"),
    );
    expect(resolveToolCapability(appTools.write, { file_path: "index.ts", content: "x" })).toEqual({
      concurrency: "resource_serial",
      sideEffects: true,
      resourceKey: "file:/app/index.ts",
    });
    expect(resolveToolCapability(appTools.read, { file_path: "/app/index.ts" })).toEqual({
      concurrency: "parallel_safe",
      sideEffects: false,
      resourceKey: "file:/app/index.ts",
    });
    expect(resolveToolCapability(appTools.glob, { pattern: "**/*.ts", path: "." })).toEqual({
      concurrency: "parallel_safe",
      sideEffects: false,
      resourceKey: "dir:/app",
    });

    const coldTools = await buildTools(
      { id: "agent-cold", model: "test", tools: [{ type: "agent_toolset_20260401" }] },
      createDispatcherForbiddenSandbox(null),
    );
    expect(resolveToolCapability(coldTools.write, { file_path: "index.ts", content: "x" })).toEqual({
      concurrency: "exclusive",
      sideEffects: true,
    });
    expect(resolveToolCapability(coldTools.write, { file_path: "/app/index.ts", content: "x" })).toEqual({
      concurrency: "resource_serial",
      sideEffects: true,
      resourceKey: "file:/app/index.ts",
    });
    expect(resolveToolCapability(coldTools.read, { file_path: "index.ts" })).toEqual({
      concurrency: "parallel_safe",
      sideEffects: false,
      resourceKey: "dir:/",
    });
  });

  it("partitions mixed read-only and mutating MCP calls in PiHarness without whole-batch sequential fallback", async () => {
    const faux = fauxProvider({ tokensPerSecond: 100_000 });
    faux.setResponses([
      fauxAssistantMessage([
        fauxToolCall("mcp__gh__get_issue", { id: 1 }, { id: "c1" }),
        fauxToolCall("mcp__gh__get_issue", { id: 2 }, { id: "c2" }),
        fauxToolCall("mcp__gh__create_comment", { id: 1, body: "hi" }, { id: "c3" }),
        fauxToolCall("mcp__gh__get_issue", { id: 3 }, { id: "c4" }),
        fauxToolCall("mcp__gh__get_issue", { id: 4 }, { id: "c5" }),
      ], { stopReason: "toolUse" }),
      fauxAssistantMessage("done"),
    ]);
    const models = createModels();
    models.setProvider(faux.provider);

    let active = 0;
    let peakBeforeWrite = 0;
    let peakAfterWrite = 0;
    let writeSawActive = 0;
    let writeFinished = false;
    const timeline: string[] = [];
    let releaseFirstPair!: () => void;
    const firstPairGate = new Promise<void>((r) => { releaseFirstPair = r; });
    let firstPairEntered = 0;
    let releaseSecondPair!: () => void;
    const secondPairGate = new Promise<void>((r) => { releaseSecondPair = r; });
    let secondPairEntered = 0;
    const waitGate = (gate: Promise<void>) =>
      Promise.race([gate, new Promise<void>((r) => setTimeout(r, 500))]);

    const readMcp = withToolExecutionCapability(
      {
        description: "get issue",
        inputSchema: { type: "object", properties: { id: { type: "number" } }, required: ["id"] },
        execute: async ({ id }: { id: number }) => {
          active += 1;
          if (!writeFinished) peakBeforeWrite = Math.max(peakBeforeWrite, active);
          else peakAfterWrite = Math.max(peakAfterWrite, active);
          timeline.push(`start:ro:${id}`);
          if (id === 1 || id === 2) {
            firstPairEntered += 1;
            if (firstPairEntered === 2) releaseFirstPair();
            await waitGate(firstPairGate);
          } else {
            secondPairEntered += 1;
            if (secondPairEntered === 2) releaseSecondPair();
            await waitGate(secondPairGate);
          }
          timeline.push(`end:ro:${id}`);
          active -= 1;
          return { content: [{ type: "text", text: `issue-${id}` }] };
        },
      },
      mcpToolExecutionCapability({ annotations: { readOnlyHint: true } }),
    );
    const writeMcp = withToolExecutionCapability(
      {
        description: "create comment",
        inputSchema: { type: "object", properties: { id: { type: "number" }, body: { type: "string" } }, required: ["id", "body"] },
        execute: async ({ id }: { id: number }) => {
          active += 1;
          writeSawActive = active;
          timeline.push(`start:wr:${id}`);
          await new Promise((r) => setTimeout(r, 10));
          timeline.push(`end:wr:${id}`);
          writeFinished = true;
          active -= 1;
          return { content: [{ type: "text", text: `commented-${id}` }] };
        },
      },
      mcpToolExecutionCapability({}),
    );

    const events: SessionEvent[] = [{ type: "user.message", content: [{ type: "text", text: "run mixed mcp" }] }];
    const runtime = {
      history: {
        getEvents: () => events,
        getMessages: () => [],
        append: (event: SessionEvent) => events.push(event),
      },
      sandbox: createDispatcherForbiddenSandbox(),
      broadcast: (event: SessionEvent) => events.push(event),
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
    const tools = {
      mcp__gh__get_issue: readMcp,
      mcp__gh__create_comment: writeMcp,
    };
    runtime.toolDispatcher = createInMemoryToolDispatcher(() => tools, { pollLimit: 4, maxSessionConcurrency: 4 }).dispatcher;

    await new PiHarness().run({
      agent: { id: "agent-mcp-partition", model: faux.getModel().id },
      userMessage: events[0],
      session_id: "session-mcp-partition",
      tools,
      model: {} as HarnessContext["model"],
      pi: { models, model: faux.getModel(), thinkingLevel: "off", speed: "standard" },
      systemPrompt: "concise",
      env: { ANTHROPIC_API_KEY: "unused" },
      runtime,
    } as unknown as HarnessContext);

    // Consecutive read-only MCP calls before AND after the mutating MCP call ran in parallel...
    expect(peakBeforeWrite).toBe(2);
    expect(peakAfterWrite).toBe(2);
    // ...while the mutating MCP call drained prior work and executed exclusively.
    expect(writeSawActive).toBe(1);
    const writeStart = timeline.indexOf("start:wr:1");
    const writeEnd = timeline.indexOf("end:wr:1");
    expect(writeStart).toBeGreaterThan(timeline.indexOf("end:ro:1"));
    expect(writeStart).toBeGreaterThan(timeline.indexOf("end:ro:2"));
    expect(timeline.indexOf("start:ro:3")).toBeGreaterThan(writeEnd);
    expect(timeline.indexOf("start:ro:4")).toBeGreaterThan(writeEnd);
    // Results were still emitted in strict assistant admission order.
    const resultIds = events
      .filter((e) => e.type === "agent.mcp_tool_result")
      .map((e) => (e as { mcp_tool_use_id: string }).mcp_tool_use_id);
    expect(resultIds).toEqual(["c1", "c2", "c3", "c4", "c5"]);
  });

  it("parallelizes read-only bash calls and isolates mutating bash in a single PiHarness turn", async () => {
    const faux = fauxProvider({ tokensPerSecond: 100_000 });
    faux.setResponses([
      fauxAssistantMessage([
        fauxToolCall("bash", { command: "git status" }, { id: "b1" }),
        fauxToolCall("bash", { command: "ls -la" }, { id: "b2" }),
        fauxToolCall("bash", { command: "npm test" }, { id: "b3" }),
      ], { stopReason: "toolUse" }),
      fauxAssistantMessage("checked"),
    ]);
    const models = createModels();
    models.setProvider(faux.provider);

    let active = 0;
    let peakRo = 0;
    let testSawActive = 0;
    let roEntered = 0;
    let releaseRo!: () => void;
    const roGate = new Promise<void>((r) => { releaseRo = r; });
    const built = await buildTools(
      { id: "agent-bash-ro", model: faux.getModel().id, tools: [{ type: "agent_toolset_20260401" }] } as never,
      {
        exec: async (command: string) => {
          active += 1;
          if (command === "npm test") {
            testSawActive = active;
          } else {
            peakRo = Math.max(peakRo, active);
            roEntered += 1;
            if (roEntered === 2) releaseRo();
            await Promise.race([roGate, new Promise<void>((r) => setTimeout(r, 500))]);
          }
          active -= 1;
          return `out:${command}`;
        },
        readFile: async () => "",
        writeFile: async () => undefined,
        readFileBytes: async () => new Uint8Array(),
        writeFileBytes: async () => undefined,
        startProcess: async () => { throw new Error("unused"); },
      },
      {},
    );
    const events: SessionEvent[] = [{ type: "user.message", content: [{ type: "text", text: "inspect and test" }] }];
    const runtime = {
      history: {
        getEvents: () => events,
        getMessages: () => [],
        append: (event: SessionEvent) => events.push(event),
      },
      sandbox: createDispatcherForbiddenSandbox(),
      broadcast: (event: SessionEvent) => events.push(event),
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
    runtime.toolDispatcher = createInMemoryToolDispatcher(() => built, { pollLimit: 4, maxSessionConcurrency: 4 }).dispatcher;

    await new PiHarness().run({
      agent: { id: "agent-bash-ro", model: faux.getModel().id },
      userMessage: events[0],
      session_id: "session-bash-ro",
      tools: built,
      model: {} as HarnessContext["model"],
      pi: { models, model: faux.getModel(), thinkingLevel: "off", speed: "standard" },
      systemPrompt: "concise",
      env: { ANTHROPIC_API_KEY: "unused" },
      runtime,
    } as unknown as HarnessContext);

    expect(peakRo).toBe(2);
    expect(testSawActive).toBe(1);
    const resultIds = events
      .filter((e) => e.type === "agent.tool_result")
      .map((e) => (e as { tool_use_id: string }).tool_use_id);
    expect(resultIds).toEqual(["b1", "b2", "b3"]);
  });
});
