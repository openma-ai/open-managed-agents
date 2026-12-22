import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serve } from "@hono/node-server";
import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import {
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
} from "@earendil-works/pi-ai";
import {
  PiHarness,
  registerHarness,
  type HarnessContext,
} from "@open-managed-agents/agent-harness";
import { loadNodeConfig } from "../src/config";
import { nodeDefaults } from "../src/components";
import { createNodeControlPlane, type NodeControlPlane } from "../src/control-plane";
import { wrapSessionSandboxAdapter } from "./helpers/fake-v2-adapter";

interface TestRig {
  dir: string;
  cp: NodeControlPlane;
  db: Database.Database;
  base: string;
  request: (path: string, body?: unknown) => Promise<any>;
  history: (sessionId: string) => Promise<any[]>;
  settled: (sessionId: string) => boolean;
  close: () => Promise<void>;
}

async function createRig(options: {
  wrapSandbox?: (target: any) => any;
  toolWorkerLeaseTtlMs?: number;
  workspaceStrategy?: "ephemeral" | "checkpoint_restore";
  publicBaseUrl?: string;
} = {}): Promise<TestRig> {
  const dir = mkdtempSync(join(tmpdir(), "oma-durable-worker-"));
  const config = loadNodeConfig({
    NODE_ENV: "test",
    AUTH_DISABLED: "1",
    PLATFORM_ROOT_SECRET: "durable-tool-worker-test-secret-padded",
    OPENMA_TEST_SANDBOX_PROVIDER: "local-subprocess",
    MEMORY_QUEUE: "disabled",
    ...(options.workspaceStrategy ? { WORKSPACE_STRATEGY: options.workspaceStrategy } : {}),
    ...(options.publicBaseUrl ? { PUBLIC_BASE_URL: options.publicBaseUrl } : {}),
    DATABASE_PATH: join(dir, "oma.db"),
    AUTH_DATABASE_PATH: join(dir, "auth.db"),
    SANDBOX_WORKDIR: join(dir, "sandboxes"),
    MEMORY_BLOB_DIR: join(dir, "memories"),
    FILES_BLOB_DIR: join(dir, "files"),
    SESSION_OUTPUTS_DIR: join(dir, "outputs"),
  });
  const components = await nodeDefaults(config);
  if (options.wrapSandbox && components.sessionSandboxAdapter) {
    components.sessionSandboxAdapter = wrapSessionSandboxAdapter(
      components.sessionSandboxAdapter,
      options.wrapSandbox,
    );
  }
  const cp = await createNodeControlPlane(components);
  await cp.start();
  const db = new Database(join(dir, "oma.db"), { readonly: true });
  const server = serve({ fetch: (req) => cp.fetch(req), hostname: "127.0.0.1", port: 0 });
  if (!server.listening) await new Promise<void>((resolve) => server.once("listening", resolve));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const request = async (path: string, body?: unknown) => {
    const res = await fetch(base + path, {
      method: body === undefined ? "GET" : "POST",
      headers: { "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const value = await res.json();
    expect(res.ok, `${path} (${res.status}): ${JSON.stringify(value)}`).toBe(true);
    return value as any;
  };
  await request("/v1/oma/model_cards", {
    provider: "ant",
    model_id: "durable-worker-model",
    api_key: "test",
    base_url: "http://unused.invalid",
  });
  return {
    dir,
    cp,
    db,
    base,
    request,
    history: async (sessionId: string) =>
      (await request(`/v1/sessions/${sessionId}/events?limit=1000&order=asc`)).data as any[],
    settled: (sessionId: string) => {
      const execCount = (
        db.prepare(
          "SELECT COUNT(*) AS n FROM managed_session_executions WHERE session_id = ? AND state IN ('queued', 'running')",
        ).get(sessionId) as { n: number }
      ).n;
      const toolCount = (
        db.prepare(
          "SELECT COUNT(*) AS n FROM managed_tool_requests WHERE session_id = ? AND state IN ('queued', 'claimed')",
        ).get(sessionId) as { n: number }
      ).n;
      return execCount === 0 && toolCount === 0;
    },
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      db.close();
      await cp.stop("test");
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

describe("Node durable tool worker end-to-end", () => {
  it("forbids direct SandboxPort I/O on model dispatcher, executes parallel reads concurrently, and publishes results in admission order", async () => {
    let inFlightReads = 0;
    let peakReads = 0;
    let releaseBothReads!: () => void;
    const bothReadsEntered = new Promise<void>((resolve) => { releaseBothReads = resolve; });
    let releaseFirstRead!: () => void;
    const firstReadGate = new Promise<void>((resolve) => { releaseFirstRead = resolve; });
    const completionOrder: string[] = [];
    const dispatcherSandboxErrors: string[] = [];

    const rig = await createRig({
      wrapSandbox: (target) => new Proxy(target, {
        get(obj, key) {
          if (key === "readFile") {
            return async (filePath: string, ...args: any[]) => {
              if (!filePath.endsWith("/a.txt") && !filePath.endsWith("/b.txt")) {
                return obj.readFile(filePath, ...args);
              }
              inFlightReads += 1;
              peakReads = Math.max(peakReads, inFlightReads);
              if (inFlightReads >= 2) releaseBothReads();
              try {
                await bothReadsEntered;
                if (filePath.endsWith("/a.txt")) {
                  await firstReadGate;
                  completionOrder.push("a");
                  return "alpha-content";
                }
                completionOrder.push("b");
                releaseFirstRead();
                return "beta-content";
              } finally {
                inFlightReads -= 1;
              }
            };
          }
          const value = Reflect.get(obj, key, obj);
          return typeof value === "function" ? value.bind(obj) : value;
        },
      }),
    });

    try {
      const faux = fauxProvider({ tokensPerSecond: 100_000 });
      const seenMessages: unknown[] = [];
      faux.setResponses([
        fauxAssistantMessage([
          fauxToolCall("read", { file_path: "/workspace/a.txt" }, { id: "read_first" }),
          fauxToolCall("read", { file_path: "/workspace/b.txt" }, { id: "read_second" }),
        ], { stopReason: "toolUse" }),
        (context) => {
          seenMessages.push(structuredClone(context.messages));
          return fauxAssistantMessage("Read both files.");
        },
      ]);
      const models = createModels();
      models.setProvider(faux.provider);

      const harnessId = `durable-parallel-${crypto.randomUUID()}`;
      registerHarness(harnessId, () => ({
        async run(ctx: HarnessContext) {
          // Verify the model dispatcher receives a fail-closed SandboxPort.
          if (dispatcherSandboxErrors.length === 0) {
            try {
              await ctx.runtime.sandbox.exec("echo forbidden");
            } catch (err) {
              dispatcherSandboxErrors.push(err instanceof Error ? err.message : String(err));
            }
          }
          await new PiHarness().run({
            ...ctx,
            pi: { models, model: faux.getModel(), thinkingLevel: "off", speed: "standard" },
          });
        },
      }));

      const agent = await rig.request("/v1/agents", {
        name: "parallel-reader",
        model: "durable-worker-model",
        system: "Read files.",
        _oma: { harness: harnessId },
        tools: [{ type: "agent_toolset_20260401" }],
      });
      const env = await rig.request("/v1/environments", {
        name: "parallel-env",
        config: { type: "cloud" },
      });
      const session = await rig.request("/v1/sessions", {
        agent: { type: "agent", id: agent.id, version: agent.version },
        environment_id: env.id,
      });

      await rig.request(`/v1/sessions/${session.id}/events`, {
        events: [{ type: "user.message", content: [{ type: "text", text: "Read a and b." }] }],
      });
      await expect.poll(
        async () => rig.settled(session.id) && (await rig.history(session.id)).some(
          (e) => e.type === "session.status_idle" && e.stop_reason?.type === "end_turn",
        ),
        { timeout: 15_000 },
      ).toBe(true);

      // 1. Model dispatcher cannot touch SandboxPort directly.
      expect(dispatcherSandboxErrors).toHaveLength(1);
      expect(dispatcherSandboxErrors[0]).toMatch(/Model dispatcher must not invoke SandboxPort/i);

      // 2. Both reads ran concurrently, with b finishing before a.
      expect(peakReads).toBe(2);
      expect(completionOrder).toEqual(["b", "a"]);

      // 3. Durable receipts & canonical tool results were published in strict admission order.
      const events = await rig.history(session.id);
      const userToolResultIds = events
        .filter((e) => e.type === "user.tool_result")
        .map((e) => e.tool_use_id);
      const agentToolResultIds = events
        .filter((e) => e.type === "agent.tool_result")
        .map((e) => e.tool_use_id);
      expect(userToolResultIds).toEqual(["read_first", "read_second"]);
      expect(agentToolResultIds).toEqual(["read_first", "read_second"]);

      // 4. Both SQL tool request rows settled and published.
      const rows = rig.db.prepare(
        "SELECT tool_use_id, concurrency, resource_key, state, result_json FROM managed_tool_requests WHERE session_id = ? ORDER BY created_at_ms ASC",
      ).all(session.id) as Array<{
        tool_use_id: string;
        concurrency: string;
        resource_key: string | null;
        state: string;
        result_json: string | null;
      }>;
      expect(rows).toEqual([
        expect.objectContaining({
          tool_use_id: "read_first",
          concurrency: "parallel_safe",
          resource_key: "file:/workspace/a.txt",
          state: "completed",
        }),
        expect.objectContaining({
          tool_use_id: "read_second",
          concurrency: "parallel_safe",
          resource_key: "file:/workspace/b.txt",
          state: "completed",
        }),
      ]);
      expect(rows.every((row) => Boolean(JSON.parse(row.result_json ?? "{}").publishedAt))).toBe(true);
      expect(JSON.stringify(seenMessages[0])).toContain("alpha-content");
      expect(JSON.stringify(seenMessages[0])).toContain("beta-content");
    } finally {
      await rig.close();
    }
  }, 30_000);

  it("enforces admission-order barriers on same-path read/write/read and runs disjoint-path writes in parallel", async () => {
    const timeline: string[] = [];
    let activeDisjointWrites = 0;
    let peakDisjointWrites = 0;
    let releaseBothWrites!: () => void;
    const bothWritesEntered = new Promise<void>((resolve) => { releaseBothWrites = resolve; });
    const files = new Map<string, string>([["/workspace/shared.txt", "v0"]]);

    const rig = await createRig({
      wrapSandbox: (target) => new Proxy(target, {
        get(obj, key) {
          if (key === "readFile") {
            return async (filePath: string, ...args: any[]) => {
              if (filePath !== "/workspace/shared.txt") return obj.readFile(filePath, ...args);
              timeline.push("read:start");
              await new Promise((r) => setTimeout(r, 15));
              const content = files.get(filePath) ?? "";
              timeline.push(`read:end:${content}`);
              return content;
            };
          }
          if (key === "writeFile") {
            return async (filePath: string, content: string, ...args: any[]) => {
              if (filePath === "/workspace/shared.txt") {
                timeline.push("write:start");
                await new Promise((r) => setTimeout(r, 15));
                files.set(filePath, content);
                timeline.push(`write:end:${content}`);
                return filePath;
              }
              if (filePath === "/workspace/left.txt" || filePath === "/workspace/right.txt") {
                activeDisjointWrites += 1;
                peakDisjointWrites = Math.max(peakDisjointWrites, activeDisjointWrites);
                if (activeDisjointWrites >= 2) releaseBothWrites();
                try {
                  await bothWritesEntered;
                  return obj.writeFile(filePath, content, ...args);
                } finally {
                  activeDisjointWrites -= 1;
                }
              }
              return obj.writeFile(filePath, content, ...args);
            };
          }
          const value = Reflect.get(obj, key, obj);
          return typeof value === "function" ? value.bind(obj) : value;
        },
      }),
    });

    try {
      const faux = fauxProvider({ tokensPerSecond: 100_000 });
      faux.setResponses([
        fauxAssistantMessage([
          fauxToolCall("read", { file_path: "/workspace/shared.txt" }, { id: "shared_read_1" }),
          fauxToolCall("write", { file_path: "/workspace/shared.txt", content: "v1" }, { id: "shared_write" }),
          fauxToolCall("read", { file_path: "/workspace/shared.txt" }, { id: "shared_read_2" }),
        ], { stopReason: "toolUse" }),
        fauxAssistantMessage([
          fauxToolCall("write", { file_path: "/workspace/left.txt", content: "L" }, { id: "write_left" }),
          fauxToolCall("write", { file_path: "/workspace/right.txt", content: "R" }, { id: "write_right" }),
        ], { stopReason: "toolUse" }),
        fauxAssistantMessage("All barriers and disjoint writes verified."),
      ]);
      const models = createModels();
      models.setProvider(faux.provider);
      const harnessId = `durable-barriers-${crypto.randomUUID()}`;
      registerHarness(harnessId, () => ({
        async run(ctx: HarnessContext) {
          await new PiHarness().run({
            ...ctx,
            pi: { models, model: faux.getModel(), thinkingLevel: "off", speed: "standard" },
          });
        },
      }));

      const agent = await rig.request("/v1/agents", {
        name: "barrier-agent",
        model: "durable-worker-model",
        system: "Test barriers.",
        _oma: { harness: harnessId },
        tools: [{ type: "agent_toolset_20260401" }],
      });
      const env = await rig.request("/v1/environments", {
        name: "barrier-env",
        config: { type: "cloud" },
      });
      const session = await rig.request("/v1/sessions", {
        agent: { type: "agent", id: agent.id, version: agent.version },
        environment_id: env.id,
      });

      await rig.request(`/v1/sessions/${session.id}/events`, {
        events: [{ type: "user.message", content: [{ type: "text", text: "Run barrier test." }] }],
      });
      await expect.poll(
        async () => rig.settled(session.id) && (await rig.history(session.id)).some(
          (e) => e.type === "session.status_idle" && e.stop_reason?.type === "end_turn",
        ),
        { timeout: 15_000 },
      ).toBe(true);

      // Strict admission-order execution: read(v0) -> write(v1) -> read(v1)
      expect(timeline).toEqual([
        "read:start",
        "read:end:v0",
        "write:start",
        "write:end:v1",
        "read:start",
        "read:end:v1",
      ]);
      // Disjoint writes ran in parallel (would deadlock if serialized).
      expect(peakDisjointWrites).toBe(2);
    } finally {
      await rig.close();
    }
  }, 30_000);

  it("routes always_ask allow confirmations through the durable tool worker instead of synchronous execution", async () => {
    const rig = await createRig();
    try {
      const faux = fauxProvider({ tokensPerSecond: 100_000 });
      faux.setResponses([
        fauxAssistantMessage([
          fauxToolCall("bash", { command: "echo approved-on-worker" }, { id: "ask_bash_1" }),
        ], { stopReason: "toolUse" }),
        fauxAssistantMessage("Approved command completed."),
      ]);
      const models = createModels();
      models.setProvider(faux.provider);
      const harnessId = `durable-confirm-${crypto.randomUUID()}`;
      registerHarness(harnessId, () => ({
        async run(ctx: HarnessContext) {
          await new PiHarness().run({
            ...ctx,
            pi: { models, model: faux.getModel(), thinkingLevel: "off", speed: "standard" },
          });
        },
      }));

      const agent = await rig.request("/v1/agents", {
        name: "confirm-agent",
        model: "durable-worker-model",
        system: "Run bash.",
        _oma: { harness: harnessId },
        tools: [{
          type: "agent_toolset_20260401",
          configs: [{ name: "bash", enabled: true, permission_policy: { type: "always_ask" } }],
        }],
      });
      const env = await rig.request("/v1/environments", {
        name: "confirm-env",
        config: { type: "cloud" },
      });
      const session = await rig.request("/v1/sessions", {
        agent: { type: "agent", id: agent.id, version: agent.version },
        environment_id: env.id,
      });

      await rig.request(`/v1/sessions/${session.id}/events`, {
        events: [{ type: "user.message", content: [{ type: "text", text: "Run command." }] }],
      });
      await expect.poll(
        async () => rig.settled(session.id) && (await rig.history(session.id)).some(
          (e) => e.type === "session.status_idle" && e.stop_reason?.type === "requires_action",
        ),
        { timeout: 15_000 },
      ).toBe(true);

      // Nothing dispatched to the tool worker before confirmation.
      expect(
        rig.db.prepare("SELECT COUNT(*) AS n FROM managed_tool_requests WHERE session_id = ?").get(session.id),
      ).toEqual({ n: 0 });

      await rig.request(`/v1/sessions/${session.id}/events`, {
        events: [{ type: "user.tool_confirmation", tool_use_id: "ask_bash_1", result: "allow" }],
      });
      await expect.poll(
        async () => rig.settled(session.id) && (await rig.history(session.id)).some(
          (e) => e.type === "session.status_idle" && e.stop_reason?.type === "end_turn",
        ),
        { timeout: 15_000 },
      ).toBe(true);

      // Confirmation was executed through the durable managed_tool_requests table.
      const rows = rig.db.prepare(
        "SELECT tool_use_id, tool_name, state, result_json FROM managed_tool_requests WHERE session_id = ?",
      ).all(session.id) as Array<{ tool_use_id: string; tool_name: string; state: string; result_json: string | null }>;
      expect(rows).toEqual([
        expect.objectContaining({
          tool_use_id: "ask_bash_1",
          tool_name: "bash",
          state: "completed",
        }),
      ]);
      expect(Boolean(JSON.parse(rows[0]!.result_json ?? "{}").publishedAt)).toBe(true);
      const events = await rig.history(session.id);
      expect(events.some((e) => e.type === "user.tool_result" && e.tool_use_id === "ask_bash_1")).toBe(true);
      expect(events.some((e) =>
        e.type === "agent.tool_result"
        && e.tool_use_id === "ask_bash_1"
        && JSON.stringify(e.content).includes("approved-on-worker"),
      )).toBe(true);
    } finally {
      await rig.close();
    }
  }, 30_000);

  it.each([0, 1, 3])("cancels an in-flight durable tool request and answers once (%i messages queued before stop)", async (queued) => {
    let toolStarted = false;
    let releaseSlow!: () => void;
    const slowGate = new Promise<void>((resolve) => { releaseSlow = resolve; });

    const rig = await createRig({
      wrapSandbox: (target) => new Proxy(target, {
        get(obj, key) {
          if (key === "exec") {
            return async (command: string, ...args: any[]) => {
              if (command !== "sleep-forever") return obj.exec(command, ...args);
              toolStarted = true;
              await slowGate;
              return "should-never-publish";
            };
          }
          const value = Reflect.get(obj, key, obj);
          return typeof value === "function" ? value.bind(obj) : value;
        },
      }),
    });

    try {
      let followUpInput = "";
      const faux = fauxProvider({ tokensPerSecond: 100_000 });
      faux.setResponses([
        fauxAssistantMessage([
          fauxToolCall("bash", { command: "sleep-forever" }, { id: "slow_bash_1" }),
        ], { stopReason: "toolUse" }),
        (context) => {
          followUpInput = JSON.stringify(context.messages);
          return fauxAssistantMessage("Recovered cleanly on follow-up turn.");
        },
      ]);
      const models = createModels();
      models.setProvider(faux.provider);
      const harnessId = `durable-interrupt-${crypto.randomUUID()}`;
      registerHarness(harnessId, () => ({
        async run(ctx: HarnessContext) {
          await new PiHarness().run({
            ...ctx,
            pi: { models, model: faux.getModel(), thinkingLevel: "off", speed: "standard" },
          });
        },
      }));

      const agent = await rig.request("/v1/agents", {
        name: "interrupt-agent",
        model: "durable-worker-model",
        system: "Run bash.",
        _oma: { harness: harnessId },
        tools: [{ type: "agent_toolset_20260401" }],
      });
      const env = await rig.request("/v1/environments", {
        name: "interrupt-env",
        config: { type: "cloud" },
      });
      const session = await rig.request("/v1/sessions", {
        agent: { type: "agent", id: agent.id, version: agent.version },
        environment_id: env.id,
      });

      const stream = await fetch(rig.base + `/v1/sessions/${session.id}/events/stream`, {
        headers: { accept: "text/event-stream" },
        signal: AbortSignal.timeout(15_000),
      });
      expect(stream.status).toBe(200);
      await rig.request(`/v1/sessions/${session.id}/events`, {
        events: [{ type: "user.message", content: [{ type: "text", text: "Start slow work." }] }],
      });
      await expect.poll(() => toolStarted, { timeout: 15_000 }).toBe(true);
      expect((await rig.request(`/v1/sessions/${session.id}`)).status).toBe("running");

      const messages = Array.from({ length: queued || 1 }, (_, i) => `follow-up-${i}`);
      const followUp = (text: string) => rig.request(`/v1/sessions/${session.id}/events`, {
        events: [{ type: "user.message", content: [{ type: "text", text }] }],
      });
      if (queued) {
        for (const text of messages) await followUp(text);
        const pending = (await rig.history(session.id)).filter(e => e.type === "user.message" && e.processed_at === null);
        expect(pending).toHaveLength(queued);
      }

      // Interrupt while the worker owns the in-flight tool request.
      await rig.request(`/v1/sessions/${session.id}/events`, {
        events: [{ type: "user.interrupt" }],
      });

      await expect.poll(
        async () => rig.settled(session.id) && (await rig.request(`/v1/sessions/${session.id}`)).status === "idle",
        { timeout: 15_000 },
      ).toBe(true);

      const live: { type: string; id: string; processed_at: string }[] = [];
      let buffer = "";
      for await (const chunk of stream.body!.pipeThrough(new TextDecoderStream())) {
        const lines = (buffer + chunk).split("\n");
        buffer = lines.pop()!;
        for (const line of lines) {
          if (line.startsWith("data:")) live.push(JSON.parse(line.slice(5)));
        }
        if (live.some(event => event.type === "session.status_idle")) break;
      }
      const boundary = ["agent.tool_use", "user.interrupt", "session.status_idle"];
      const history = (await rig.history(session.id)).filter(event => boundary.includes(event.type));
      expect(history.slice(0, 3).map(event => event.type)).toEqual(boundary);
      const throughIdle = live.slice(0, live.findIndex(event => event.type === "session.status_idle") + 1);
      expect(throughIdle.filter(event => boundary.includes(event.type))).toEqual(history.slice(0, 3));

      const row = rig.db.prepare(
        "SELECT state FROM managed_tool_requests WHERE session_id = ? AND tool_use_id = 'slow_bash_1'",
      ).get(session.id) as { state: string } | undefined;
      expect(row?.state).toBe("cancelled");

      // Release the blocked mock command; late completion must not publish a result.
      releaseSlow();
      await new Promise((r) => setTimeout(r, 100));

      const afterInterrupt = await rig.history(session.id);
      expect(afterInterrupt.some((e) => e.type === "user.tool_result" && e.tool_use_id === "slow_bash_1")).toBe(false);
      expect(afterInterrupt.some((e) => e.type === "session.status_idle" && e.stop_reason?.type === "end_turn")).toBe(true);

      if (!queued) await followUp(messages[0]!);
      await expect.poll(
        async () => (await rig.history(session.id)).some(
          (e) => e.type === "agent.message" && JSON.stringify(e.content).includes("Recovered cleanly on follow-up turn."),
        ),
        { timeout: 15_000 },
      ).toBe(true);
      await expect.poll(() => rig.settled(session.id)).toBe(true);
      const completed = await rig.history(session.id);
      expect(completed.filter(e => e.type === "agent.message")).toHaveLength(1);
      expect(completed.filter(e => e.type === "session.status_idle")).toHaveLength(2);
      expect(followUpInput.match(/follow-up-\d+/g)).toEqual(messages);
      expect(faux.state.callCount).toBe(2);
    } finally {
      releaseSlow();
      await rig.close();
    }
  }, 30_000);

  it("settles an expired side-effecting worker lease to dispatched_unknown without blind retry and blocks duplicate replay", async () => {
    let runCount = 0;
    let releaseStuck!: () => void;
    const stuckGate = new Promise<void>((resolve) => { releaseStuck = resolve; });

    const rig = await createRig({
      wrapSandbox: (target) => new Proxy(target, {
        get(obj, key) {
          if (key === "exec") {
            return async (command: string, ...args: any[]) => {
              if (command !== "side-effect-once") return obj.exec(command, ...args);
              runCount += 1;
              await stuckGate;
              return "late-stale-result";
            };
          }
          const value = Reflect.get(obj, key, obj);
          return typeof value === "function" ? value.bind(obj) : value;
        },
      }),
    });

    const rwDb = new Database(join(rig.dir, "oma.db"));
    try {
      const faux = fauxProvider({ tokensPerSecond: 100_000 });
      faux.setResponses([
        fauxAssistantMessage([
          fauxToolCall("bash", { command: "side-effect-once" }, { id: "exp_bash_1" }),
        ], { stopReason: "toolUse" }),
        // Model attempts to replay the exact same side-effecting call after unknown outcome.
        fauxAssistantMessage([
          fauxToolCall("bash", { command: "side-effect-once" }, { id: "exp_bash_replay" }),
        ], { stopReason: "toolUse" }),
      ]);
      const models = createModels();
      models.setProvider(faux.provider);
      const harnessId = `durable-lease-expiry-${crypto.randomUUID()}`;
      registerHarness(harnessId, () => ({
        async run(ctx: HarnessContext) {
          await new PiHarness().run({
            ...ctx,
            pi: { models, model: faux.getModel(), thinkingLevel: "off", speed: "standard" },
          });
        },
      }));

      const agent = await rig.request("/v1/agents", {
        name: "expiry-agent",
        model: "durable-worker-model",
        system: "Run bash.",
        _oma: { harness: harnessId },
        tools: [{ type: "agent_toolset_20260401" }],
      });
      const env = await rig.request("/v1/environments", {
        name: "expiry-env",
        config: { type: "cloud" },
      });
      const session = await rig.request("/v1/sessions", {
        agent: { type: "agent", id: agent.id, version: agent.version },
        environment_id: env.id,
      });

      await rig.request(`/v1/sessions/${session.id}/events`, {
        events: [{ type: "user.message", content: [{ type: "text", text: "Run once." }] }],
      });
      await expect.poll(() => runCount, { timeout: 15_000 }).toBe(1);

      // Force the claimed lease to expire so reclaimExpired runs on the live worker.
      rwDb.prepare(
        "UPDATE managed_tool_requests SET lease_expires_at_ms = 1 WHERE session_id = ? AND tool_use_id = 'exp_bash_1' AND state = 'claimed'",
      ).run(session.id);

      // Side-effecting lease expiry must settle to dispatched_unknown (never re-execute),
      // resume the model with an error + session.warning, and park the replay for approval.
      await expect.poll(
        async () => rig.settled(session.id) && (await rig.history(session.id)).some(
          (e) => e.type === "session.status_idle" && e.stop_reason?.type === "requires_action",
        ),
        { timeout: 15_000 },
      ).toBe(true);

      // Release the stale in-flight handler; its stale fence must not overwrite the row.
      releaseStuck();
      await new Promise((r) => setTimeout(r, 100));

      expect(runCount).toBe(1);
      expect(faux.state.callCount).toBe(2);

      const row = rig.db.prepare(
        "SELECT state, result_json FROM managed_tool_requests WHERE session_id = ? AND tool_use_id = 'exp_bash_1'",
      ).get(session.id) as { state: string; result_json: string | null };
      expect(row.state).toBe("completed");
      expect(JSON.parse(row.result_json ?? "{}")).toMatchObject({
        status: "failed",
        isError: true,
        outcome: "dispatched_unknown",
      });

      const events = await rig.history(session.id);
      const warnings = events.filter((e) => e.type === "session.warning" && e.source === "tool_outcome_unknown");
      expect(warnings).toContainEqual(
        expect.objectContaining({
          type: "session.warning",
          source: "tool_outcome_unknown",
          details: expect.objectContaining({
            outcome: "dispatched_unknown",
            toolUseId: "exp_bash_1",
          }),
        }),
      );
      expect(warnings).toContainEqual(
        expect.objectContaining({
          type: "session.warning",
          source: "tool_outcome_unknown",
          details: expect.objectContaining({
            outcome: "dispatched_unknown",
            toolUseId: "exp_bash_1",
            retryRequestId: "exp_bash_replay",
          }),
        }),
      );
      expect(events.some((e) =>
        e.type === "agent.tool_result"
        && e.tool_use_id === "exp_bash_1"
        && e.is_error === true,
      )).toBe(true);
      expect(events.filter((e) => e.type === "session.status_idle")).toEqual([
        expect.objectContaining({
          stop_reason: { type: "requires_action", event_ids: ["exp_bash_replay"] },
        }),
      ]);
    } finally {
      releaseStuck();
      rwDb.close();
      await rig.close();
    }
  }, 30_000);

  it("supports WORKSPACE_STRATEGY=checkpoint_restore on parked durable tool-worker turns without failing on missing execution fence", async () => {
    const rig = await createRig({ workspaceStrategy: "checkpoint_restore" });
    try {
      const faux = fauxProvider({ tokensPerSecond: 100_000 });
      const seenMessages: unknown[] = [];
      faux.setResponses([
        fauxAssistantMessage([
          fauxToolCall("write", { file_path: "/workspace/ckpt.txt", content: "durable-checkpoint-ok" }, { id: "ckpt_write_1" }),
        ], { stopReason: "toolUse" }),
        fauxAssistantMessage([
          fauxToolCall("read", { file_path: "/workspace/ckpt.txt" }, { id: "ckpt_read_1" }),
        ], { stopReason: "toolUse" }),
        (context) => {
          seenMessages.push(structuredClone(context.messages));
          return fauxAssistantMessage("Checkpoint restore tool cycle succeeded.");
        },
      ]);
      const models = createModels();
      models.setProvider(faux.provider);
      const harnessId = `durable-ckpt-${crypto.randomUUID()}`;
      registerHarness(harnessId, () => ({
        async run(ctx: HarnessContext) {
          await new PiHarness().run({
            ...ctx,
            pi: { models, model: faux.getModel(), thinkingLevel: "off", speed: "standard" },
          });
        },
      }));

      const agent = await rig.request("/v1/agents", {
        name: "ckpt-agent",
        model: "durable-worker-model",
        system: "Write then read.",
        _oma: { harness: harnessId },
        tools: [{ type: "agent_toolset_20260401" }],
      });
      const env = await rig.request("/v1/environments", { name: "ckpt-env", config: { type: "cloud" } });
      const session = await rig.request("/v1/sessions", {
        agent: { type: "agent", id: agent.id, version: agent.version },
        environment_id: env.id,
      });

      await rig.request(`/v1/sessions/${session.id}/events`, {
        events: [{ type: "user.message", content: [{ type: "text", text: "Write and read." }] }],
      });
      await expect.poll(
        async () => rig.settled(session.id) && (await rig.history(session.id)).some(
          (e) => e.type === "session.status_idle" && e.stop_reason?.type === "end_turn",
        ),
        { timeout: 15_000 },
      ).toBe(true);

      const events = await rig.history(session.id);
      expect(events.filter((e) => e.type === "session.error")).toEqual([]);
      expect(JSON.stringify(seenMessages[0])).toContain("durable-checkpoint-ok");
    } finally {
      await rig.close();
    }
  }, 30_000);

  it("keeps always_ask tools excluded from codemode inside NodeManagedToolWorker (no permission bypass)", async () => {
    const rig = await createRig();
    try {
      const faux = fauxProvider({ tokensPerSecond: 100_000 });
      const seenMessages: unknown[] = [];
      faux.setResponses([
        fauxAssistantMessage([
          fauxToolCall("codemode", {
            code: "let bashErr = ''; try { void tools.bash; } catch (e) { bashErr = String(e); } text(JSON.stringify({ bashErr, hasRead: typeof tools.read, names: ALL_TOOLS.map(t => t.name) }))",
          }, { id: "cm_perm_1" }),
        ], { stopReason: "toolUse" }),
        (context) => {
          seenMessages.push(structuredClone(context.messages));
          return fauxAssistantMessage("Checked codemode permissions.");
        },
      ]);
      const models = createModels();
      models.setProvider(faux.provider);
      const harnessId = `durable-cm-perm-${crypto.randomUUID()}`;
      registerHarness(harnessId, () => ({
        async run(ctx: HarnessContext) {
          await new PiHarness().run({
            ...ctx,
            pi: { models, model: faux.getModel(), thinkingLevel: "off", speed: "standard" },
          });
        },
      }));

      const agent = await rig.request("/v1/agents", {
        name: "cm-perm-agent",
        model: "durable-worker-model",
        system: "Inspect codemode tools.",
        _oma: { harness: harnessId },
        tools: [{
          type: "agent_toolset_20260401",
          configs: [
            { name: "codemode", enabled: true, permission_policy: { type: "always_allow" } },
            { name: "read", enabled: true, permission_policy: { type: "always_allow" } },
            { name: "bash", enabled: true, permission_policy: { type: "always_ask" } },
          ],
        }],
      });
      const env = await rig.request("/v1/environments", { name: "cm-env", config: { type: "cloud" } });
      const session = await rig.request("/v1/sessions", {
        agent: { type: "agent", id: agent.id, version: agent.version },
        environment_id: env.id,
      });

      await rig.request(`/v1/sessions/${session.id}/events`, {
        events: [{ type: "user.message", content: [{ type: "text", text: "Check tools." }] }],
      });
      await expect.poll(
        async () => rig.settled(session.id) && (await rig.history(session.id)).some(
          (e) => e.type === "session.status_idle" && e.stop_reason?.type === "end_turn",
        ),
        { timeout: 20_000 },
      ).toBe(true);

      const serialized = JSON.stringify(seenMessages[0]);
      expect(serialized).toContain("tools.bash does not exist");
      expect(serialized).toContain('\\"hasRead\\":\\"function\\"');
      expect(serialized).not.toContain('\\"bash\\"');
    } finally {
      await rig.close();
    }
  }, 30_000);

  it("defers user.define_outcome evaluation across parked durable tool calls and parked revision turns", async () => {
    const rig = await createRig({
      wrapSandbox: (target) => new Proxy(target, {
        get(obj, key) {
          if (key === "readFile") {
            return async (filePath: string, ...args: any[]) => {
              if (filePath === "/workspace/draft.txt") return "draft-v1";
              if (filePath === "/workspace/final.txt") return "final-v2";
              return obj.readFile(filePath, ...args);
            };
          }
          const value = Reflect.get(obj, key, obj);
          return typeof value === "function" ? value.bind(obj) : value;
        },
      }),
    });
    const originalFetch = globalThis.fetch;
    let judgeCall = 0;
    const revisionContexts: unknown[] = [];
    try {
      // Intercept judge LLM calls pointed at http://judge.invalid while passing localhost rig HTTP through.
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url.startsWith("http://judge.invalid")) {
          const body = typeof init?.body === "string" ? JSON.parse(init.body) as { stream?: boolean } : {};
          const msg = {
            id: `msg_judge_${judgeCall}`,
            type: "message",
            role: "assistant",
            model: "durable-outcome-model",
            content: [{ type: "text", text: "ok" }],
            stop_reason: "end_turn",
            stop_sequence: null,
            usage: { input_tokens: 10, output_tokens: 5 },
          };
          if (!body.stream) {
            return new Response(JSON.stringify(msg), {
              status: 200,
              headers: { "content-type": "application/json" },
            });
          }
          judgeCall += 1;
          const sse =
            judgeCall === 1
              ? [
                  { type: "message_start", message: { ...msg, id: `msg_judge_${judgeCall}`, content: [], stop_reason: null } },
                  { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
                  {
                    type: "content_block_delta",
                    index: 0,
                    delta: {
                      type: "text_delta",
                      text: JSON.stringify({
                        result: "needs_revision",
                        explanation: "Read /workspace/final.txt and include final-v2",
                      }),
                    },
                  },
                  { type: "content_block_stop", index: 0 },
                  { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 5 } },
                  { type: "message_stop" },
                ]
              : judgeCall === 2
                ? [
                    { type: "message_start", message: { ...msg, id: `msg_judge_${judgeCall}`, content: [], stop_reason: null } },
                    { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "eval_read_final", name: "read_file", input: {} } },
                    {
                      type: "content_block_delta",
                      index: 0,
                      delta: { type: "input_json_delta", partial_json: JSON.stringify({ file_path: "/workspace/final.txt" }) },
                    },
                    { type: "content_block_stop", index: 0 },
                    { type: "message_delta", delta: { stop_reason: "tool_use", stop_sequence: null }, usage: { output_tokens: 5 } },
                    { type: "message_stop" },
                  ]
                : [
                    { type: "message_start", message: { ...msg, id: `msg_judge_${judgeCall}`, content: [], stop_reason: null } },
                    { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "eval_submit_ok", name: "submit_verdict", input: {} } },
                    {
                      type: "content_block_delta",
                      index: 0,
                      delta: {
                        type: "input_json_delta",
                        partial_json: JSON.stringify({
                          result: "satisfied",
                          completeness: "complete",
                          explanation: "Includes final-v2",
                          evidence: [{ kind: "file", target: "/workspace/final.txt", summary: "verified final-v2" }],
                        }),
                      },
                    },
                    { type: "content_block_stop", index: 0 },
                    { type: "message_delta", delta: { stop_reason: "tool_use", stop_sequence: null }, usage: { output_tokens: 5 } },
                    { type: "message_stop" },
                  ];
          return new Response(
            sse.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""),
            { status: 200, headers: { "content-type": "text/event-stream" } },
          );
        }
        return originalFetch(input, init);
      }) as typeof fetch;

      await rig.request("/v1/oma/model_cards", {
        provider: "ant",
        model_id: "durable-outcome-model",
        api_key: "test-key",
        base_url: "http://judge.invalid/v1",
      });

      const faux = fauxProvider({ tokensPerSecond: 100_000 });
      faux.setResponses([
        // Turn 1 (user.define_outcome): parks on durable read
        fauxAssistantMessage([
          fauxToolCall("read", { file_path: "/workspace/draft.txt" }, { id: "out_read_1" }),
        ], { stopReason: "toolUse" }),
        // Turn 2 (resumed after out_read_1): replies with draft -> judge returns needs_revision
        fauxAssistantMessage("Draft content: draft-v1"),
        // Turn 2 revision: parks on durable read of final.txt
        fauxAssistantMessage([
          fauxToolCall("read", { file_path: "/workspace/final.txt" }, { id: "out_read_2" }),
        ], { stopReason: "toolUse" }),
        // Turn 3 (resumed after out_read_2): sees reconstructed revision feedback -> answers final-v2 -> satisfied!
        (context) => {
          revisionContexts.push(structuredClone(context.messages));
          return fauxAssistantMessage("Final content: final-v2");
        },
      ]);
      const models = createModels();
      models.setProvider(faux.provider);
      const harnessId = `durable-outcome-${crypto.randomUUID()}`;
      registerHarness(harnessId, () => ({
        async run(ctx: HarnessContext) {
          await new PiHarness().run({
            ...ctx,
            pi: { models, model: faux.getModel(), thinkingLevel: "off", speed: "standard" },
          });
        },
      }));

      const agent = await rig.request("/v1/agents", {
        name: "outcome-agent",
        model: "durable-outcome-model",
        system: "Satisfy the outcome.",
        _oma: { harness: harnessId },
        tools: [{ type: "agent_toolset_20260401" }],
      });
      const env = await rig.request("/v1/environments", { name: "outcome-env", config: { type: "cloud" } });
      const session = await rig.request("/v1/sessions", {
        agent: { type: "agent", id: agent.id, version: agent.version },
        environment_id: env.id,
      });

      await rig.request(`/v1/sessions/${session.id}/events`, {
        events: [{
          type: "user.define_outcome",
          description: "Report the final file content.",
          rubric: { type: "text", content: "Must contain final-v2." },
          max_iterations: 3,
        }],
      });
      await expect.poll(
        async () => rig.settled(session.id) && (await rig.history(session.id)).some(
          (e) => e.type === "session.status_idle" && e.stop_reason?.type === "end_turn",
        ),
        { timeout: 20_000 },
      ).toBe(true);

      const events = await rig.history(session.id);
      const evalEnds = events.filter((e) => e.type === "span.outcome_evaluation_end");
      expect(evalEnds.map((e) => ({ iteration: e.iteration, result: e.result }))).toEqual([
        { iteration: 0, result: "needs_revision" },
        { iteration: 1, result: "satisfied" },
      ]);
      expect(JSON.stringify(revisionContexts[0])).toContain("outcome_feedback");
      expect(JSON.stringify(revisionContexts[0])).toContain("final-v2");
    } finally {
      globalThis.fetch = originalFetch;
      await rig.close();
    }
  }, 30_000);
});
