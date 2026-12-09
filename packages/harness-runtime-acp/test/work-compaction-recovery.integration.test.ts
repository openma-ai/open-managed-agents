import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";
import type { AcpRuntime, AcpSession, SessionOptions } from "@open-managed-agents/acp-runtime";
import { loadNodeConfig } from "../../../apps/main-node/src/config.js";
import { nodeDefaults } from "../../../apps/main-node/src/components.js";
import { createNodeControlPlane } from "../../../apps/main-node/src/control-plane.js";
import { WorkFinalizationApplication } from "../../managed-agents-application/src/work-finalization/application.js";
import { SqlWorkFinalization } from "../../managed-agents-adapters-sql/src/work-finalization.js";
import { buildWorkFinalizationRoutes } from "../../http-routes/src/work-finalization.js";
import { authenticateWorkFinalizationBearer } from "../../managed-agents-adapters-runtime/src/environment-work-session-token.js";
import { SqlEnvironmentWorkStore } from "../../environment-work-store-sql/src/index.js";
import { createNodeManagedAcpSupervisorApp } from "../src/node-supervisor.js";
import type { NodeAcpHarnessStateIo } from "../src/node.js";
import type { WorkControlRuntime } from "../src/work-control-runtime.js";
import { workRuntimeModules } from "./helpers/work-runtime-modules.js";

const { serve } = createRequire(new URL("../../../apps/main-node/package.json", import.meta.url).href)(
  "@hono/node-server",
) as typeof import("../../../apps/main-node/node_modules/@hono/node-server");

const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

async function realControlPlane(options: {
  initialEvents?: Array<Record<string, unknown>>;
  system?: string;
} = {}) {
  const { common, modes } = await workRuntimeModules();
  const runtime: WorkControlRuntime = {
    createSupervisor: common.createManagedAcpSupervisorHarness,
    createControlChannel: common.createManagedHarnessHttpControlChannel,
    applyPermissionMode: modes.applyAcpPermissionMode,
  };
  const root = await mkdtemp(join(tmpdir(), "work-compaction-recovery-"));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  const config = loadNodeConfig({
    NODE_ENV: "test",
    AUTH_DISABLED: "0",
    API_KEY: "test-admin",
    PROCESS_MODE: "api",
    LOG_LEVEL: "silent",
    PLATFORM_ROOT_SECRET: "test-work-compaction-root-secret-32-chars",
    OPENMA_TEST_SANDBOX_PROVIDER: "local-subprocess",
    DATABASE_PATH: join(root, "db.sqlite"),
    AUTH_DATABASE_PATH: join(root, "auth.sqlite"),
    MEMORY_BLOB_DIR: join(root, "memory"),
    SESSION_OUTPUTS_DIR: join(root, "outputs"),
    SANDBOX_WORKDIR: join(root, "sandbox"),
    MEMORY_QUEUE: "disabled",
  });
  const components = await nodeDefaults(config);
  const cp = await createNodeControlPlane(components);
  cleanup.push(() => cp.stop("test"));
  const sql = components.database.sql;
  const cipher = components.secrets!.cipherFor("managed.environment-work.secret");
  const store = new SqlEnvironmentWorkStore(sql, {
    seal: async ({ plaintext }) => ({ ciphertext: await cipher.encrypt(plaintext) }),
    open: async ({ ciphertext }) => ({ plaintext: await cipher.decrypt(ciphertext) }),
  });
  const finalRoutes = buildWorkFinalizationRoutes({
    authenticate: (token, method, path) =>
      authenticateWorkFinalizationBearer({
        token,
        method,
        path,
        crypto: components.secrets!.cipherFor("managed.environment-work.session-token"),
        now: () => new Date(),
        find: (claim) => store.find(claim),
      }),
    applicationFor: async () =>
      new WorkFinalizationApplication({
        persistence: new SqlWorkFinalization(sql),
        host: {
          async prepare() { return { type: "prepared" }; },
          async publish() { return { type: "published" }; },
        },
      }),
  });
  const server = serve({
    fetch: (request) => {
      const url = new URL(request.url);
      if (url.pathname.includes("/work-")) {
        url.pathname = url.pathname.replace("/v1/oma/sessions", "");
        return finalRoutes.fetch(new Request(url, request));
      }
      return cp.fetch(request);
    },
    hostname: "127.0.0.1",
    port: 0,
  });
  cleanup.push(() => new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve()))));
  if (!server.listening) await new Promise<void>((resolve) => server.once("listening", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("No HTTP address");
  const base = `http://127.0.0.1:${address.port}`;

  async function create(path: string, body: unknown): Promise<Record<string, unknown>> {
    const r = await fetch(base + path, {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": "test-admin" },
      body: JSON.stringify(body),
    });
    expect(r.status, await r.clone().text()).toBeLessThan(300);
    return (await r.json()) as Record<string, unknown>;
  }

  const env = await create("/v1/environments", {
    name: "compaction-env",
    config: { type: "cloud", networking: { type: "unrestricted" } },
  });
  const agent = await create("/v1/agents", {
    name: "compaction-agent",
    model: "claude-sonnet-4-6",
    system: options.system ?? "Platform policy instructions.",
    tools: [{ type: "agent_toolset_20260401", default_config: { enabled: true, permission_policy: { type: "always_allow" } } }],
    _oma: { harness: "acp-sandbox", acp: { agent: { registry: "claude-acp@0.94.0" } } },
  });
  const session = await create("/v1/sessions", {
    agent: agent.id,
    environment_id: env.id,
    initial_events: options.initialEvents ?? [],
  });
  const sessionId = String(session.id);
  const scope = {
    workspaceId: "default",
    environmentId: String(env.id),
    sessionId,
    workId: "compaction-work",
  };
  const now = new Date().toISOString();
  const token =
    "sk-ant-req-v1."
    + (await components.secrets!.cipherFor("managed.environment-work.session-token").encrypt(
      JSON.stringify({
        version: 1,
        ...scope,
        issuedAt: now,
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
        claimedAt: now,
        generation: 2,
        skills: [],
        files: [],
        memoryStores: [],
      }),
    ));
  await sql.prepare("DELETE FROM managed_environment_work WHERE session_id=?").bind(sessionId).run();
  await store.insert({
    workspaceId: "default",
    record: {
      work: {
        id: scope.workId,
        environmentId: scope.environmentId,
        data: { type: "session", id: sessionId },
        state: "active",
        createdAt: now,
        acknowledgedAt: now,
        latestHeartbeatAt: now,
        startedAt: now,
        metadata: {},
        stopRequestedAt: null,
        stoppedAt: null,
      },
      secret: { sessionsToken: token },
      claim: { generation: 2, workerId: "compaction-holder", claimedAt: now },
      heartbeatTtlSeconds: 90,
    },
  });

  const revision = async () =>
    (await sql.prepare("SELECT revision FROM managed_sessions WHERE id=?").bind(sessionId).first<{ revision: number }>())!.revision;
  const seedEvent = async (event: Record<string, unknown>, threadId: string | null = null) => {
    const rev = (await revision()) + 1;
    const raw = JSON.stringify({
      ...event,
      ...(threadId ? { sessionThreadId: threadId } : {}),
      processedAt: event.processedAt ?? now,
      source_position: {
        revision: rev,
        index: 0,
        ...(event.source_position as Record<string, unknown> | undefined),
      },
    });
    await sql
      .prepare("INSERT INTO managed_session_events(workspace_id,session_id,thread_id,id,type,document,processed_at) VALUES('default',?,?,?,?,?,?)")
      .bind(sessionId, threadId, event.id, event.type, raw, Date.now())
      .run();
    await sql.prepare("UPDATE managed_sessions SET revision=? WHERE id=?").bind(rev, sessionId).run();
    return rev;
  };
  const sendUser = (text: string) =>
    create(`/v1/sessions/${sessionId}/events`, {
      events: [{ type: "user.message", content: [{ type: "text", text }] }],
    });
  const sendInterrupt = () =>
    create(`/v1/sessions/${sessionId}/events`, {
      events: [{ type: "user.interrupt" }],
    });
  const allEvents = async () =>
    ((await sql.prepare("SELECT document FROM managed_session_events WHERE session_id=? ORDER BY rowid ASC").bind(sessionId).all<{ document: string }>()).results ?? [])
      .map((row) => JSON.parse(row.document) as Record<string, unknown>);

  const environment = {
    ANTHROPIC_ENVIRONMENT_ID: scope.environmentId,
    ANTHROPIC_SESSION_ID: sessionId,
    ANTHROPIC_WORK_ID: scope.workId,
    ANTHROPIC_WORK_SECRET: Buffer.from(JSON.stringify({ sessions_token: token, api_base_url: base })).toString("base64url"),
  };

  return { root, sql, runtime, scope, environment, base, token, seedEvent, sendUser, sendInterrupt, allEvents };
}

function fakeAcpRuntime(prompts: string[], seen: SessionOptions[], replyText = "acknowledged"): AcpRuntime {
  return {
    async start(sessionOptions) {
      seen.push(sessionOptions);
      let configOptions: AcpSession["configOptions"] = [
        {
          id: "mode",
          name: "Mode",
          category: "mode",
          type: "select",
          currentValue: "read-only",
          options: [
            { value: "read-only", name: "Read only" },
            { value: "agent", name: "Agent" },
            { value: "agent-full-access", name: "Full" },
          ],
        },
      ];
      return {
        id: `internal_${seen.length}`,
        acpSessionId: sessionOptions.resumeAcpSessionId ?? `native_${seen.length}`,
        options: sessionOptions,
        authMethods: [],
        protocolVersion: 1,
        agentInfo: { name: "@agentclientprotocol/codex-acp", version: "1.8.0" },
        agentCapabilities: {},
        initializeMeta: null,
        sessionSetupMeta: null,
        get configOptions() { return configOptions; },
        modes: null,
        promptCapabilities: {},
        supportsSessionFork: false,
        supportsSessionList: false,
        supportsSessionDelete: false,
        supportsSessionResume: true,
        supportsSessionClose: true,
        supportsAdditionalDirectories: false,
        supportsLogout: false,
        supportsProviders: false,
        supportsNes: false,
        nesCapabilities: null,
        positionEncoding: null,
        supportsSteering: true,
        async *prompt(text: string | readonly unknown[], dispatch?: { onDispatched?(): Promise<void> }) {
          await dispatch?.onDispatched?.();
          prompts.push(typeof text === "string" ? text : JSON.stringify(text));
          yield { sessionUpdate: "agent_message_chunk", content: { type: "text", text: replyText } };
          yield { type: "promptComplete", response: {} };
        },
        async steer() { return "promptRequired" as const; },
        async cancelCurrentTurn() {},
        drainPendingEvents() { return []; },
        async setConfigOption(_id: string, value: string) {
          configOptions = configOptions.map((option) => (option.type === "select" ? { ...option, currentValue: value } : option));
          return configOptions;
        },
        async authenticate() {},
        async setMode() {},
        async listSessions() { return { sessions: [] }; },
        async deleteSession() {},
        async logout() {},
        async listProviders() { return { providers: [] }; },
        async setProvider() {},
        async disableProvider() {},
        async requestExtension() { return {}; },
        async notifyExtension() {},
        async startNes() { return {}; },
        async suggestNes() { return {}; },
        async closeNes() {},
        async close() {},
        async dispose() {},
        isAlive() { return true; },
      } as unknown as AcpSession;
    },
  };
}

function stateIoFixture(mode: "missing-checkpoint" | "valid-checkpoint", lastCompletedTurnId?: string): NodeAcpHarnessStateIo {
  const files = new Map<string, string>();
  if (mode === "valid-checkpoint") {
    files.set(
      "checkpoint",
      JSON.stringify({
        version: 1,
        adapter_id: "codex",
        acp_session_id: "native_existing",
        ...(lastCompletedTurnId ? { last_completed_turn_id: lastCompletedTurnId } : {}),
      }),
    );
  }
  return {
    async readFile(path) {
      if (path.endsWith("acp-session.json") && files.has("checkpoint")) return files.get("checkpoint")!;
      throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    },
    async writeFile(path, content) {
      if (path.endsWith("acp-session.json")) files.set("checkpoint", content);
    },
    async writeFileBytes() {},
    async exec(command) {
      if (mode === "valid-checkpoint") return command.startsWith("if [ -d ") ? "present" : "";
      return command.startsWith("if [ -d ") ? "missing" : "";
    },
  };
}

async function runSingleTurn(app: ReturnType<typeof createNodeManagedAcpSupervisorApp>, scope: { workspaceId: string; environmentId: string; sessionId: string; workId: string }) {
  const controller = new AbortController();
  let publishedResolve!: () => void;
  const published = new Promise<void>((resolve) => { publishedResolve = resolve; });
  return { controller, published, markPublished: () => publishedResolve(), start: async () => {
    const harness = await app.resolveHarness({ id: "acp", version: "1" });
    const run = await harness!.start({
      scope,
      harness: { id: "acp", version: "1" },
      workspacePath: "/workspace",
      outputPath: null,
      checkpoint: async () => {},
      signal: controller.signal,
    });
    return run;
  } };
}

describe("Work canonical compaction recovery integration (real Node HTTP + SQLite)", () => {
  it("skips rebuild completely when a valid native checkpoint matches the latest completed turn", async () => {
    const f = await realControlPlane();
    await f.seedEvent({
      id: "turn_1",
      type: "user.message",
      content: [{ type: "text", text: "first turn" }],
      source_position: { consumed_by_execution_id: "turn_1" },
    });
    await f.seedEvent({
      id: "turn_1_reply",
      type: "agent.message",
      content: [{ type: "text", text: "first reply" }],
      source_position: { execution_id: "turn_1" },
    });
    await f.seedEvent({
      id: "turn_1_idle",
      type: "session.status_idle",
      stopReason: { type: "end_turn" },
      source_position: { execution_id: "turn_1" },
    });
    await f.sendUser("second turn");

    const prompts: string[] = [];
    const seen: SessionOptions[] = [];
    let summarizeCalls = 0;
    const controller = new AbortController();
    const app = createNodeManagedAcpSupervisorApp({
      environment: f.environment,
      workspacePath: f.root,
      stateIo: stateIoFixture("valid-checkpoint", "turn_1"),
      acpRuntime: fakeAcpRuntime(prompts, seen),
      workClaim: { generation: 2, holder: "compaction-holder" },
      finalization: { async drainTurn() {} },
      onTurnPublished: () => { setTimeout(() => controller.abort(new Error("turn done")), 5); },
      control: { runtime: f.runtime, pollIntervalMs: 5 },
      recovery: {
        maxTokens: 10,
        summarize: async () => { summarizeCalls += 1; return null; },
      },
      resolveAgent: async () => ({ id: "codex-acp", command: "codex-acp" }),
    });

    const harness = await app.resolveHarness({ id: "acp", version: "1" });
    const run = await harness!.start({
      scope: f.scope,
      harness: { id: "acp", version: "1" },
      workspacePath: "/workspace",
      outputPath: null,
      checkpoint: async () => {},
      signal: controller.signal,
    });
    await run.completed.catch(() => undefined);
    await run.drain().catch(() => undefined);

    expect(seen[0]?.resumeAcpSessionId).toBe("native_existing");
    expect(summarizeCalls).toBe(0);
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).not.toContain("<openma-recovery");
    expect(prompts[0]).toContain("second turn");
  }, 30_000);

  it("compacts oversized canonical history, persists exact fenced coverage, and reuses the persisted compaction window on the next crash recovery", async () => {
    const f = await realControlPlane({ system: "Pinned platform rules." });
    const r1 = await f.seedEvent({
      id: "u_old",
      type: "user.message",
      content: [{ type: "text", text: "repeat-me" }],
      source_position: { consumed_by_execution_id: "u_old" },
    });
    const r2 = await f.seedEvent({
      id: "a_old",
      type: "agent.message",
      content: [{ type: "text", text: "old-work-dropped-by-compaction" }],
      source_position: { execution_id: "u_old" },
    });
    // Seed a valid earlier compaction covering u_old..a_old, plus an empty and a wrong-thread compaction that must be ignored
    await f.seedEvent({
      id: "comp_seed",
      type: "agent.thread_context_compacted",
      sessionThreadId: "sthr_primary",
      summary: [{ type: "text", text: "Seed summary of turn 1." }],
      coverage: {
        sessionThreadId: "sthr_primary",
        fromRevision: r1,
        fromIndex: 0,
        throughRevision: r2,
        throughIndex: 0,
        throughEventId: "a_old",
        snapshotRevision: r2,
        snapshotIndex: 0,
      },
    });
    await f.seedEvent({
      id: "comp_empty",
      type: "agent.thread_context_compacted",
      sessionThreadId: "sthr_primary",
      summary: [],
    });
    await f.seedEvent({
      id: "comp_wrong_thread",
      type: "agent.thread_context_compacted",
      sessionThreadId: "sthr_child",
      summary: [{ type: "text", text: "Wrong thread summary must be ignored" }],
    });
    // Subsequent large incremental turn + duplicate text + tool outcome + attachment
    await f.seedEvent({
      id: "u_inc",
      type: "user.message",
      content: [
        { type: "text", text: "repeat-me" },
        { type: "document", title: "design", source: { type: "file", file_id: "file_design" } },
      ],
      source_position: { consumed_by_execution_id: "u_inc" },
    });
    await f.seedEvent({
      id: "tool_use_1",
      type: "agent.tool_use",
      name: "write",
      input: { secret: "never-replay-tool-input" },
      source_position: { execution_id: "u_inc" },
    });
    await f.seedEvent({
      id: "tool_res_1",
      type: "agent.tool_result",
      toolUseId: "tool_use_1",
      content: [{ type: "text", text: "wrote-schema-" + "x".repeat(1_200) }],
      isError: false,
      source_position: { execution_id: "u_inc" },
    });
    await f.seedEvent({
      id: "turn_inc_idle",
      type: "session.status_idle",
      stopReason: { type: "end_turn" },
      source_position: { execution_id: "u_inc" },
    });
    // Current request has identical text to historical u_inc ("repeat-me")
    await f.sendUser("repeat-me");

    const prompts1: string[] = [];
    const seen1: SessionOptions[] = [];
    const summarizedInputs: string[] = [];
    const controller1 = new AbortController();
    const app1 = createNodeManagedAcpSupervisorApp({
      environment: f.environment,
      workspacePath: f.root,
      stateIo: stateIoFixture("missing-checkpoint"),
      acpRuntime: fakeAcpRuntime(prompts1, seen1, "turn-2-answer"),
      workClaim: { generation: 2, holder: "compaction-holder" },
      finalization: { async drainTurn() {} },
      onTurnPublished: () => { setTimeout(() => controller1.abort(new Error("turn 1 done")), 5); },
      control: { runtime: f.runtime, pollIntervalMs: 5 },
      recovery: {
        maxTokens: 120,
        summarize: async ({ messages }) => {
          summarizedInputs.push(messages.map((m) => String(m.content)).join("\n"));
          return {
            summary: [{ type: "text", text: "Fresh compacted summary including Seed summary + file_design + wrote-schema." }],
            original_message_count: messages.length,
            compacted_message_count: 1,
            pre_tokens: 500,
          };
        },
      },
      resolveAgent: async () => ({ id: "codex-acp", command: "codex-acp" }),
    });
    const run1 = await (await app1.resolveHarness({ id: "acp", version: "1" }))!.start({
      scope: f.scope,
      harness: { id: "acp", version: "1" },
      workspacePath: "/workspace",
      outputPath: null,
      checkpoint: async () => {},
      signal: controller1.signal,
    });
    await run1.completed.catch(() => undefined);
    await run1.drain().catch(() => undefined);

    expect(summarizedInputs).toHaveLength(1);
    expect(summarizedInputs[0]).toContain("Seed summary of turn 1.");
    expect(summarizedInputs[0]).toContain("[document design: file_design]");
    expect(summarizedInputs[0]).toContain("Completed tool write: wrote-schema-");
    expect(summarizedInputs[0]).not.toContain("old-work-dropped-by-compaction");
    expect(summarizedInputs[0]).not.toContain("Wrong thread summary");
    expect(summarizedInputs[0]).not.toContain("never-replay-tool-input");

    expect(prompts1[0]).toContain("<openma-platform>\nPinned platform rules.");
    expect(prompts1[0]).toContain("Fresh compacted summary including Seed summary + file_design + wrote-schema.");
    expect(prompts1[0]).toContain("Current request:\nrepeat-me\n</openma-recovery>");

    const eventsAfter1 = await f.allEvents();
    const persistedCompaction = eventsAfter1.find(
      (e) => e.type === "agent.thread_context_compacted" && !["comp_seed", "comp_empty", "comp_wrong_thread"].includes(String(e.id)),
    );
    expect(persistedCompaction).toBeDefined();
    expect(persistedCompaction?.coverage).toMatchObject({
      sessionThreadId: "sthr_primary",
      fromRevision: r1,
      fromIndex: 0,
      throughEventId: "tool_res_1",
    });
    const warning = eventsAfter1.find((e) => e.type === "session.warning");
    expect(warning).toMatchObject({
      source: "acp_semantic_recovery",
      details: expect.objectContaining({ compacted: true, persisted: true }),
    });

    // Crash again and send turn 3: recovery must load the newly persisted compaction
    // AND preserve turn 2 ("repeat-me" + "turn-2-answer") whose source_position > through_position!
    await f.sendUser("turn-3-request");
    const prompts2: string[] = [];
    const seen2: SessionOptions[] = [];
    const controller2 = new AbortController();
    const app2 = createNodeManagedAcpSupervisorApp({
      environment: f.environment,
      workspacePath: f.root,
      stateIo: stateIoFixture("missing-checkpoint"),
      acpRuntime: fakeAcpRuntime(prompts2, seen2, "turn-3-answer"),
      workClaim: { generation: 2, holder: "compaction-holder" },
      finalization: { async drainTurn() {} },
      onTurnPublished: () => { setTimeout(() => controller2.abort(new Error("turn 2 done")), 5); },
      control: { runtime: f.runtime, pollIntervalMs: 5 },
      recovery: { maxTokens: 50_000 },
      resolveAgent: async () => ({ id: "codex-acp", command: "codex-acp" }),
    });
    const run2 = await (await app2.resolveHarness({ id: "acp", version: "1" }))!.start({
      scope: f.scope,
      harness: { id: "acp", version: "1" },
      workspacePath: "/workspace",
      outputPath: null,
      checkpoint: async () => {},
      signal: controller2.signal,
    });
    await run2.completed.catch(() => undefined);
    await run2.drain().catch(() => undefined);

    expect(prompts2[0]).toContain("Fresh compacted summary including Seed summary + file_design + wrote-schema.");
    expect(prompts2[0]).toContain("User: repeat-me");
    expect(prompts2[0]).toContain("Assistant: turn-2-answer");
    expect(prompts2[0]).toContain("Current request:\nturn-3-request\n</openma-recovery>");
  }, 30_000);

  it("blocks stale compaction publication when concurrent user input arrives during summarization and retains full usable context with explicit failure warning", async () => {
    const f = await realControlPlane({ system: "Pinned rules." });
    await f.seedEvent({
      id: "u1",
      type: "user.message",
      content: [{ type: "text", text: "huge-history-" + "h".repeat(1_200) }],
      source_position: { consumed_by_execution_id: "u1" },
    });
    await f.seedEvent({
      id: "u1_idle",
      type: "session.status_idle",
      stopReason: { type: "end_turn" },
      source_position: { execution_id: "u1" },
    });
    await f.sendUser("active-request");

    const prompts: string[] = [];
    const seen: SessionOptions[] = [];
    const controller = new AbortController();
    const app = createNodeManagedAcpSupervisorApp({
      environment: f.environment,
      workspacePath: f.root,
      stateIo: stateIoFixture("missing-checkpoint"),
      acpRuntime: fakeAcpRuntime(prompts, seen),
      workClaim: { generation: 2, holder: "compaction-holder" },
      finalization: { async drainTurn() {} },
      onTurnPublished: () => { setTimeout(() => controller.abort(new Error("done")), 5); },
      control: { runtime: f.runtime, pollIntervalMs: 5 },
      recovery: {
        maxTokens: 100,
        summarize: async () => {
          // Concurrent user input arrives AFTER recovery snapshot, BEFORE compaction persists!
          await f.sendUser("concurrent-late-input");
          return {
            summary: [{ type: "text", text: "Stale summary that must NOT persist" }],
            original_message_count: 1,
            compacted_message_count: 1,
            pre_tokens: 400,
          };
        },
      },
      resolveAgent: async () => ({ id: "codex-acp", command: "codex-acp" }),
    });
    const run = await (await app.resolveHarness({ id: "acp", version: "1" }))!.start({
      scope: f.scope,
      harness: { id: "acp", version: "1" },
      workspacePath: "/workspace",
      outputPath: null,
      checkpoint: async () => {},
      signal: controller.signal,
    });
    await run.completed.catch(() => undefined);
    await run.drain().catch(() => undefined);

    const events = await f.allEvents();
    expect(events.filter((e) => e.type === "agent.thread_context_compacted")).toHaveLength(0);
    expect(prompts[0]).toContain("huge-history-" + "h".repeat(1_200));
    expect(prompts[0]).toContain("Current request:\nactive-request");
    expect(prompts[0]).toContain("compaction_fenced: concurrent_input");
    const warning = events.find((e) => e.type === "session.warning");
    expect(warning).toMatchObject({
      source: "acp_semantic_recovery",
      details: expect.objectContaining({
        compacted: false,
        persisted: false,
        stillExceedsLimit: true,
        compactionError: "compaction_fenced: concurrent_input",
      }),
    });
  }, 30_000);

  it("retains full usable context verbatim and surfaces explicit failure when compaction returns an empty summary", async () => {
    const f = await realControlPlane({ system: "Keep platform instructions verbatim." });
    await f.seedEvent({
      id: "u1",
      type: "user.message",
      content: [{ type: "text", text: "important-history-" + "k".repeat(1_200) }],
      source_position: { consumed_by_execution_id: "u1" },
    });
    await f.seedEvent({
      id: "u1_idle",
      type: "session.status_idle",
      stopReason: { type: "end_turn" },
      source_position: { execution_id: "u1" },
    });
    await f.sendUser("preserve-this-request-completely");

    const prompts: string[] = [];
    const seen: SessionOptions[] = [];
    const controller = new AbortController();
    const app = createNodeManagedAcpSupervisorApp({
      environment: f.environment,
      workspacePath: f.root,
      stateIo: stateIoFixture("missing-checkpoint"),
      acpRuntime: fakeAcpRuntime(prompts, seen),
      workClaim: { generation: 2, holder: "compaction-holder" },
      finalization: { async drainTurn() {} },
      onTurnPublished: () => { setTimeout(() => controller.abort(new Error("done")), 5); },
      control: { runtime: f.runtime, pollIntervalMs: 5 },
      recovery: {
        maxTokens: 100,
        summarize: async () => ({
          summary: [{ type: "text", text: "   " }],
          original_message_count: 1,
          compacted_message_count: 0,
          pre_tokens: 400,
        }),
      },
      resolveAgent: async () => ({ id: "codex-acp", command: "codex-acp" }),
    });
    const run = await (await app.resolveHarness({ id: "acp", version: "1" }))!.start({
      scope: f.scope,
      harness: { id: "acp", version: "1" },
      workspacePath: "/workspace",
      outputPath: null,
      checkpoint: async () => {},
      signal: controller.signal,
    });
    await run.completed.catch(() => undefined);
    await run.drain().catch(() => undefined);

    expect(prompts[0]).toContain("<openma-platform>\nKeep platform instructions verbatim.");
    expect(prompts[0]).toContain("important-history-" + "k".repeat(1_200));
    expect(prompts[0]).toContain("Current request:\npreserve-this-request-completely");
    expect(prompts[0]).toContain("empty_summary");
    const events = await f.allEvents();
    expect(events.filter((e) => e.type === "agent.thread_context_compacted")).toHaveLength(0);
    expect(events.find((e) => e.type === "session.warning")).toMatchObject({
      source: "acp_semantic_recovery",
      details: expect.objectContaining({
        compacted: false,
        stillExceedsLimit: true,
        compactionError: "empty_summary",
      }),
    });
  }, 30_000);

  it("aborts compaction persistence cleanly when concurrent user.interrupt or claim loss invalidates the Work fence", async () => {
    for (const race of ["interrupt_event", "interrupt_api", "claim_lost"] as const) {
      const f = await realControlPlane({ system: "Pinned rules." });
      await f.seedEvent({
        id: "u1",
        type: "user.message",
        content: [{ type: "text", text: "huge-history-" + "r".repeat(1_200) }],
        source_position: { consumed_by_execution_id: "u1" },
      });
      await f.seedEvent({
        id: "u1_idle",
        type: "session.status_idle",
        stopReason: { type: "end_turn" },
        source_position: { execution_id: "u1" },
      });
      await f.sendUser("active-request");

      const prompts: string[] = [];
      const seen: SessionOptions[] = [];
      const controller = new AbortController();
      let fenceTriggered = false;
      const app = createNodeManagedAcpSupervisorApp({
        environment: f.environment,
        workspacePath: f.root,
        stateIo: stateIoFixture("missing-checkpoint"),
        acpRuntime: fakeAcpRuntime(prompts, seen),
        workClaim: { generation: 2, holder: "compaction-holder" },
        finalization: { async drainTurn() {} },
        control: { runtime: f.runtime, pollIntervalMs: 500 },
        recovery: {
          maxTokens: 100,
          summarize: async () => {
            if (race === "interrupt_event") {
              await f.seedEvent({ id: "concurrent_interrupt", type: "user.interrupt" });
            } else if (race === "interrupt_api") {
              await f.sendInterrupt();
            } else {
              await f.sql
                .prepare("UPDATE managed_environment_work SET claim_generation = 3 WHERE id = ?")
                .bind(f.scope.workId)
                .run();
            }
            fenceTriggered = true;
            return {
              summary: [{ type: "text", text: "Must never persist after fence loss" }],
              original_message_count: 1,
              compacted_message_count: 1,
              pre_tokens: 400,
            };
          },
        },
        resolveAgent: async () => ({ id: "codex-acp", command: "codex-acp" }),
      });

      const run = await (await app.resolveHarness({ id: "acp", version: "1" }))!.start({
        scope: f.scope,
        harness: { id: "acp", version: "1" },
        workspacePath: "/workspace",
        outputPath: null,
        checkpoint: async () => {},
        signal: controller.signal,
      });
      // Give the fenced recovery turn time to fail/abort cleanly
      const timer = setTimeout(() => controller.abort(new Error("fence-timeout")), 1_500);
      const completedError = await run.completed.then(() => null, (error: unknown) => error);
      clearTimeout(timer);
      const drainError = await run.drain().then(() => null, (error: unknown) => error);

      expect(fenceTriggered).toBe(true);
      expect(prompts).toHaveLength(0);
      const failure = completedError ?? drainError;
      expect(failure).not.toBeNull();
      const cause = (failure as { cause?: { name?: string; reason?: string } } | null)?.cause;
      expect(cause?.name).toBe("AcpRecoveryFenceError");
      expect(cause?.reason).toBe(race === "interrupt_event" ? "interrupted" : "claim_lost");
      const events = await f.allEvents();
      expect(events.filter((e) => e.type === "agent.thread_context_compacted")).toHaveLength(0);
    }
  }, 30_000);
});
