import { afterEach, describe, expect, it, vi } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
} from "@earendil-works/pi-ai";
import {
  buildTools,
  PiHarness,
  registerHarness,
  ToolFailureError,
  type HarnessContext,
} from "@open-managed-agents/agent-harness";
import { InMemoryBlobStore } from "@open-managed-agents/blob-store";
import { createBetterSqlite3SqlClient } from "@open-managed-agents/sql-client";
import {
  ensureSessionExecutionCoordinatorSchema,
  SqlSessionExecutionCoordinator,
} from "@open-managed-agents/session-runtime-sql";
import {
  SandboxExecutionFencedError,
  SandboxReadinessTimeoutError,
  supportsDuplexProcess,
  type SandboxDuplexProcess,
  type SandboxExecutor,
} from "@open-managed-agents/sandbox";
import type {
  Environment,
  Session,
  SessionEventView,
} from "@open-managed-agents/managed-agents-application";
import {
  DefaultNodeManagedSessionRunner,
  type DefaultNodeManagedSessionRunnerDependencies,
} from "../../../packages/control-plane-node/src/lib/node-managed-session-runner.js";
import type { NodeManagedSessionRunnerAcceptInput } from "../../../packages/control-plane-node/src/lib/node-managed-session-runtime.js";
import { NodeManagedWorkspaceCheckpoints } from "../../../packages/control-plane-node/src/lib/node-managed-workspace-checkpoints.js";
import { loadNodeConfig } from "../src/config";
import { nodeDefaults } from "../src/components";
import { createNodeControlPlane, type NodeControlPlane } from "../src/control-plane";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

const now = "2026-10-26T08:00:00.000Z";

function makeSession(harness?: string, id = "session_background"): Session {
  return {
    id,
    agent: {
      id: `agent_${harness ?? "default"}`,
      name: harness ?? "Default",
      description: null,
      model: { id: "deepseek-flash" },
      mcpServers: [],
      multiagent: null,
      skills: [],
      system: null,
      tools: [{ type: "agent_toolset_20260401" }],
      version: 1,
      ...(harness !== undefined ? { openma: { harness } } : {}),
    },
    archivedAt: null,
    budget: null,
    createdAt: now,
    environmentId: "env_01",
    metadata: {},
    outcomeEvaluations: [],
    resources: [],
    stats: {},
    status: "running",
    title: null,
    updatedAt: now,
    usage: {},
    vaultIds: [],
  };
}

const environment: Environment = {
  id: "env_01",
  archivedAt: null,
  config: {
    type: "cloud",
    networking: { type: "unrestricted" },
    packages: { apt: [], cargo: [], gem: [], go: [], npm: [], pip: [] },
  },
  createdAt: now,
  updatedAt: now,
  description: null,
  metadata: {},
  name: "OpenSandbox",
};

const scope = { workspaceId: "workspace_01", sessionId: "session_background" };
const runners: Array<{ runner: DefaultNodeManagedSessionRunner; scope: { workspaceId: string; sessionId: string } }> = [];
const tempDirs: string[] = [];
const controlPlanes: NodeControlPlane[] = [];

afterEach(async () => {
  await Promise.all(runners.splice(0).map(({ runner, scope: s }) => runner.stop(s)));
  await Promise.all(controlPlanes.splice(0).map((cp) => cp.stop("test")));
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

function makeFakeSandbox(order: string[], options: { withDuplex?: boolean; workspaceRoot?: string } = {}) {
  const base = {
    exec: vi.fn(async () => { order.push("exec"); return "sandbox result"; }),
    readFile: vi.fn(async () => "file contents"),
    readFileBytes: vi.fn(async () => new TextEncoder().encode("binary bytes")),
    writeFile: vi.fn(async () => "written"),
    writeFileBytes: vi.fn(async () => "written-bytes"),
    destroy: vi.fn(async () => undefined),
    resolveWorkspaceRoot: vi.fn(async () => options.workspaceRoot ?? "/workspace"),
    runtimeHandle: () => ({ provider: "test", runtimeId: "runtime_01" }),
    runtimeCapabilities: () => ({ lease: true, suspend: [], checkpoint: [] }),
    status: vi.fn(async () => "running" as const),
    renewLease: vi.fn(async () => undefined),
    suspend: async () => { throw new Error("unsupported"); },
    resume: async () => undefined,
    checkpoint: async () => { throw new Error("unsupported"); },
  };
  if (options.withDuplex) {
    return Object.assign(base, {
      spawnDuplexProcess: vi.fn(async (): Promise<SandboxDuplexProcess> => {
        order.push("spawnDuplexProcess");
        return {
          stdin: new WritableStream(),
          stdout: new ReadableStream(),
          stderr: new ReadableStream(),
          kill: async () => undefined,
          exited: Promise.resolve({ code: 0, signal: null }),
        };
      }),
    });
  }
  return base;
}

interface FixtureOptions {
  harness?: string;
  sessionId?: string;
  backgroundOption?: "backgroundSandbox" | "backgroundPiSandbox" | "disabledOverride";
  useRealBuildTools?: boolean;
  sandboxReadinessTimeoutMs?: number;
  withDuplex?: boolean;
  workspaceRoot?: string;
  isExecutionFenceActive?: DefaultNodeManagedSessionRunnerDependencies["isExecutionFenceActive"];
  refreshSandboxEnvironment?: DefaultNodeManagedSessionRunnerDependencies["refreshSandboxEnvironment"];
  confirmedTools?: DefaultNodeManagedSessionRunnerDependencies["confirmedTools"];
  workspaceCheckpoints?: NodeManagedWorkspaceCheckpoints;
}

function fixture(options: FixtureOptions = {}) {
  const session = makeSession(options.harness, options.sessionId ?? scope.sessionId);
  const fixtureScope = { workspaceId: scope.workspaceId, sessionId: session.id };
  const creation = deferred<void>();
  const order: string[] = [];
  const sandbox = makeFakeSandbox(order, {
    withDuplex: options.withDuplex,
    workspaceRoot: options.workspaceRoot,
  });
  const run = vi.fn(async (ctx: HarnessContext) => {
    ctx.runtime.broadcast({ type: "agent.message", content: [{ type: "text", text: "你好" }] });
  });
  const buildSandbox = vi.fn(async () => {
    order.push("create");
    await creation.promise;
    return sandbox;
  });
  const prepareSandbox = vi.fn(async () => { order.push("prepare"); });
  const refreshSandboxEnvironment = options.refreshSandboxEnvironment ?? vi.fn(async () => undefined);
  const synchronizeSandbox = vi.fn(async () => undefined);
  const afterExecution = vi.fn(async () => undefined);
  const backgroundFlag =
    options.backgroundOption === "backgroundPiSandbox"
      ? { backgroundPiSandbox: true }
      : options.backgroundOption === "disabledOverride"
        ? { backgroundSandbox: false, backgroundPiSandbox: true }
        : { backgroundSandbox: true };
  const runner = new DefaultNodeManagedSessionRunner({
    ...backgroundFlag,
    ...(options.sandboxReadinessTimeoutMs !== undefined
      ? { sandboxReadinessTimeoutMs: options.sandboxReadinessTimeoutMs }
      : {}),
    ...(options.isExecutionFenceActive !== undefined
      ? { isExecutionFenceActive: options.isExecutionFenceActive }
      : {}),
    ...(options.workspaceCheckpoints !== undefined
      ? { workspaceCheckpoints: options.workspaceCheckpoints }
      : {}),
    buildSandbox,
    prepareSandbox,
    refreshSandboxEnvironment,
    synchronizeSandbox,
    afterExecution,
    sandboxLease: { ttlMs: 9_000, intervalMs: 3_000 },
    buildModel: async () => { order.push("model"); return {} as HarnessContext["model"]; },
    buildTools: options.useRealBuildTools
      ? async ({ sandbox: sb }) => buildTools(
          {
            id: session.agent.id,
            name: session.agent.name,
            model: "deepseek-flash",
            system: "test",
            tools: [{ type: "agent_toolset_20260401" }],
            mcp_servers: [],
            skills: [],
          } as Parameters<typeof buildTools>[0],
          sb,
          { ANTHROPIC_API_KEY: "test" },
        )
      : async () => ({}),
    buildHarness: () => ({ run }),
    buildHarnessContext: async (input) => ({ ...input } as unknown as HarnessContext),
    confirmedTools: options.confirmedTools ?? {
      execute: async () => { throw new Error("unexpected confirmation"); },
    },
    outcomes: { evaluate: async () => { throw new Error("unexpected evaluation"); } },
    clock: { now: () => new Date(now) },
    ids: { nextEventId: () => crypto.randomUUID() },
  });
  runners.push({ runner, scope: fixtureScope });
  const output: Array<Record<string, unknown>> = [];
  const event = {
    id: "message_01",
    type: "user.message" as const,
    content: [{ type: "text" as const, text: "你好" }],
    processedAt: now,
  };
  const input: NodeManagedSessionRunnerAcceptInput = {
    ...fixtureScope,
    session,
    environment,
    initialEvents: [],
    events: [event],
    historyEvents: [event],
    executionFence: {
      ...fixtureScope,
      executionId: "execution_01",
      attemptId: "attempt_01",
      ownerId: "worker_01",
      generation: 1,
      expiresAt: "2026-10-26T09:00:00.000Z",
    },
    output: async (frame) => { output.push(frame as Record<string, unknown>); },
  };
  return {
    runner,
    scope: fixtureScope,
    session,
    input,
    creation,
    sandbox,
    run,
    buildSandbox,
    prepareSandbox,
    refreshSandboxEnvironment,
    synchronizeSandbox,
    afterExecution,
    output,
    order,
  };
}

const HOST_HARNESSES: ReadonlyArray<{ label: string; harness?: string }> = [
  { label: "pi", harness: "pi" },
  { label: "default (omitted)", harness: undefined },
  { label: "default (explicit)", harness: "default" },
  { label: "custom host harness", harness: "custom-host-harness" },
];

describe.each(HOST_HARNESSES)("ADR 0014 tool-wall barrier ($label)", ({ harness }) => {
  it("1. completes and streams a text-only turn with a never-ready sandbox (including real buildTools)", async () => {
    const f = fixture({ harness, useRealBuildTools: true });
    await f.runner.start(f.input);
    await vi.waitFor(() => expect(f.buildSandbox).toHaveBeenCalledOnce());
    await f.runner.accept(f.input);
    expect(f.run).toHaveBeenCalledOnce();
    expect(f.output).toContainEqual(expect.objectContaining({ type: "agent.message" }));
    expect(f.output).toContainEqual(expect.objectContaining({
      type: "session.status_idle",
      stop_reason: { type: "end_turn" },
    }));
    expect(f.runner.connectedSandbox(f.scope)).toBeNull();
    expect(f.prepareSandbox).not.toHaveBeenCalled();
    expect(f.sandbox.renewLease).not.toHaveBeenCalled();
    expect(f.synchronizeSandbox).not.toHaveBeenCalled();
    expect(f.afterExecution).not.toHaveBeenCalled();

    // Provisioning continues cleanly if the session stays open.
    f.creation.resolve();
    await vi.waitFor(() => expect(f.runner.connectedSandbox(f.scope)).toBe(f.sandbox));
    expect(f.prepareSandbox).toHaveBeenCalledOnce();
  });

  it("2. blocks sandbox tools at the tool wall during provisioning, shares one startup across concurrent operations, then reuses warm sandbox", async () => {
    const f = fixture({ harness, workspaceRoot: "/app" });
    let observedRoot = "";
    let observedBytes = "";
    f.run.mockImplementation(async (ctx) => {
      const [, , bytes, root] = await Promise.all([
        ctx.runtime.sandbox.exec("echo hello"),
        ctx.runtime.sandbox.writeFile("/workspace/test.txt", "hello"),
        ctx.runtime.sandbox.readFileBytes!("/workspace/data.bin"),
        ctx.runtime.sandbox.resolveWorkspaceRoot!(),
      ]);
      observedBytes = new TextDecoder().decode(bytes);
      observedRoot = root;
    });
    await f.runner.start(f.input);
    const turn = f.runner.accept(f.input);
    await vi.waitFor(() => expect(f.run).toHaveBeenCalledOnce());
    expect(f.sandbox.exec).not.toHaveBeenCalled();
    expect(f.sandbox.writeFile).not.toHaveBeenCalled();
    expect(f.sandbox.readFileBytes).not.toHaveBeenCalled();
    expect(f.sandbox.renewLease).not.toHaveBeenCalled();

    f.creation.resolve();
    await turn;
    expect(f.buildSandbox).toHaveBeenCalledOnce();
    expect(f.prepareSandbox).toHaveBeenCalledOnce();
    expect(f.order.indexOf("model")).toBeLessThan(f.order.indexOf("prepare"));
    expect(f.order.indexOf("prepare")).toBeLessThan(f.order.indexOf("exec"));
    expect(f.sandbox.exec).toHaveBeenCalledWith("echo hello");
    expect(f.sandbox.writeFile).toHaveBeenCalledWith("/workspace/test.txt", "hello");
    expect(observedBytes).toBe("binary bytes");
    expect(observedRoot).toBe("/app");
    expect(f.synchronizeSandbox).toHaveBeenCalledOnce();
    expect(f.afterExecution).toHaveBeenCalledOnce();

    await f.runner.start(f.input);
    await f.runner.accept(f.input);
    expect(f.buildSandbox).toHaveBeenCalledOnce();
    expect(f.prepareSandbox).toHaveBeenCalledOnce();
    expect(f.sandbox.exec).toHaveBeenCalledTimes(2);
  });

  it("3a. does not fail a text-only turn when background provisioning fails, and retries cleanly on next tool turn", async () => {
    const warning = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const f = fixture({ harness });
    let attempt = 0;
    f.buildSandbox.mockImplementation(async () => {
      attempt += 1;
      if (attempt === 1) throw new Error("sandbox provider unavailable");
      return f.sandbox;
    });

    await f.runner.start(f.input);
    await vi.waitFor(() => expect(warning).toHaveBeenCalled());
    await f.runner.accept(f.input);
    expect(f.output).toContainEqual(expect.objectContaining({ type: "agent.message" }));
    expect(f.output).not.toContainEqual(expect.objectContaining({ type: "session.error" }));
    expect(f.runner.connectedSandbox(f.scope)).toBeNull();

    // Next turn uses a sandbox tool -> retries provisioning and succeeds.
    f.run.mockImplementationOnce(async (ctx) => {
      const res = await ctx.runtime.sandbox.exec("echo recovered");
      ctx.runtime.broadcast({ type: "agent.message", content: [{ type: "text", text: res }] });
    });
    const turn2Input: NodeManagedSessionRunnerAcceptInput = {
      ...f.input,
      executionFence: { ...f.input.executionFence!, executionId: "execution_02", attemptId: "attempt_02" },
    };
    await f.runner.start(turn2Input);
    await f.runner.accept(turn2Input);
    expect(f.buildSandbox).toHaveBeenCalledTimes(2);
    expect(f.prepareSandbox).toHaveBeenCalledOnce();
    expect(f.sandbox.exec).toHaveBeenCalledWith("echo recovered");
    expect(f.runner.connectedSandbox(f.scope)).toBe(f.sandbox);
  });

  it("3b. surfaces provisioning failure cleanly as a tool error and retries cleanly on a subsequent turn", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const f = fixture({ harness, useRealBuildTools: true });
    let buildAttempt = 0;
    const firstBuild = deferred<SandboxExecutor>();
    f.buildSandbox.mockImplementation(async () => {
      buildAttempt += 1;
      if (buildAttempt === 1) return firstBuild.promise;
      return f.sandbox;
    });

    // Turn 1: built-in bash tool hits tool wall -> provisioning rejects -> tool boundary returns ToolFailureError (not session.error).
    f.run.mockImplementationOnce(async (ctx) => {
      const bashTool = ctx.tools.bash as { execute: (args: { command: string }) => Promise<unknown> };
      ctx.runtime.broadcast({ id: "tu_1", type: "agent.tool_use", name: "bash", input: { command: "echo hi" } });
      try {
        await bashTool.execute({ command: "echo hi" });
      } catch (err) {
        expect(err).toBeInstanceOf(ToolFailureError);
        ctx.runtime.broadcast({
          type: "agent.tool_result",
          tool_use_id: "tu_1",
          content: [{ type: "text", text: (err as Error).message }],
          is_error: true,
        });
      }
      ctx.runtime.broadcast({ type: "agent.message", content: [{ type: "text", text: "Sandbox failed to start; please retry." }] });
    });

    await f.runner.start(f.input);
    const turn1 = f.runner.accept(f.input);
    await vi.waitFor(() => expect(f.run).toHaveBeenCalledOnce());
    firstBuild.reject(new Error("provider quota exceeded"));
    await turn1;

    expect(f.output).toContainEqual(expect.objectContaining({
      type: "agent.tool_result",
      tool_use_id: "tu_1",
      is_error: true,
    }));
    expect(f.output).not.toContainEqual(expect.objectContaining({ type: "session.error" }));
    expect(f.synchronizeSandbox).not.toHaveBeenCalled();
    expect(f.runner.connectedSandbox(f.scope)).toBeNull();

    // Turn 2: retries cleanly and executes bash against the ready sandbox.
    f.run.mockImplementationOnce(async (ctx) => {
      const bashTool = ctx.tools.bash as { execute: (args: { command: string }) => Promise<string> };
      const out = await bashTool.execute({ command: "echo ok" });
      ctx.runtime.broadcast({ type: "agent.message", content: [{ type: "text", text: out }] });
    });
    const turn2Input: NodeManagedSessionRunnerAcceptInput = {
      ...f.input,
      executionFence: { ...f.input.executionFence!, executionId: "execution_02", attemptId: "attempt_02" },
    };
    await f.runner.start(turn2Input);
    await f.runner.accept(turn2Input);

    expect(buildAttempt).toBe(2);
    expect(f.sandbox.exec).toHaveBeenCalledOnce();
    expect(f.synchronizeSandbox).toHaveBeenCalledOnce();
    expect(f.afterExecution).toHaveBeenCalledOnce();
  });

  it("3c. enforces bounded sandboxReadinessTimeoutMs as a tool error without poisoning later retries", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const f = fixture({ harness, sandboxReadinessTimeoutMs: 25 });
    let observedTimeout: unknown;
    f.run.mockImplementationOnce(async (ctx) => {
      try {
        await ctx.runtime.sandbox.exec("echo slow");
      } catch (err) {
        observedTimeout = err;
        ctx.runtime.broadcast({
          type: "agent.tool_result",
          tool_use_id: "tu_timeout",
          content: [{ type: "text", text: (err as Error).message }],
          is_error: true,
        });
      }
      ctx.runtime.broadcast({ type: "agent.message", content: [{ type: "text", text: "Timed out waiting for sandbox." }] });
    });

    await f.runner.start(f.input);
    await f.runner.accept(f.input);
    expect(observedTimeout).toBeInstanceOf(SandboxReadinessTimeoutError);
    expect(f.output).not.toContainEqual(expect.objectContaining({ type: "session.error" }));
    expect(f.sandbox.exec).not.toHaveBeenCalled();
    expect(f.synchronizeSandbox).not.toHaveBeenCalled();

    // Now the sandbox finishes provisioning -> Turn 2 executes cleanly!
    f.creation.resolve();
    await vi.waitFor(() => expect(f.runner.connectedSandbox(f.scope)).toBe(f.sandbox));
    f.run.mockImplementationOnce(async (ctx) => {
      await ctx.runtime.sandbox.exec("echo after-timeout");
    });
    const turn2Input: NodeManagedSessionRunnerAcceptInput = {
      ...f.input,
      executionFence: { ...f.input.executionFence!, executionId: "execution_02", attemptId: "attempt_02" },
    };
    await f.runner.start(turn2Input);
    await f.runner.accept(turn2Input);
    expect(f.sandbox.exec).toHaveBeenCalledWith("echo after-timeout");
  });

  it("4a. stops provisioning after a text-only turn (even after cleanupAttempt) and destroys late allocations", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const f = fixture({ harness });
    await f.runner.start(f.input);
    await f.runner.accept(f.input);
    // Simulate NodeSessionExecutionWorker clearing attempt-scoped maps on turn end.
    f.runner.cleanupAttempt({ ...f.scope, attemptId: f.input.executionFence!.attemptId });
    expect(f.runner.inspectState().startupAborts).toEqual([]);

    await f.runner.stop(f.scope);
    f.creation.resolve();
    await vi.waitFor(() => expect(f.sandbox.destroy).toHaveBeenCalledOnce());
    expect(f.prepareSandbox).not.toHaveBeenCalled();
    expect(f.runner.connectedSandbox(f.scope)).toBeNull();
  });

  it("4b. cancels a tool waiting at the barrier on lease_lost and destroys late allocations without leak", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const f = fixture({ harness });
    f.run.mockImplementation(async (ctx) => { await ctx.runtime.sandbox.exec("echo hello"); });
    await f.runner.start(f.input);
    const turn = f.runner.accept(f.input);
    await vi.waitFor(() => expect(f.run).toHaveBeenCalledOnce());
    const rejected = expect(turn).rejects.toThrow();
    f.runner.cancel({ ...f.scope, reason: "lease_lost" });
    await rejected;
    f.creation.resolve();
    await vi.waitFor(() => expect(f.sandbox.destroy).toHaveBeenCalledOnce());
    expect(f.sandbox.exec).not.toHaveBeenCalled();
    expect(f.runner.connectedSandbox(f.scope)).toBeNull();
  });

  it("4c. unblocks a tool waiting at the barrier on user.interrupt, aborts provisioning, destroys late sandbox, and permits a clean follow-up turn", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const f = fixture({ harness });
    const firstAllocation = deferred<SandboxExecutor>();
    const firstSandbox = makeFakeSandbox(f.order);
    const secondSandbox = makeFakeSandbox(f.order);
    let builds = 0;
    f.buildSandbox.mockImplementation(async () => {
      builds += 1;
      return builds === 1 ? firstAllocation.promise : secondSandbox;
    });
    f.run.mockImplementationOnce(async (ctx) => {
      await ctx.runtime.sandbox.exec("echo interrupted");
    });

    await f.runner.start(f.input);
    const turn = f.runner.accept(f.input);
    await vi.waitFor(() => expect(f.run).toHaveBeenCalledOnce());

    await f.runner.accept({
      ...f.input,
      events: [{ id: "interrupt_01", type: "user.interrupt", processedAt: now }],
      historyEvents: [...f.input.historyEvents, { id: "interrupt_01", type: "user.interrupt", processedAt: now }],
    });
    await turn;

    expect(f.output).toContainEqual(expect.objectContaining({
      type: "session.status_idle",
      stop_reason: { type: "end_turn" },
    }));
    expect(f.output).not.toContainEqual(expect.objectContaining({ type: "session.error" }));

    // Late-resolving allocation from the interrupted turn is destroyed without leaking.
    firstAllocation.resolve(firstSandbox);
    await vi.waitFor(() => expect(firstSandbox.destroy).toHaveBeenCalledOnce());
    expect(firstSandbox.exec).not.toHaveBeenCalled();
    expect(f.runner.connectedSandbox(f.scope)).toBeNull();

    // Subsequent turn provisions cleanly and executes on the fresh sandbox.
    f.run.mockImplementationOnce(async (ctx) => {
      await ctx.runtime.sandbox.exec("echo next-turn");
    });
    const turn2Input: NodeManagedSessionRunnerAcceptInput = {
      ...f.input,
      executionFence: { ...f.input.executionFence!, executionId: "execution_02", attemptId: "attempt_02" },
    };
    await f.runner.start(turn2Input);
    await f.runner.accept(turn2Input);
    expect(secondSandbox.exec).toHaveBeenCalledWith("echo next-turn");
    expect(f.runner.connectedSandbox(f.scope)).toBe(secondSandbox);
  });
});

describe("configuration invalidation & option compatibility", () => {
  it.each([
    { harness: "pi", change: "packages" },
    { harness: "pi", change: "sandbox image" },
    { harness: undefined, change: "packages" },
    { harness: "custom-host", change: "sandbox image" },
  ])("reprepares changed $change before a tool uses a prior turn's pending sandbox (harness=$harness)", async ({ harness, change }) => {
    const f = fixture({ harness });
    await f.runner.start(f.input);
    await f.runner.accept(f.input);
    const changedEnvironment: Environment = change === "sandbox image"
      ? { ...environment, openma: { sandboxImage: "analytics" } }
      : {
          ...environment,
          config: {
            type: "cloud" as const,
            networking: { type: "unrestricted" as const },
            packages: { apt: [], cargo: [], gem: [], go: [], npm: ["typescript"], pip: [] },
          },
        };
    const changed: NodeManagedSessionRunnerAcceptInput = {
      ...f.input,
      environment: changedEnvironment,
      executionFence: { ...f.input.executionFence!, executionId: "execution_02", attemptId: "attempt_02" },
    };
    f.run.mockImplementation(async (ctx) => { await ctx.runtime.sandbox.exec("tsc --version"); });
    await f.runner.start(changed);
    const turn = f.runner.accept(changed);
    await vi.waitFor(() => expect(f.run).toHaveBeenCalledTimes(2));
    expect(f.sandbox.exec).not.toHaveBeenCalled();
    f.creation.resolve();
    await turn;
    expect(f.buildSandbox).toHaveBeenCalledTimes(2);
    expect(f.prepareSandbox).toHaveBeenCalledTimes(2);
    expect(f.prepareSandbox).toHaveBeenLastCalledWith(expect.objectContaining({ environment: changed.environment }));
    expect(f.sandbox.exec).toHaveBeenCalledOnce();
  });

  it("preserves backward compatibility when callers pass backgroundPiSandbox: true and honors backgroundSandbox: false override", async () => {
    const aliasFixture = fixture({ harness: undefined, backgroundOption: "backgroundPiSandbox" });
    await aliasFixture.runner.start(aliasFixture.input);
    await aliasFixture.runner.accept(aliasFixture.input);
    expect(aliasFixture.output).toContainEqual(expect.objectContaining({ type: "agent.message" }));
    expect(aliasFixture.runner.connectedSandbox(aliasFixture.scope)).toBeNull();

    const disabledFixture = fixture({
      harness: "pi",
      sessionId: "session_disabled_override",
      backgroundOption: "disabledOverride",
    });
    let startSettled = false;
    const startPromise = disabledFixture.runner.start(disabledFixture.input).then(() => { startSettled = true; });
    await vi.waitFor(() => expect(disabledFixture.buildSandbox).toHaveBeenCalledOnce());
    await Promise.resolve();
    expect(startSettled).toBe(false);
    disabledFixture.creation.resolve();
    await startPromise;
    expect(startSettled).toBe(true);
    expect(disabledFixture.runner.connectedSandbox(disabledFixture.scope)).toBe(disabledFixture.sandbox);
  });
});

describe("sandbox-placed harness boundary", () => {
  const customSandboxHarnessId = `test-sandbox-placed-${crypto.randomUUID()}`;
  registerHarness(
    {
      id: customSandboxHarnessId,
      label: "Test Sandbox Placed",
      description: "Test sandbox-placed harness",
      execution: { placement: "sandbox" },
      capabilities: { runtime_binding: null },
      requirements: [],
    },
    () => ({ run: async () => undefined }),
  );

  it.each([
    { label: "acp-sandbox", harness: "acp-sandbox" },
    { label: "custom placement=sandbox", harness: customSandboxHarnessId },
  ])("waits cleanly at start for $label without overlapping or deadlocking and preserves duplex capability", async ({ harness }) => {
    const f = fixture({ harness, withDuplex: true });
    let startSettled = false;
    const startPromise = f.runner.start(f.input).then(() => { startSettled = true; });
    await vi.waitFor(() => expect(f.buildSandbox).toHaveBeenCalledOnce());
    await Promise.resolve();
    expect(startSettled).toBe(false);

    f.creation.resolve();
    await startPromise;
    expect(startSettled).toBe(true);
    expect(f.prepareSandbox).toHaveBeenCalledOnce();
    expect(f.runner.connectedSandbox(f.scope)).toBe(f.sandbox);

    let duplexSupported = false;
    f.run.mockImplementationOnce(async (ctx) => {
      duplexSupported = supportsDuplexProcess(ctx.runtime.sandbox);
      if (supportsDuplexProcess(ctx.runtime.sandbox)) {
        await ctx.runtime.sandbox.spawnDuplexProcess({ command: "agent" });
      }
    });
    await f.runner.accept(f.input);
    expect(duplexSupported).toBe(true);
    expect(f.order).toContain("spawnDuplexProcess");
    expect(f.synchronizeSandbox).toHaveBeenCalledOnce();
    expect(f.afterExecution).toHaveBeenCalledOnce();
  });

  it("aborts an in-flight sandbox-placed start on cancel and destroys the late allocation", async () => {
    const f = fixture({ harness: "acp-sandbox", withDuplex: true });
    const startPromise = f.runner.start(f.input);
    await vi.waitFor(() => expect(f.buildSandbox).toHaveBeenCalledOnce());
    const rejected = expect(startPromise).rejects.toThrow();
    f.runner.cancel({ ...f.scope, reason: "lease_lost" });
    await rejected;

    f.creation.resolve();
    await vi.waitFor(() => expect(f.sandbox.destroy).toHaveBeenCalledOnce());
    expect(f.prepareSandbox).not.toHaveBeenCalled();
    expect(f.runner.connectedSandbox(f.scope)).toBeNull();
  });
});

describe("requires_action, checkpoint_restore, and execution fencing regressions", () => {
  it("preserves requires_action for custom tools and always_ask confirmations on non-Pi harnesses", async () => {
    const confirmedRun = vi.fn(async (input: { sandbox: SandboxExecutor }) => {
      const result = await input.sandbox.exec("echo confirmed");
      return { content: [{ type: "text" as const, text: result }], isError: false };
    });
    const f = fixture({
      harness: undefined,
      confirmedTools: { execute: confirmedRun },
    });

    // Turn 1: parks on one custom tool + one always_ask tool without touching the never-ready sandbox.
    f.run.mockImplementationOnce(async (ctx) => {
      ctx.runtime.broadcast({ id: "call_custom_1", type: "agent.custom_tool_use", name: "ask_user", input: {} });
      ctx.runtime.pendingConfirmations.push("call_custom_1");
      ctx.runtime.broadcast({ id: "call_ask_1", type: "agent.tool_use", name: "bash", input: { command: "echo confirmed" }, evaluated_permission: "ask" });
      ctx.runtime.pendingConfirmations.push("call_ask_1");
    });
    await f.runner.start(f.input);
    await f.runner.accept(f.input);
    expect(f.output).toContainEqual(expect.objectContaining({
      type: "session.status_idle",
      stop_reason: { type: "requires_action", event_ids: ["call_custom_1", "call_ask_1"] },
    }));
    expect(f.runner.connectedSandbox(f.scope)).toBeNull();

    // Interrupt while parked on requires_action remains a no-op.
    const interruptOutput: unknown[] = [];
    await f.runner.accept({
      ...f.input,
      events: [{ id: "int_parked", type: "user.interrupt", processedAt: now }],
      historyEvents: [...f.input.historyEvents, { id: "int_parked", type: "user.interrupt", processedAt: now }],
      output: async (frame) => { interruptOutput.push(frame); },
    });
    expect(interruptOutput).toEqual([]);

    // Partial custom tool answer parks on remaining call_ask_1 without touching the sandbox.
    const history: SessionEventView[] = [
      ...f.input.historyEvents,
      { id: "call_custom_1", type: "agent.custom_tool_use", name: "ask_user", input: {}, processedAt: now },
      { id: "call_ask_1", type: "agent.tool_use", name: "bash", input: { command: "echo confirmed" }, evaluatedPermission: "ask", processedAt: now },
      { id: "idle_1", type: "session.status_idle", stopReason: { type: "requires_action", eventIds: ["call_custom_1", "call_ask_1"] }, processedAt: now },
    ];
    const customAnswer = {
      id: "ans_custom_1",
      type: "user.custom_tool_result" as const,
      customToolUseId: "call_custom_1",
      content: [{ type: "text" as const, text: "yes" }],
      processedAt: now,
    };
    const partialOut: Array<Record<string, unknown>> = [];
    await f.runner.accept({
      ...f.input,
      events: [customAnswer],
      historyEvents: [...history, customAnswer],
      output: async (frame) => { partialOut.push(frame as Record<string, unknown>); },
    });
    expect(partialOut).toContainEqual(expect.objectContaining({
      type: "session.status_idle",
      stop_reason: { type: "requires_action", event_ids: ["call_ask_1"] },
    }));
    expect(f.runner.connectedSandbox(f.scope)).toBeNull();

    // Approving call_ask_1 hits the tool wall, waits for sandbox readiness, executes, and resumes the model.
    const allowEvent = {
      id: "confirm_1",
      type: "user.tool_confirmation" as const,
      toolUseId: "call_ask_1",
      result: "allow" as const,
      processedAt: now,
    };
    const finalOut: Array<Record<string, unknown>> = [];
    const resumed = f.runner.accept({
      ...f.input,
      executionFence: { ...f.input.executionFence!, executionId: "execution_02", attemptId: "attempt_02" },
      events: [allowEvent],
      historyEvents: [
        ...history,
        customAnswer,
        { id: "idle_2", type: "session.status_idle", stopReason: { type: "requires_action", eventIds: ["call_ask_1"] }, processedAt: now },
        allowEvent,
      ],
      output: async (frame) => { finalOut.push(frame as Record<string, unknown>); },
    });
    await vi.waitFor(() => expect(confirmedRun).toHaveBeenCalledOnce());
    expect(f.sandbox.exec).not.toHaveBeenCalled();

    f.creation.resolve();
    await resumed;
    expect(f.sandbox.exec).toHaveBeenCalledWith("echo confirmed");
    expect(finalOut).toContainEqual(expect.objectContaining({
      type: "agent.tool_result",
      tool_use_id: "call_ask_1",
    }));
    expect(finalOut).toContainEqual(expect.objectContaining({
      type: "session.status_idle",
      stop_reason: { type: "end_turn" },
    }));
    expect(f.synchronizeSandbox).toHaveBeenCalledOnce();
    expect(f.afterExecution).toHaveBeenCalledOnce();
  });

  it("preserves synchronous fenced checkpoint_restore even when backgroundSandbox: true on non-Pi harnesses", async () => {
    const dir = mkdtempSync(join(tmpdir(), "oma-bg-ckpt-"));
    tempDirs.push(dir);
    const sql = await createBetterSqlite3SqlClient(join(dir, "ckpt.db"));
    await ensureSessionExecutionCoordinatorSchema(sql);
    const coordinator = new SqlSessionExecutionCoordinator(sql);
    const claimedNow = Date.now();
    await coordinator.admit({
      execution: {
        id: "exec_ckpt",
        workspaceId: scope.workspaceId,
        sessionId: "session_ckpt",
        admittedAt: new Date(claimedNow - 100).toISOString(),
        events: [{ id: "e1", type: "user.message", content: [{ type: "text", text: "hi" }] }] as never,
      },
    });
    const claim = await coordinator.claim({
      workspaceId: scope.workspaceId,
      sessionId: "session_ckpt",
      ownerId: "worker_01",
      attemptId: "att_ckpt_1",
      claimedAt: new Date(claimedNow).toISOString(),
      leaseTtlMs: 120_000,
    });
    if (claim.type !== "claimed") throw new Error("expected claim");
    const checkpoints = new NodeManagedWorkspaceCheckpoints({
      sql,
      blobs: new InMemoryBlobStore(),
      intervalMs: 60_000,
    });
    await checkpoints.ensureSchema();

    const sbRoot = join(dir, "sb");
    for (const sub of ["workspace", "var-tmp", "tmp", "oma"]) mkdirSync(join(sbRoot, sub), { recursive: true });
    const dirs: Record<string, string> = { "/workspace": "workspace", "/var/tmp": "var-tmp", "/tmp": "tmp", "/oma": "oma" };
    const rewrite = (text: string, anchored: boolean) => text.replace(
      anchored ? /^(\/workspace|\/var\/tmp|\/tmp|\/oma)\b/ : /(\/workspace|\/var\/tmp|\/tmp|\/oma)\b/g,
      (d) => join(sbRoot, dirs[d]!),
    );
    const realSandbox: SandboxExecutor = {
      async exec(command) {
        const result = spawnSync("/bin/sh", ["-c", rewrite(command, false)], { encoding: "utf8" });
        return result.status === 0 ? result.stdout : `${result.stderr}[exit ${result.status}]`;
      },
      readFile: async (name) => readFileSync(rewrite(name, true), "utf8"),
      readFileBytes: async (name) => new Uint8Array(readFileSync(rewrite(name, true))),
      writeFile: async (name, content) => { writeFileSync(rewrite(name, true), content); return name; },
      writeFileBytes: async (name, content) => { writeFileSync(rewrite(name, true), content); return name; },
      destroy: async () => undefined,
    };
    const f = fixture({
      harness: undefined,
      sessionId: "session_ckpt",
      workspaceCheckpoints: checkpoints,
    });
    f.buildSandbox.mockImplementation(async () => {
      await f.creation.promise;
      return realSandbox as unknown as typeof f.sandbox;
    });
    const fencedInput: NodeManagedSessionRunnerAcceptInput = {
      ...f.input,
      executionFence: claim.fence,
    };

    let startSettled = false;
    const startPromise = f.runner.start(fencedInput).then(() => { startSettled = true; });
    await vi.waitFor(() => expect(f.buildSandbox).toHaveBeenCalledOnce());
    await Promise.resolve();
    expect(startSettled).toBe(false);

    f.creation.resolve();
    await startPromise;
    expect(startSettled).toBe(true);
    expect(f.prepareSandbox).toHaveBeenCalledOnce();
    expect(f.runner.connectedSandbox(f.scope)).toBe(realSandbox);

    await f.runner.accept(fencedInput);
    expect(f.synchronizeSandbox).toHaveBeenCalledOnce();
    expect(await checkpoints.active({
      workspaceId: scope.workspaceId,
      environmentId: environment.id,
      sessionId: "session_ckpt",
      workId: claim.fence.executionId,
    })).not.toBeNull();
  });

  it("refreshes the new attempt's executionFence when inheriting a prior text-only background sandbox and enforces fence validity", async () => {
    const refreshedAttempts: Array<string | undefined> = [];
    let fenceValid = true;
    const f = fixture({
      harness: "custom-fenced",
      isExecutionFenceActive: async () => fenceValid,
      refreshSandboxEnvironment: async (input) => {
        refreshedAttempts.push(input.executionFence?.attemptId);
      },
    });

    // Turn 1 (attempt_01): text-only completes while background provisioning is still pending.
    await f.runner.start(f.input);
    await f.runner.accept(f.input);
    f.runner.cleanupAttempt({ ...f.scope, attemptId: "attempt_01" });

    // Turn 2 (attempt_02): joins Turn 1's in-flight startup, refreshes with attempt_02, and runs tool.
    const turn2Input: NodeManagedSessionRunnerAcceptInput = {
      ...f.input,
      executionFence: { ...f.input.executionFence!, executionId: "execution_02", attemptId: "attempt_02" },
    };
    f.run.mockImplementationOnce(async (ctx) => {
      await ctx.runtime.sandbox.exec("echo bound");
    });
    await f.runner.start(turn2Input);
    const turn2 = f.runner.accept(turn2Input);
    await vi.waitFor(() => expect(f.run).toHaveBeenCalledTimes(2));
    f.creation.resolve();
    await turn2;

    expect(f.buildSandbox).toHaveBeenCalledOnce();
    expect(refreshedAttempts).toEqual(["attempt_01", "attempt_02"]);
    expect(f.sandbox.exec).toHaveBeenCalledWith("echo bound");

    // Turn 3 (attempt_03): revoked fence fails closed with SandboxExecutionFencedError at tool execution.
    fenceValid = false;
    let fencedError: unknown;
    f.run.mockImplementationOnce(async (ctx) => {
      try {
        await ctx.runtime.sandbox.exec("echo fenced-out");
      } catch (err) {
        fencedError = err;
      }
    });
    const turn3Input: NodeManagedSessionRunnerAcceptInput = {
      ...f.input,
      executionFence: { ...f.input.executionFence!, executionId: "execution_03", attemptId: "attempt_03" },
    };
    await f.runner.start(turn3Input);
    await f.runner.accept(turn3Input);
    expect(fencedError).toBeInstanceOf(SandboxExecutionFencedError);
    expect(f.sandbox.exec).toHaveBeenCalledOnce();

    // lease_lost for attempt_03 discards the bound sandbox cleanly.
    await f.runner.cancel({ ...f.scope, attemptId: "attempt_03", reason: "lease_lost" });
    expect(f.runner.connectedSandbox(f.scope)).toBeNull();
    expect(f.sandbox.destroy).toHaveBeenCalledOnce();
  });

  it("retries with the active caller's fence when a prior attempt's background startup fails on stale fence", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const f = fixture({ harness: "custom-handoff" });
    const firstPrepare = deferred<void>();
    const preparedAttempts: Array<string | undefined> = [];
    f.creation.resolve();
    f.prepareSandbox.mockImplementation(async (input) => {
      preparedAttempts.push(input.executionFence?.attemptId);
      if (input.executionFence?.attemptId === "attempt_01") {
        await firstPrepare.promise;
        throw new Error("The Session execution fence was lost while its sandbox was opened");
      }
    });

    // Turn 1 (attempt_01) finishes text-only while prepareSandbox is still running.
    await f.runner.start(f.input);
    await f.runner.accept(f.input);

    // Durable tool worker / Turn 2 (attempt_02) joins while attempt_01 fails on its stale fence.
    const toolRun = f.runner.executeToolWithSandbox({
      workspaceId: f.scope.workspaceId,
      session: f.session,
      environment,
      abortSignal: new AbortController().signal,
      executionFence: { ...f.input.executionFence!, executionId: "execution_02", attemptId: "tool_attempt_02" },
      run: async (sb) => sb.exec("echo retried-with-active-fence"),
    });
    firstPrepare.resolve();
    await expect(toolRun).resolves.toBe("sandbox result");
    expect(preparedAttempts).toEqual(["attempt_01", "tool_attempt_02"]);
  });
});

describe("Node control-plane end-to-end tool-wall barrier (node-managed.ts)", () => {
  it("streams text on a non-Pi custom host harness while sandbox creation is blocked, then waits at the durable tool worker for bash", async () => {
    const dir = mkdtempSync(join(tmpdir(), "oma-cp-tool-wall-"));
    tempDirs.push(dir);
    const sandboxGate = deferred<void>();
    let sandboxBuildStarts = 0;

    const config = loadNodeConfig({
      NODE_ENV: "test",
      AUTH_DISABLED: "1",
      PLATFORM_ROOT_SECRET: "tool-wall-control-plane-test-secret-padded",
      OPENMA_TEST_SANDBOX_PROVIDER: "local-subprocess",
      MEMORY_QUEUE: "disabled",
      DATABASE_PATH: join(dir, "oma.db"),
      AUTH_DATABASE_PATH: join(dir, "auth.db"),
      SANDBOX_WORKDIR: join(dir, "sandboxes"),
      MEMORY_BLOB_DIR: join(dir, "memories"),
      FILES_BLOB_DIR: join(dir, "files"),
      SESSION_OUTPUTS_DIR: join(dir, "outputs"),
    });
    const components = await nodeDefaults(config);
    const origFactory = components.sandbox;
    components.sandbox = async (...args) => {
      sandboxBuildStarts += 1;
      await sandboxGate.promise;
      return origFactory(...args);
    };
    if (components.sessionSandboxProvider) {
      const origProvider = components.sessionSandboxProvider.provider;
      components.sessionSandboxProvider = {
        ...components.sessionSandboxProvider,
        provider: {
          ...origProvider,
          create: async (...args) => {
            sandboxBuildStarts += 1;
            await sandboxGate.promise;
            return origProvider.create(...args);
          },
        },
      };
    }

    const cp = await createNodeControlPlane(components);
    controlPlanes.push(cp);
    await cp.start();

    const call = async (path: string, body?: unknown) => {
      const res = await cp.fetch(new Request(`http://cp${path}`, {
        method: body === undefined ? "GET" : "POST",
        headers: { "content-type": "application/json" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }));
      const json = await res.json();
      expect(res.ok, `${path} (${res.status}): ${JSON.stringify(json)}`).toBe(true);
      return json as any;
    };

    await call("/v1/oma/model_cards", {
      provider: "ant",
      model_id: "tool-wall-model",
      api_key: "test",
      base_url: "http://unused.invalid",
    });

    const faux = fauxProvider({ tokensPerSecond: 100_000 });
    faux.setResponses([
      // Turn 1: text-only reply while sandbox is NEVER ready!
      fauxAssistantMessage("Instant text reply before sandbox is ready!"),
      // Turn 2: tool call that waits at the tool wall until sandboxGate resolves!
      fauxAssistantMessage([
        fauxToolCall("bash", { command: "echo TOOL_WALL_READY" }, { id: "tw_bash_1" }),
      ], { stopReason: "toolUse" }),
      fauxAssistantMessage("Tool succeeded after sandbox became ready."),
    ]);
    const models = createModels();
    models.setProvider(faux.provider);

    const harnessId = `custom-tool-wall-${crypto.randomUUID()}`;
    registerHarness(harnessId, () => ({
      async run(ctx: HarnessContext) {
        await new PiHarness().run({
          ...ctx,
          pi: { models, model: faux.getModel(), thinkingLevel: "off", speed: "standard" },
        });
      },
    }));

    const agent = await call("/v1/agents", {
      name: "tool-wall-custom",
      model: "tool-wall-model",
      system: "Answer directly or use bash.",
      _oma: { harness: harnessId },
      tools: [{ type: "agent_toolset_20260401" }],
    });
    const env = await call("/v1/environments", {
      name: "tool-wall-env",
      config: { type: "cloud" },
    });
    const session = await call("/v1/sessions", {
      agent: { type: "agent", id: agent.id, version: agent.version },
      environment_id: env.id,
    });

    // Turn 1: text-only completes while sandboxGate is STILL blocked!
    await call(`/v1/sessions/${session.id}/events`, {
      events: [{ type: "user.message", content: [{ type: "text", text: "Hello!" }] }],
    });
    await expect.poll(async () => {
      const events = (await call(`/v1/sessions/${session.id}/events?limit=100&order=asc`)).data as any[];
      return events.some((e) => e.type === "session.status_idle" && e.stop_reason?.type === "end_turn");
    }, { timeout: 10_000 }).toBe(true);

    const turn1Events = (await call(`/v1/sessions/${session.id}/events?limit=100&order=asc`)).data as any[];
    expect(sandboxBuildStarts).toBeGreaterThanOrEqual(1);
    expect(turn1Events).toContainEqual(expect.objectContaining({
      type: "agent.message",
      content: [{ type: "text", text: "Instant text reply before sandbox is ready!" }],
    }));
    expect(turn1Events.filter((e) => e.type === "session.error")).toEqual([]);

    // Turn 2: calls bash -> parks on durable tool worker until sandboxGate resolves!
    await call(`/v1/sessions/${session.id}/events`, {
      events: [{ type: "user.message", content: [{ type: "text", text: "Run bash." }] }],
    });
    await expect.poll(async () => {
      const events = (await call(`/v1/sessions/${session.id}/events?limit=100&order=asc`)).data as any[];
      return events.some((e) => e.type === "agent.tool_use" && e.id === "tw_bash_1");
    }, { timeout: 10_000 }).toBe(true);

    // Release sandbox creation -> tool worker unblocks, executes bash, and Turn 2 finishes!
    sandboxGate.resolve();
    await expect.poll(async () => {
      const events = (await call(`/v1/sessions/${session.id}/events?limit=100&order=asc`)).data as any[];
      return events.filter((e) => e.type === "session.status_idle" && e.stop_reason?.type === "end_turn").length >= 2;
    }, { timeout: 15_000 }).toBe(true);

    const allEvents = (await call(`/v1/sessions/${session.id}/events?limit=100&order=asc`)).data as any[];
    expect(allEvents).toContainEqual(expect.objectContaining({
      type: "agent.tool_result",
      tool_use_id: "tw_bash_1",
      content: [expect.objectContaining({ type: "text", text: expect.stringContaining("TOOL_WALL_READY") })],
    }));
    expect(allEvents).toContainEqual(expect.objectContaining({
      type: "agent.message",
      content: [{ type: "text", text: "Tool succeeded after sandbox became ready." }],
    }));
    expect(allEvents.filter((e) => e.type === "session.error")).toEqual([]);
  }, 30_000);
});
