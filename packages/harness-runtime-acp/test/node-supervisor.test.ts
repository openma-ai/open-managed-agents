import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, mkdir, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { zipSync } from "fflate";
import { generateSandboxToken } from "@open-managed-agents/sandbox-gateway";
const executionToken = generateSandboxToken();

import type { BetaManagedAgentsSession } from "@anthropic-ai/sdk/resources/beta/sessions/sessions";
import { answerAcpPermission } from "@open-managed-agents/agent-harness";
import type { AcpRuntime, SessionOptions } from "@open-managed-agents/acp-runtime";
import {
  createNodeManagedAcpSupervisorApp as createProductionApp,
  decodeManagedAcpSessionSnapshot,
  type ManagedAcpSessionSnapshot,
} from "../src/node-supervisor";
import type { NodeManagedAcpSupervisorAppOptions } from "../src/node-supervisor";
import { configurationWorkHttp } from "./helpers/configuration-work-http.js";
import { workRuntimeModules } from "./helpers/work-runtime-modules.js";
const configurationModules = await workRuntimeModules();
// Launch/native IO tests use real installed control/supervisor factories with
// explicit private protocol fixtures; SQL integration lives in sibling suites.
function createNodeManagedAcpSupervisorApp(options: NodeManagedAcpSupervisorAppOptions = {}) {
  return createProductionApp({ ...options, fetch: configurationWorkHttp(options.fetch ?? globalThis.fetch),
    workClaim: {generation:1,holder:"fixture"},
    control: {...options.control,runtime:{
      createSupervisor:configurationModules.common.createManagedAcpSupervisorHarness,
      createControlChannel:configurationModules.common.createManagedHarnessHttpControlChannel,
      // These tests inject AcpSession doubles for configuration, not SDK mode
      // negotiation (the protocol peer suite tests the real permission mapper).
      async applyPermissionMode(session) {
        const configOptions=await session.setConfigOption("mode","agent-full-access");
        if(!configOptions.some((option:any)=>option.id==="mode"&&option.currentValue==="agent-full-access"))throw Error("Fixture native mode was not applied");
        return {status:"applied",nativeModeId:"agent-full-access",verification:"session/set_config_option"};
      },
    }},
    finalization:{async drainTurn(context){await context.flush();}},
  });
}
import { createNodeAcpHarnessStateIo, type NodeAcpHarnessStateIo } from "../src/node";

const scope = {
  workspaceId: "workspace_1",
  environmentId: "environment_1",
  sessionId: "session_1",
  workId: "work_1",
};

function workSecret(value: object): string {
  return Buffer.from(JSON.stringify(value)).toString("base64url");
}

function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function fakeAcpRuntime(seen: SessionOptions[], prompts: string[] = []): AcpRuntime {
  return {
    async start(options) {
      seen.push(options);
      const configOptions=[{id:"mode",name:"Mode",type:"select" as const,currentValue:"agent-full-access",options:[{value:"agent-full-access",name:"Full"}]}];
      return {
        id: "internal_1",
        acpSessionId: "native_1",
        options,
        authMethods: [],
        protocolVersion: null,
        agentInfo: null,
        agentCapabilities: {},
        initializeMeta: null,
        sessionSetupMeta: null,
        configOptions,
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
        async *prompt(text: string | readonly unknown[], dispatch?: {onDispatched?():Promise<void>}) {
          await dispatch?.onDispatched?.();
          prompts.push(String(text));
          yield { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } };
          yield { type: "promptComplete", response: {} };
        },
        async steer() { return "promptRequired" as const; },
        async cancelCurrentTurn() {},
        drainPendingEvents() { return []; },
        async setConfigOption() { return configOptions; },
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
        async didOpenDocument() {},
        async didChangeDocument() {},
        async didCloseDocument() {},
        async didSaveDocument() {},
        async didFocusDocument() {},
        async acceptNes() {},
        async rejectNes() {},
        isAlive() { return true; },
        async dispose() {},
      } as never;
    },
  };
}

function agentSnapshot(overrides: Record<string, unknown> = {}) {
  return {
    id: "agent_1",
    version: 1,
    model: { id: "deepseek-chat" },
    mcp_servers: [],
    skills: [],
    system: null,
    tools: [],
    ...overrides,
  };
}

function sessionSnapshot(agent: Record<string, unknown> = agentSnapshot()) {
  return {
    id: scope.sessionId,
    environment_id: scope.environmentId,
    archived_at: null,
    status: "running",
    agent,
  };
}

function productionFetch(input: {
  agent?: Record<string, unknown>;
  archive?: Uint8Array;
}) {
  return vi.fn(async (raw: Parameters<typeof globalThis.fetch>[0], init?: RequestInit) => {
    const request = new Request(raw, init);
    if (request.url.endsWith(`/v1/sessions/${scope.sessionId}`)) {
      return json(sessionSnapshot(input.agent));
    }
    if (request.url.includes("/v1/skills/")) {
      return new Response(input.archive ?? new Uint8Array());
    }
    if (request.url.includes(`/v1/sessions/${scope.sessionId}/events`)) {
      return json({
        data: [{
          id: "terminated",
          type: "session.status_terminated",
          processed_at: "2026-09-08T01:00:00.000Z",
        }],
        next_page: null,
      });
    }
    if (request.url.endsWith(`/v1/oma/sessions/${scope.sessionId}/runtime-events`)) {
      return json({ data: (await request.json() as {events: {id:string}[]}).events.map(event => ({id:event.id})) });
    }
    throw new Error(`unexpected request ${request.url}`);
  });
}

const claimedEnvironment = {
  ANTHROPIC_BASE_URL: "https://api.openma.test",
  ANTHROPIC_ENVIRONMENT_ID: scope.environmentId,
  ANTHROPIC_SESSION_ID: scope.sessionId,
  ANTHROPIC_WORK_ID: scope.workId,
  ANTHROPIC_WORK_SECRET: workSecret({
    sessions_token: "scoped-session-token",
    api_base_url: "https://gateway.openma.test",
  }),
};

describe("preinstalled Node managed ACP supervisor", () => {
  const roots: string[] = [];

  afterEach(async () => {
    await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
  });


  it.each(["codex-acp", "opencode", "kimi-code"])("refuses unimplemented Core custom lifecycle before native launch: %s", async (id) => {
    const workspace=await mkdtemp(join(tmpdir(),"oma-unsupported-custom-"));roots.push(workspace);
    const seen:SessionOptions[]=[];
    const app=createNodeManagedAcpSupervisorApp({environment:claimedEnvironment,workspacePath:workspace,
      agentId:id,resolveAgent:async()=>({id,command:id}),acpRuntime:fakeAcpRuntime(seen),
      fetch:productionFetch({agent:agentSnapshot({tools:[{type:"custom",name:"approve",description:"Approve",input_schema:{type:"object"}}]})}),
      lifecycle:{startupRetry:{attempts:1,delayMs:()=>0},drainDeadlineMs:0,abortGraceMs:0}});
    const harness=(await app.resolveHarness({id:"acp",version:"1"}))!;
    const run=await harness.start({scope,harness:{id:"acp",version:"1"},workspacePath:"/workspace",outputPath:null,checkpoint:async()=>{},signal:new AbortController().signal});
    try { await expect(run.completed).rejects.toThrow("Core custom tool lifecycle is not implemented for native harness");expect(seen).toHaveLength(0); }
    finally { await run.stop("aborted"); }
  });

  it("stopping during startup backoff cannot spawn another ACP process", async () => {
    let release!: () => void;
    let entered!: () => void;
    const inBackoff = new Promise<void>(resolve => { entered = resolve; });
    const backoff = new Promise<void>(resolve => { release = resolve; });
    let starts = 0;
    const fallback = productionFetch({});
    const fetch: typeof globalThis.fetch = async (raw, init) => {
      if (String(raw).includes(`/v1/sessions/${scope.sessionId}/events`)) return json({
        data: [{ id: "input", type: "user.message", processed_at: "2026-09-08T01:00:00.000Z", content: [{ type: "text", text: "start" }] }], next_page: null,
      });
      return fallback(raw, init);
    };
    const app = createNodeManagedAcpSupervisorApp({
      environment: claimedEnvironment, agentId: "codex-acp", fetch,
      stateIo: { async readFile() { throw Object.assign(new Error("missing"), { code: "ENOENT" }); },
        async writeFile() {}, async writeFileBytes() {}, async exec() { return ""; } },
      acpRuntime: { async start() { starts++; throw new Error("spawn failed"); } },
      supervisorScheduler: { sleep: async () => { entered(); await backoff; } },
      lifecycle: { drainDeadlineMs: 0, abortGraceMs: 0, startupRetry: { attempts: 3, delayMs: () => 1 } },
    });
    const harness = (await app.resolveHarness({ id: "acp", version: "1" }))!;
    const run = await harness.start({ scope, harness: { id: "acp", version: "1" },
      workspacePath: "/workspace", outputPath: null, checkpoint: async () => {}, signal: new AbortController().signal });
    const completion = run.completed.catch(() => undefined);
    await inBackoff;
    try {
      await run.stop("aborted");
      release();
      await completion;
      expect(starts).toBe(1);
    } finally { release(); await run.stop("aborted"); }
  });

  it.each(["always_allow", "always_ask"] as const)("keeps legacy permission policy characterization but fences production callbacks without an admitted Work root: %s", async (defaultPolicy) => {
    const workspace = await mkdtemp(join(tmpdir(), "oma-permission-policy-"));
    roots.push(workspace);
    const seen: SessionOptions[] = [];
    const session: BetaManagedAgentsSession = {
      id: scope.sessionId, environment_id: scope.environmentId, type: "session",
      created_at: "2026-11-10T00:00:00Z", updated_at: "2026-11-10T00:00:00Z",
      status: "running", archived_at: null, budget: null, title: null, metadata: {},
      outcome_evaluations: [], resources: [], stats: {}, usage: {}, vault_ids: [],
      agent: {
        id: "agent_1", version: 1, model: { id: "deepseek-chat" },
        name: "Permission agent", type: "agent", description: null,
        execution_identity: { type: "service_account" }, multiagent: null,
        mcp_servers: [{ type: "url", name: "docs", url: "https://docs.test" }],
        skills: [], system: null,
        tools: [{
          type: "agent_toolset_20260401",
          default_config: { enabled: true, permission_policy: { type: defaultPolicy } },
          configs: [
            { type: "bash", name: "bash", enabled: true, permission_policy: { type: "always_allow" } },
            { type: "read", name: "read", enabled: true, permission_policy: { type: "always_ask" } },
            { type: "edit", name: "edit", enabled: true, permission_policy: { type: "auto" } },
          ],
        }, {
          type: "mcp_toolset", mcp_server_name: "docs",
          default_config: { enabled: true, permission_policy: { type: "always_ask" } },
          configs: [{ name: "query", enabled: true, permission_policy: { type: "always_allow" } }],
        }],
      },
    };
    const control = productionFetch({});
    const app = createNodeManagedAcpSupervisorApp({
      environment: claimedEnvironment,
      workspacePath: workspace,
      agentId: "codex-acp",
      acpRuntime: fakeAcpRuntime(seen),
      stateIo: {
        async readFile() { throw Object.assign(new Error("missing"), { code: "ENOENT" }); },
        async writeFile() {}, async writeFileBytes() {}, async exec() { return ""; },
      },
      fetch: async (input, init) => new Request(input, init).url.endsWith(`/v1/sessions/${scope.sessionId}`)
        ? json(session) : control(input, init),
      resolveExecutionChannels: async () => ({ type: "ready", channels: {
        mcpProxy: { gatewayBaseUrl: "https://gateway.openma.test", sessionsToken: executionToken },
        hostedInference: { gatewayBaseUrl: "https://gateway.openma.test", sessionsToken: executionToken,
          model: { providerId: "openai", baseUrl: null } },
      } }),
      control: { pollIntervalMs: 1, scheduler: { sleep: async () => {} } },
    });
    const harness = await app.resolveHarness({ id: "acp", version: "1" });
    const run = await harness!.start({
      scope, harness: { id: "acp", version: "1" }, workspacePath: "/workspace",
      outputPath: null, checkpoint: async () => {}, signal: new AbortController().signal,
    });
    await run.completed;
    await run.drain();
    const permission = seen[0]?.clientCallbacks?.requestPermission;
    expect(permission).toBeTypeOf("function");
    type Request = Parameters<NonNullable<NonNullable<SessionOptions["clientCallbacks"]>["requestPermission"]>>[0];
    const options: Request["options"] = [
      { optionId: "allow", kind: "allow_once", name: "Allow" },
      { optionId: "always", kind: "allow_always", name: "Always allow" },
      { optionId: "reject", kind: "reject_once", name: "Reject" },
      { optionId: "never", kind: "reject_always", name: "Always reject" },
    ];
    const request = (toolName?: string, choices = options): Request => ({
      sessionId: "native_1",
      // Deliberately misleading presentation fields must not determine identity.
      toolCall: { toolCallId: "tool_1", title: "Bash", kind: "execute",
        ...(toolName === undefined ? {} : { _meta: { claudeCode: { toolName } } }) },
      options: choices,
    });
    const legacyAgent = { id: session.agent.id, name: session.agent.name,
      version: session.agent.version, model: session.agent.model.id,
      system: session.agent.system ?? "", created_at: session.created_at, tools: session.agent.tools };
    const inherited = defaultPolicy === "always_allow" ? "allow" : "reject";
    const cases = [
      ["Bash", "allow"], ["BashOutput", "allow"], ["KillShell", "allow"], ["bash", "allow"],
      ["Read", "reject"], ["Edit", "reject"], ["MultiEdit", "reject"], ["NotebookEdit", "reject"],
      ["mcp__docs__query", "allow"], ["mcp__docs__drop", "reject"],
      // Characterization, NOT a claim that these are safely identified.
      [undefined, inherited], ["UnknownTool", inherited], ["mcp__unconfigured__delete", "allow"],
    ] as const;
    for (const [toolName, optionId] of cases) {
      const want = { outcome: { outcome: "selected", optionId } };
      expect(answerAcpPermission(legacyAgent, request(toolName))).toEqual(want);
      await expect(permission!(request(toolName))).resolves.toEqual({ outcome: { outcome: "cancelled" } });
    }
    for (const [toolName, choices, want] of [
      ["Bash", [options[1]!], { outcome: { outcome: "selected", optionId: "always" } }],
      ["Read", [options[3]!], { outcome: { outcome: "selected", optionId: "never" } }],
      ["Bash", [options[2]!], { outcome: { outcome: "cancelled" } }],
      ["Read", [options[0]!], { outcome: { outcome: "cancelled" } }],
      ["Bash", [], { outcome: { outcome: "cancelled" } }],
    ] as const) {
      const input = request(toolName, [...choices]);
      expect(answerAcpPermission(legacyAgent, input)).toEqual(want);
      await expect(permission!(input)).resolves.toEqual({ outcome: { outcome: "cancelled" } });
    }
    // Existing helper throws for this inherited-object key. The production
    // callback must reject, not swallow the exception and return an allow.
    expect(() => answerAcpPermission(legacyAgent, request("constructor"))).toThrow(TypeError);
    await expect(permission!(request("constructor"))).resolves.toEqual({ outcome: { outcome: "cancelled" } });
  });

  it("projects the real Session Agent into ACP without exposing Work credentials", async () => {
    const workspace = await mkdtemp(join(tmpdir(), "openma-node-supervisor-"));
    roots.push(workspace);
    const seenOptions: SessionOptions[] = [];
    let nativeDiscoveredSkill: string | undefined;
    const loaded: ManagedAcpSessionSnapshot[] = [];
    let eventPoll = 0;
    const fetch = vi.fn(async (input: Parameters<typeof globalThis.fetch>[0], init?: RequestInit) => {
      const request = new Request(input, init);
      if (request.url.endsWith(`/v1/sessions/${scope.sessionId}`)) {
        return json({
          id: scope.sessionId,
          environment_id: scope.environmentId,
          archived_at: null,
          status: "running",
          agent: {
            id: "agent_managed_1",
            version: 9,
            model: { id: "deepseek-chat", speed: "fast", effort: "low" },
            mcp_servers: [
              { type: "url", name: "github", url: "https://upstream.invalid" },
              {
                type: "stdio",
                name: "workspace",
                command: "/usr/local/bin/workspace-mcp",
                args: ["--root", "/workspace"],
                env: { MODE: "read-write" },
              },
            ],
            skills: [{ type: "custom", skill_id: "skill_1", version: "4" }],
            system: "Inspect the repository before editing.",
            tools: [{ type: "agent_toolset_20260401", configs: [{ name: "bash", enabled: true }] }],
          },
        });
      }
      if (request.url.endsWith("/v1/skills/skill_1/versions/4/content")) {
        return new Response(zipSync({
          "repository-guide/SKILL.md": new TextEncoder().encode(
            "---\nname: repository-guide\ndescription: Inspect repositories\n---\nUse rg first.\n",
          ),
          "repository-guide/assets/logo.bin": Uint8Array.of(0, 255, 1),
        }), { headers: { "content-type": "application/zip" } });
      }
      if (request.url.includes(`/v1/sessions/${scope.sessionId}/events`)) {
        eventPoll += 1;
        return eventPoll === 1
          ? json({
              data: [
                {
                  id: "turn_1",
                  type: "user.message",
                  processed_at: "2026-09-08T01:00:00.000Z",
                  content: [{ type: "text", text: "continue" }],
                },
                {
                  id: "terminated_1",
                  type: "session.status_terminated",
                  processed_at: "2026-09-08T01:00:01.000Z",
                },
              ],
              next_page: null,
            })
          : json({ data: [], next_page: null });
      }
      if (request.url.endsWith(`/v1/oma/sessions/${scope.sessionId}/runtime-events`)) {
        return json({ data: (await request.json() as {events: {id:string}[]}).events.map(event => ({id:event.id})) });
      }
      throw new Error(`unexpected request ${request.url}`);
    });
    const app = createNodeManagedAcpSupervisorApp({
      resolveExecutionChannels: async request => {
        expect(request).toEqual({tenantId:scope.workspaceId,sessionId:scope.sessionId,sessionsToken:"scoped-session-token"});
        return {type:"ready",channels:{mcpProxy:{gatewayBaseUrl:"https://gateway.openma.test",sessionsToken:executionToken},hostedInference:{gatewayBaseUrl:"https://gateway.openma.test",sessionsToken:executionToken,model:{providerId:"openai",baseUrl:null}}}};
      },
      environment: {
        ANTHROPIC_BASE_URL: "https://api.openma.test",
        ANTHROPIC_ENVIRONMENT_ID: scope.environmentId,
        ANTHROPIC_ENVIRONMENT_KEY: "environment-standing-secret",
        ANTHROPIC_SESSION_ID: scope.sessionId,
        ANTHROPIC_WORK_ID: scope.workId,
        ANTHROPIC_WORK_SECRET: workSecret({
          sessions_token: "scoped-session-token",
          api_base_url: "https://gateway.openma.test/base",
        }),
      },
      workspacePath: workspace,
      acpRuntime: {
        start: async (options) => {
          const home = options.agent.env?.HOME;
          if (home) {
            nativeDiscoveredSkill = await readFile(
              join(home, ".agents/skills/repository-guide/SKILL.md"),
              "utf8",
            );
          }
          return fakeAcpRuntime(seenOptions).start(options);
        },
      },
      fetch,
      control: {
        pollIntervalMs: 1,
        scheduler: { sleep: async () => {} },
      },
      resolveAgent: async ({ session }) => {
        loaded.push(session);
        return {
          id: "codex-acp",
          command: "codex-acp",
          env: {
            KEEP_ME: "yes",
            OPENAI_API_KEY: "must-not-reach-agent",
            ANTHROPIC_API_KEY: "must-not-reach-agent",
            ANTHROPIC_WORK_SECRET: "must-be-removed",
          },
        };
      },
    });
    const harness = await app.resolveHarness({ id: "acp", version: "1" });
    expect(harness).not.toBeNull();
    const run = await harness!.start({
      scope,
      harness: { id: "acp", version: "1" },
      workspacePath: "/workspace",
      outputPath: "/mnt/session/outputs",
      checkpoint: async () => {},
      signal: new AbortController().signal,
    });

    await expect(run.completed).resolves.toEqual({ exitCode: 0 });
    await run.drain();

    expect(loaded).toHaveLength(1);
    expect(loaded[0]?.agent.model).toEqual({
      id: "deepseek-chat",
      speed: "fast",
      effort: "low",
    });
    expect(seenOptions).toHaveLength(1);
    expect(seenOptions[0]?.agent.env?.OPENAI_API_KEY).toBeUndefined();
    expect(seenOptions[0]?.agent.env?.ANTHROPIC_API_KEY).toBeUndefined();
    expect(seenOptions[0]).toMatchObject({
      agent: {
        command: "codex-acp",
        cwd: "/workspace",
        env: {
          KEEP_ME: "yes",
          ANTHROPIC_WORK_SECRET: undefined,
          ANTHROPIC_ENVIRONMENT_KEY: undefined,
          OUTPUT_PATH: "/mnt/session/outputs",
        },
      },
      mcpServers: [{
        type: "http",
        name: "github",
        url: `https://gateway.openma.test/v1/oma/mcp-proxy/${scope.sessionId}/github`,
        headers: [{ name: "Authorization", value: "Bearer " + executionToken }],
      }, {
        name: "workspace",
        command: "/usr/local/bin/workspace-mcp",
        args: ["--root", "/workspace"],
        env: [{ name: "MODE", value: "read-write" }],
      }],
      sessionRequestMeta: {
        openma: {
          session_id: scope.sessionId,
          agent_id: "agent_managed_1",
          agent_version: 9,
          model: { id: "deepseek-chat", speed: "fast", effort: "low" },
          skills: [{ type: "custom", skill_id: "skill_1", version: "4" }],
          tools: [{ type: "agent_toolset_20260401", configs: [{ name: "bash", enabled: true }] }],
        },
      },
    });
    // ADR 0016: platform instructions and skills stay under /oma, never inside the task workspace.
    const { readdir } = await import("node:fs/promises");
    const { resolveHostPlatformPath } = await import("../src/node");
    const platform = resolveHostPlatformPath(workspace);
    roots.push(platform);
    expect(await readdir(workspace)).toEqual([]);
    await expect(readFile(join(workspace, "AGENTS.md"), "utf8")).rejects.toMatchObject({code:"ENOENT"});
    await expect(readFile(
      join(platform, "skills/skill_1/4/repository-guide/SKILL.md"),
      "utf8",
    )).resolves.toContain("Use rg first.");
    await expect(readFile(
      join(platform, "skills/skill_1/4/repository-guide/assets/logo.bin"),
    )).resolves.toEqual(Buffer.from([0, 255, 1]));
    // Native Codex skill registration under $HOME/.agents/skills outside workspace (observed while live).
    const codexHome = seenOptions[0]?.agent.env?.HOME;
    expect(codexHome).toBeDefined();
    expect(codexHome!.startsWith(workspace)).toBe(false);
    expect(nativeDiscoveredSkill).toContain("Use rg first.");
    const runtimePosts = fetch.mock.calls.map(([input, init]) => new Request(input, init))
      .filter((request) => request.url.includes("/runtime-events"));
    expect(runtimePosts.length).toBeGreaterThan(0);
    expect(runtimePosts.every((request) =>
      request.headers.get("authorization") === "Bearer scoped-session-token"
    )).toBe(true);
  });

  it.each(["missing", "failed"])("never reuses Work credentials when execution channels are %s", async mode => {
    const workspace = await mkdtemp(join(tmpdir(), "openma-channel-boundary-")); roots.push(workspace);
    const seen: SessionOptions[] = [];
    const app = createNodeManagedAcpSupervisorApp({environment:claimedEnvironment,workspacePath:workspace,
      acpRuntime:fakeAcpRuntime(seen),agentId:"codex-acp",
      fetch:productionFetch({agent:agentSnapshot({mcp_servers:[{type:"url",name:"docs",url:"https://upstream.test"}]})}),
      ...(mode==="failed"?{resolveExecutionChannels:async()=>({type:"failed" as const,phase:"token_validation" as const,code:"token_rejected" as const,message:"execution channels rejected"})}:{}),
      control:{pollIntervalMs:1,scheduler:{sleep:async()=>{}}},
    });
    const harness=await app.resolveHarness({id:"acp",version:"1"});
    const started = harness!.start({scope,harness:{id:"acp",version:"1"},workspacePath:"/workspace",outputPath:null,checkpoint:async()=>{},signal:new AbortController().signal});
    if (mode === "failed") await expect(started).rejects.toThrow("execution channels rejected");
    else { const run = await started; await expect(run.completed).rejects.toThrow("execution channels authority"); }
    expect(seen).toHaveLength(0);
  });

  it.each(["work", "invalid", "different", "empty-hosted", "no-model", "no-provider", "bad-url"])("rejects malformed ready channels before ACP start: %s", async mode => {
    const workspace=await mkdtemp(join(tmpdir(),"openma-ready-boundary-"));roots.push(workspace);
    const seen:SessionOptions[]=[];
    const channels:any={mcpProxy:{gatewayBaseUrl:"https://gateway.test",sessionsToken:executionToken},hostedInference:{gatewayBaseUrl:"https://gateway.test",sessionsToken:executionToken,model:{providerId:"openai",baseUrl:null}}};
    if(mode==="work") channels.mcpProxy.sessionsToken=channels.hostedInference.sessionsToken="scoped-session-token";
    if(mode==="invalid") channels.mcpProxy.sessionsToken=channels.hostedInference.sessionsToken="oma_sbx_bad";
    if(mode==="different") channels.mcpProxy.sessionsToken=generateSandboxToken();
    if(mode==="empty-hosted") channels.hostedInference.sessionsToken="";
    if(mode==="no-model") delete channels.hostedInference.model;
    if(mode==="no-provider") channels.hostedInference.model.providerId="";
    if(mode==="bad-url") channels.hostedInference.gatewayBaseUrl="file:///private";
    const app=createNodeManagedAcpSupervisorApp({environment:claimedEnvironment,workspacePath:workspace,agentId:"codex-acp",acpRuntime:fakeAcpRuntime(seen),resolveExecutionChannels:async()=>({type:"ready",channels}),fetch:productionFetch({agent:agentSnapshot({inference:{provider_id:"anthropic",base_url:null}})}),control:{pollIntervalMs:1,scheduler:{sleep:async()=>{}}}});
    let failed=false;try {const h=await app.resolveHarness({id:"acp",version:"1"});const run=await h!.start({scope,harness:{id:"acp",version:"1"},workspacePath:"/workspace",outputPath:null,checkpoint:async()=>{},signal:new AbortController().signal});await run.completed;} catch {failed=true;}
    expect(seen).toHaveLength(0);expect(failed).toBe(true);
  });

  it("refuses a nonempty incompatible model protocol before starting an ACP process", async () => {
    const workspace = await mkdtemp(join(tmpdir(), "openma-protocol-start-")); roots.push(workspace);
    const seen: SessionOptions[] = [];
    const app = createNodeManagedAcpSupervisorApp({
      environment: claimedEnvironment, workspacePath: workspace, agentId: "codex-acp",
      acpRuntime: fakeAcpRuntime(seen),
      resolveExecutionChannels: async () => ({type:"ready", channels: {
        mcpProxy:{gatewayBaseUrl:"https://gateway.test",sessionsToken:executionToken},
        hostedInference:{gatewayBaseUrl:"https://gateway.test",sessionsToken:executionToken,
          model:{providerId:"anthropic",baseUrl:null,wireModel:"claude-test"}},
      }}),
      fetch: productionFetch({agent:agentSnapshot({inference:{provider_id:"anthropic",base_url:null}})}),
      control:{pollIntervalMs:1,scheduler:{sleep:async()=>{}}},
    });
    const harness = await app.resolveHarness({id:"acp",version:"1"});
    const run = await harness!.start({scope,harness:{id:"acp",version:"1"},workspacePath:"/workspace",outputPath:null,checkpoint:async()=>{},signal:new AbortController().signal});
    await expect(run.completed).rejects.toThrow('requires [openai-responses] but the model target exposes [anthropic-messages]');
    expect(seen).toHaveLength(0);
  });

  it("uses the default HTTP authority with bootstrap sandbox token, keeping Work HTTP separate", async()=>{
    const workspace=await mkdtemp(join(tmpdir(),"openma-http-authority-"));roots.push(workspace);
    const seen:SessionOptions[]=[];let channelCalls=0;
    const control=productionFetch({agent:agentSnapshot({mcp_servers:[{type:"url",name:"docs",url:"https://upstream.test"}]})});
    const app=createNodeManagedAcpSupervisorApp({environment:{...claimedEnvironment,OPENMA_SANDBOX_TOKEN:executionToken},workspacePath:workspace,agentId:"codex-acp",acpRuntime:fakeAcpRuntime(seen),fetch:async(input,init)=>{
      const request=new Request(input,init);
      if(new URL(request.url).pathname.endsWith("/execution-channels")){channelCalls++;expect(request.headers.get("authorization")).toBe("Bearer "+executionToken);return Response.json({type:"ready",channels:{mcpProxy:{gatewayBaseUrl:"https://gateway.openma.test",sessionsToken:executionToken},hostedInference:{gatewayBaseUrl:"https://gateway.openma.test",sessionsToken:executionToken,model:{providerId:"openai",baseUrl:null}}}});}
      expect(request.headers.get("authorization")).toBe("Bearer scoped-session-token");return control(input,init);
    },control:{pollIntervalMs:1,scheduler:{sleep:async()=>{}}}});
    const h=await app.resolveHarness({id:"acp",version:"1"});const run=await h!.start({scope,harness:{id:"acp",version:"1"},workspacePath:"/workspace",outputPath:null,checkpoint:async()=>{},signal:new AbortController().signal});await run.completed;await run.drain();
    expect(channelCalls).toBe(1);expect(seen).toHaveLength(1);
    expect(seen[0]?.agent.env?.HOSTED_INFERENCE_TOKEN).toBe(executionToken);
    expect(seen[0]?.agent.env?.HOSTED_INFERENCE_URL).toContain("/inference-proxy/");
    expect(seen[0]?.agent.env?.ANTHROPIC_API_KEY).toBeUndefined();
    expect(seen[0]?.agent.env?.OPENAI_API_KEY).toBeUndefined();
  });

  it.each(["http", "transport", "malformed", "failed", "replaced-token"])("default HTTP authority %s failure never starts ACP or falls back to Work", async mode => {
    const workspace = await mkdtemp(join(tmpdir(), "openma-http-failed-")); roots.push(workspace);
    const seen: SessionOptions[] = []; let calls = 0;
    const app = createNodeManagedAcpSupervisorApp({
      environment: { ...claimedEnvironment, OPENMA_SANDBOX_TOKEN: executionToken },
      workspacePath: workspace, agentId: "codex-acp", acpRuntime: fakeAcpRuntime(seen),
      fetch: async (input, init) => {
        const request = new Request(input, init); calls++;
        expect(request.url).toContain("/execution-channels");
        expect(request.headers.get("authorization")).toBe("Bearer " + executionToken);
        if (mode === "replaced-token") { const other=generateSandboxToken(); return Response.json({type:"ready",channels:{mcpProxy:{gatewayBaseUrl:"https://control.test",sessionsToken:other},hostedInference:{gatewayBaseUrl:"https://control.test",sessionsToken:other,model:{providerId:"openai",baseUrl:null}}}}); }
        if (mode === "http") return new Response(null, { status: 503 });
        if (mode === "transport") throw new Error("sensitive-provider-detail");
        return Response.json(mode === "failed"
          ? { type: "failed", phase: "token_validation", code: "token_rejected", message: "sensitive-provider-detail" }
          : { type: "ready", channels: {} });
      },
    });
    const harness = await app.resolveHarness({ id: "acp", version: "1" });
    await expect(harness!.start({ scope, harness: { id: "acp", version: "1" }, workspacePath: "/workspace", outputPath: null, checkpoint: async () => {}, signal: new AbortController().signal }))
      .rejects.toThrow(/Execution channels/);
    expect(calls).toBe(1); expect(seen).toHaveLength(0);
  });

  it("fails closed when the supervisor scope is not the claimed Work scope", async () => {
    const app = createNodeManagedAcpSupervisorApp({
      environment: {
        ANTHROPIC_BASE_URL: "https://api.openma.test",
        ANTHROPIC_ENVIRONMENT_ID: scope.environmentId,
        ANTHROPIC_SESSION_ID: "session_other",
        ANTHROPIC_WORK_ID: scope.workId,
        ANTHROPIC_WORK_SECRET: workSecret({ sessions_token: "token" }),
      },
      fetch: vi.fn(),
    });
    const harness = await app.resolveHarness({ id: "pi-acp", version: "1" });
    await expect(harness!.start({
      scope,
      harness: { id: "pi-acp", version: "1" },
      workspacePath: "/workspace",
      outputPath: null,
      checkpoint: async () => {},
      signal: new AbortController().signal,
    })).rejects.toThrow("does not match the claimed Work scope");
  });

  it("prepares a published release and restores its pinned artifact in a replacement sandbox", async () => {
    const root = await mkdtemp(join(tmpdir(), "openma-published-harness-")); roots.push(root);
    await mkdir(join(root, "package"));
    await writeFile(join(root, "package/package.json"), JSON.stringify({
      name: "@test/harness", version: "1.8.0", bin: { "codex-acp": "cli.cjs" },
    }));
    await writeFile(join(root, "package/cli.cjs"), '#!/usr/bin/env node\nconsole.log("1.8.0")\n', { mode: 0o755 });
    await promisify(execFile)("tar", ["-czf", join(root, "release.tgz"), "-C", root, "package"]);
    const archive = await readFile(join(root, "release.tgz"));
    const integrity = `sha512-${createHash("sha512").update(archive).digest("base64")}`;
    let registryAvailable = true;
    const artifactFetch: typeof fetch = async input => {
      if (String(input) === "https://registry.npmjs.org/harness.tgz") return new Response(archive);
      if (!registryAvailable) throw new Error("registry metadata unavailable");
      return json({ name: "@test/harness", version: "1.8.0", bin: { "codex-acp": "cli.cjs" },
        dist: { tarball: "https://registry.npmjs.org/harness.tgz", integrity } });
    };
    const selection = { id: "codex-acp", version: "1.8.0" };
    const checkpoints: unknown[] = [];
    const io = createNodeAcpHarnessStateIo({ workspacePath: root });
    for (const sandbox of ["first", "replacement"]) {
      const seen: SessionOptions[] = [];
      const app = createNodeManagedAcpSupervisorApp({
        environment: { ...claimedEnvironment, OPENMA_ACP_PACKAGES: '{"codex-acp":"@test/harness"}' },
        workspacePath: root, fetch: productionFetch({}), acpRuntime: fakeAcpRuntime(seen),
        artifacts: { root: join(root, sandbox), fetch: artifactFetch },
        stateIo: { ...io, async writeFile(path, content) {
          await io.writeFile(path, content);
          if (path.endsWith("acp-session.json")) checkpoints.push(JSON.parse(content));
        } },
      });
      const harness = await app.resolveHarness(selection);
      expect(harness).not.toBeNull();
      const run = await harness!.start({ scope, harness: selection, workspacePath: "/workspace", outputPath: null,
        checkpoint: async () => {}, signal: new AbortController().signal });
      await expect(run.completed).resolves.toEqual({ exitCode: 0 }); await run.drain();
      expect((await promisify(execFile)(seen[0].agent.command, [])).stdout.trim()).toBe("1.8.0");
      registryAvailable = false;
    }
    const changed = createNodeManagedAcpSupervisorApp({
      environment: { ...claimedEnvironment, OPENMA_ACP_PACKAGES: '{"codex-acp":"@test/harness"}' },
      workspacePath: root, fetch: productionFetch({}),
      artifacts: { root: join(root, "replacement"), fetch: artifactFetch },
    });
    const changedSelection = { ...selection, version: "1.9.0" };
    const changedHarness = await changed.resolveHarness(changedSelection);
    await expect(changedHarness!.start({ scope, harness: changedSelection, workspacePath: "/workspace", outputPath: null,
      checkpoint: async () => {}, signal: new AbortController().signal })).rejects.toThrow(/create a new Session/);
    expect(checkpoints).toHaveLength(2);
    expect(checkpoints[0]).toMatchObject({ harness: { ...selection, digest: expect.stringMatching(/^[a-f0-9]{64}$/) } });
    expect(checkpoints[1]).toMatchObject({ harness: (checkpoints[0] as { harness: unknown }).harness });
  }, 30_000);

  it("prepares a registry binary with its arguments and restores it without registry access", async () => {
    const root = await mkdtemp(join(tmpdir(), "openma-registry-binary-")); roots.push(root);
    const payload = Buffer.from('#!/bin/sh\nprintf "%s:%s" "$MODE" "$*"\n');
    const platform = `${process.platform}-${process.arch === "arm64" ? "aarch64" : "x86_64"}`;
    const selection = { id: "codex-acp", version: "1.8.0" };
    let resolved = false;
    const fetchArtifact: typeof fetch = async input => {
      if (String(input) === "https://example.test/agent") return new Response(payload);
      if (resolved) throw new Error("Registry is offline during restore");
      resolved = true;
      return json({ ...selection, distribution: { binary: { [platform]: {
        archive: "https://example.test/agent", cmd: "./agent", sha256: createHash("sha256").update(payload).digest("hex"),
        args: ["acp", "--stdio"], env: { MODE: "published", ANTHROPIC_WORK_SECRET: "must-not-reach-agent" },
      } } } });
    };
    for (const machine of ["first", "replacement"]) {
      const seen: SessionOptions[] = [];
      const app = createNodeManagedAcpSupervisorApp({
        environment: { ...claimedEnvironment, OPENMA_ACP_SOURCES: JSON.stringify({
          "codex-acp": { type: "registry", manifestUrl: "https://example.test/{version}/agent.json" },
        }) },
        workspacePath: root, fetch: productionFetch({}), acpRuntime: fakeAcpRuntime(seen),
        artifacts: { root: join(root, machine), fetch: fetchArtifact },
      });
      const harness = await app.resolveHarness(selection);
      const run = await harness!.start({ scope, harness: selection, workspacePath: "/workspace", outputPath: null,
        checkpoint: async () => {}, signal: new AbortController().signal });
      await run.completed; await run.drain();
      const agent = seen[0].agent;
      expect((await promisify(execFile)(agent.command, agent.args, { env: agent.env })).stdout).toBe("published:acp --stdio");
      expect(agent.env?.ANTHROPIC_WORK_SECRET).toBeUndefined();
    }
  });

  it("accepts explicit uvx releases with Python version syntax while keeping empty catalogs disabled", async () => {
    const app = createNodeManagedAcpSupervisorApp({ environment: { OPENMA_ACP_SOURCES: JSON.stringify({
      "python-agent": { type: "uvx", package: "python-agent" },
    }) } });
    await expect(app.resolveHarness({ id: "python-agent", version: "0.1.0rc1" })).resolves.not.toBeNull();
    await expect(app.resolveHarness({ id: "python-agent", version: "latest" })).resolves.toBeNull();
    await expect(app.resolveHarness({ id: "unlisted", version: "1.0.0" })).resolves.toBeNull();
    const disabled = createNodeManagedAcpSupervisorApp({ environment: { OPENMA_ACP_SOURCES: "{}" } });
    await expect(disabled.resolveHarness({ id: "codex-acp", version: "1.8.0" })).resolves.toBeNull();
  });

  it("rejects ambiguous catalogs before starting any harness", () => {
    expect(() => createNodeManagedAcpSupervisorApp({ environment: { OPENMA_ACP_SOURCES: "{}", OPENMA_ACP_PACKAGES: "{}" } })).toThrow(/cannot be combined/);
  });

  it("rejects invalid package catalogs instead of starting legacy agents", () => {
    for (const catalog of ['[]', '{"codex-acp":"https://evil.test/a.tgz"}', '{"../bad":"foo"}']) {
      expect(() => createNodeManagedAcpSupervisorApp({ environment: { OPENMA_ACP_PACKAGES: catalog } })).toThrow(/OPENMA_ACP_PACKAGES/);
    }
  });

  it("rejects undeclared versions in the legacy registry", async () => {
    const app = createNodeManagedAcpSupervisorApp({ environment: {} });
    await expect(app.resolveHarness({ id: "acp", version: "2" })).resolves.toBeNull();
  });

  it.each(["1.8.0", "1.9.0"])("runs the selected installed harness version %s", async (version) => {
    const workspace = await mkdtemp(join(tmpdir(), "openma-versioned-harness-"));
    roots.push(workspace);
    const seen: SessionOptions[] = [];
    const checkpoints: unknown[] = [];
    const io = createNodeAcpHarnessStateIo({ workspacePath: workspace });
    const app = createNodeManagedAcpSupervisorApp({
      stateIo: {
        ...io,
        async writeFile(path, content) {
          await io.writeFile(path, content);
          if (path.endsWith("/acp-session.json")) checkpoints.push(JSON.parse(await io.readFile(path)));
        },
      },
      environment: {
        ...claimedEnvironment,
        OPENMA_ACP_HARNESSES: JSON.stringify([
          { id: "codex-acp", version: "1.8.0", command: "/opt/codex-1.8.0/codex-acp" },
          { id: "codex-acp", version: "1.9.0", command: "/opt/codex-1.9.0/codex-acp", args: ["--verbose"] },
        ]),
      },
      workspacePath: workspace,
      acpRuntime: fakeAcpRuntime(seen),
      fetch: productionFetch({}),
    });
    const selection = { id: "codex-acp", version };
    const harness = await app.resolveHarness(selection);
    expect(harness).not.toBeNull();
    const run = await harness!.start({
      scope, harness: selection, workspacePath: "/workspace", outputPath: null,
      checkpoint: async () => {}, signal: new AbortController().signal,
    });
    await expect(run.completed).resolves.toEqual({ exitCode: 0 });
    await run.drain();
    expect(checkpoints).toContainEqual(expect.objectContaining({ harness: { id: "codex-acp", version } }));
    expect(seen[0].agent.command).toBe(`/opt/codex-${version}/codex-acp`);
    expect(seen[0].agent.args).toEqual(version === "1.9.0" ? ["--verbose"] : undefined);
    for (const missing of [
      { id: "codex-acp", version: "1.7.0" },
      { id: "codex-acp", version: "1" },
      { id: "pi-acp", version },
    ]) await expect(app.resolveHarness(missing)).resolves.toBeNull();
  });

  it.each([
    "not json", "{}", "[null]",
    '[{"id":"","version":"1.8.0","command":"/opt/codex-acp"}]',
    '[{"id":" codex-acp","version":"1.8.0","command":"/opt/codex-acp"}]',
    '[{"id":"codex-acp","version":" 1.8.0","command":"/opt/codex-acp"}]',
    '[{"id":"codex-acp","version":"1.8.0","command":""}]',
    '[{"id":"codex-acp","version":"1.8.0","command":"/opt/codex-acp","args":"bad"}]',
    '[{"id":"codex-acp","version":"","command":"/opt/codex-acp"}]',
    '[{"id":"codex-acp","version":"1.8.0","command":"codex-acp"}]',
    '[{"id":"codex-acp","version":"1.8.0","command":"/opt/codex-acp","args":[1]}]',
    '[{"id":"codex-acp","version":"1.8.0","command":"/opt/a"},{"id":"codex-acp","version":"1.8.0","command":"/opt/b"}]',
  ])("rejects an invalid installed harness catalog: %s", (catalog) => {
    expect(() => createNodeManagedAcpSupervisorApp({
      environment: { OPENMA_ACP_HARNESSES: catalog },
    })).toThrow(/OPENMA_ACP_HARNESSES/);
  });

  it("does not fall back to the legacy registry when the installed catalog is empty", async () => {
    const app = createNodeManagedAcpSupervisorApp({ environment: { OPENMA_ACP_HARNESSES: "[]" } });
    await expect(app.resolveHarness({ id: "codex-acp", version: "1" })).resolves.toBeNull();
  });

  it.each([ { agentId: "pi-acp" }, { resolveAgent: () => null } ])(
    "rejects conflicting installed harness and agent overrides %#", (override) => {
      expect(() => createNodeManagedAcpSupervisorApp({
        ...override,
        environment: { OPENMA_ACP_HARNESSES: "[]" },
      })).toThrow(/cannot be combined/);
    },
  );

  it.each(["latest", "next", "^1.2.3", "1.x", "*"])("rejects floating installed harness %s before resolution", version => {
    expect(() => createNodeManagedAcpSupervisorApp({environment:{OPENMA_ACP_HARNESSES:JSON.stringify([{id:"codex-acp",version,command:"/opt/codex-acp"}])}})).toThrow(/OPENMA_ACP_HARNESSES/);
  });

  it("uses the built-in installed-agent registry with safe defaults", async () => {
    const workspace = await mkdtemp(join(tmpdir(), "openma-node-supervisor-default-"));
    roots.push(workspace);
    const seen: SessionOptions[] = [];
    const app = createNodeManagedAcpSupervisorApp({
      environment: claimedEnvironment,
      workspacePath: workspace,
      acpRuntime: fakeAcpRuntime(seen),
      fetch: productionFetch({}),
    });
    const harness = await app.resolveHarness({ id: "codex-acp", version: "1" });
    const run = await harness!.start({
      scope,
      harness: { id: "codex-acp", version: "1" },
      workspacePath: "/workspace",
      outputPath: null,
      checkpoint: async () => {},
      signal: new AbortController().signal,
    });
    await expect(run.completed).resolves.toEqual({ exitCode: 0 });
    await run.drain();
    expect(seen[0]).toMatchObject({
      agent: {
        command: "codex-acp",
        cwd: "/workspace",
        env: { OUTPUT_PATH: undefined },
      },
      mcpServers: [],
    });
    await expect(readFile(join(workspace, "AGENTS.md"), "utf8"))
      .rejects.toMatchObject({ code: "ENOENT" });
  });

  it.each([
    [{ agentId: "codex-acp" }, "generic-acp", "codex"],
    [{}, "pi-acp", "pi"],
  ] as const)(
    "assigns a stable agent id when a custom resolver omits it %#",
    async (identity, harnessId, expectedAdapter) => {
      const workspace = await mkdtemp(join(tmpdir(), "openma-node-supervisor-identity-"));
      roots.push(workspace);
      const seen: SessionOptions[] = [];
      let binding = "";
      const stateIo: NodeAcpHarnessStateIo = {
        async readFile() { throw new Error("no checkpoint"); },
        async writeFile(path, content) {
          if (path.endsWith("session-binding.json")) binding = content;
        },
        async writeFileBytes() {},
        async exec() { return ""; },
      };
      const app = createNodeManagedAcpSupervisorApp({
        environment: claimedEnvironment,
        workspacePath: workspace,
        stateIo,
        acpRuntime: fakeAcpRuntime(seen),
        fetch: productionFetch({}),
        ...identity,
        resolveAgent: async () => ({ command: "custom-acp" }),
      });
      const harness = await app.resolveHarness({ id: harnessId, version: "1" });
      const run = await harness!.start({
        scope,
        harness: { id: harnessId, version: "1" },
        workspacePath: "/workspace",
        outputPath: null,
        checkpoint: async () => {},
        signal: new AbortController().signal,
      });

      await expect(run.completed).resolves.toEqual({ exitCode: 0 });
      await run.drain();
      expect(JSON.parse(binding)).toMatchObject({ adapter_id: expectedAdapter });
    },
  );

  it("falls back from a missing native checkpoint to canonical compaction-window history via inputs-read", async () => {
    const workspace = await mkdtemp(join(tmpdir(), "oma-node-recovery-"));
    roots.push(workspace);
    const prompts: string[] = [];
    const seen: SessionOptions[] = [];
    const writes: string[] = [];
    const stateIo: NodeAcpHarnessStateIo = {
      async readFile() {
        return JSON.stringify({
          version: 1,
          adapter_id: "codex",
          acp_session_id: "native_missing",
        });
      },
      async writeFile(path) { writes.push(path); },
      async writeFileBytes(path) { writes.push(path); },
      async exec(command) {
        return command.startsWith("if [ -d ") ? "missing" : "";
      },
    };
    let eventRequest = 0;
    const fetch = vi.fn(async (raw: Parameters<typeof globalThis.fetch>[0], init?: RequestInit) => {
      const request = new Request(raw, init);
      if (request.url.endsWith(`/v1/sessions/${scope.sessionId}`)) {
        return json(sessionSnapshot());
      }
      if (request.url.includes(`/v1/sessions/${scope.sessionId}/events`)) {
        eventRequest += 1;
        return json({
          data: [
            {
              id: "history_1",
              type: "agent.message",
              processed_at: "2026-09-07T23:59:59.000Z",
              content: [{ type: "text", text: "The repository was inspected." }],
            },
            {
              id: "turn_recover",
              type: "user.message",
              processed_at: "2026-09-08T01:00:00.000Z",
              content: [{ type: "text", text: "continue after crash" }],
            },
            {
              id: "terminated_recover",
              type: "session.status_terminated",
              processed_at: "2026-09-08T01:00:01.000Z",
            },
          ],
          next_page: null,
        });
      }
      if (request.url.endsWith(`/v1/oma/sessions/${scope.sessionId}/runtime-events`)) {
        return json({ data: (await request.json() as {events: {id:string}[]}).events.map(event => ({id:event.id})) });
      }
      throw new Error(`unexpected request ${request.url}`);
    });
    const app = createNodeManagedAcpSupervisorApp({
      environment: claimedEnvironment,
      workspacePath: workspace,
      stateIo,
      acpRuntime: fakeAcpRuntime(seen, prompts),
      fetch,
      recovery: { maxCharacters: 1_024 },
      lifecycle: {
        drainDeadlineMs: 100,
        drainPollIntervalMs: 1,
        abortGraceMs: 0,
      },
      control: {
        pollIntervalMs: 1,
        retry: { maxAttempts: 1 },
        scheduler: { sleep: async () => {} },
      },
      resolveAgent: async () => ({ id: "codex-acp", command: "codex-acp" }),
    });
    const harness = await app.resolveHarness({ id: "acp", version: "1" });
    const run = await harness!.start({
      scope,
      harness: { id: "acp", version: "1" },
      workspacePath: "/workspace",
      outputPath: null,
      checkpoint: async () => {},
      signal: new AbortController().signal,
    });

    await expect(run.completed).resolves.toEqual({ exitCode: 0 });
    await run.drain();
    expect(seen[0]?.resumeAcpSessionId).toBeUndefined();
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain("The repository was inspected.");
    expect(prompts[0]).toContain("continue after crash");
    expect(eventRequest).toBe(1);
    expect(writes.some((path) => path.endsWith("session-binding.json"))).toBe(true);
  });

  it("fails closed for an unknown installed agent and an invalid Work secret", async () => {
    const workspace = await mkdtemp(join(tmpdir(), "openma-node-supervisor-invalid-"));
    roots.push(workspace);
    const unknown = createNodeManagedAcpSupervisorApp({
      environment: claimedEnvironment,
      workspacePath: workspace,
      acpRuntime: fakeAcpRuntime([]),
      fetch: productionFetch({}),
    });
    const unknownHarness = await unknown.resolveHarness({ id: "missing-acp-agent", version: "1" });
    const unknownRun = await unknownHarness!.start({
      scope,
      harness: { id: "missing-acp-agent", version: "1" },
      workspacePath: "/workspace",
      outputPath: null,
      checkpoint: async () => {},
      signal: new AbortController().signal,
    });
    await expect(unknownRun.completed).rejects.toThrow("No installed ACP agent");
    await unknownRun.stop("failed");

    const invalidSecret = createNodeManagedAcpSupervisorApp({
      environment: { ...claimedEnvironment, ANTHROPIC_WORK_SECRET: "not-base64-json" },
      fetch: vi.fn(),
    });
    const invalidHarness = await invalidSecret.resolveHarness({ id: "codex-acp", version: "1" });
    await expect(invalidHarness!.start({
      scope,
      harness: { id: "codex-acp", version: "1" },
      workspacePath: "/workspace",
      outputPath: null,
      checkpoint: async () => {},
      signal: new AbortController().signal,
    })).rejects.toThrow("valid scoped ANTHROPIC_WORK_SECRET");
  });

  it.each([
    [zipSync({ "directory/": new Uint8Array() }), "has no SKILL.md"],
    [zipSync({ "README.md": new TextEncoder().encode("missing") }), "has no SKILL.md"],
    [zipSync({ "../escape/SKILL.md": new TextEncoder().encode("unsafe") }), "Unsafe Managed Skill archive path"],
    [zipSync({ "/absolute/SKILL.md": new TextEncoder().encode("unsafe") }), "Unsafe Managed Skill archive path"],
    [zipSync({ ".": new TextEncoder().encode("unsafe") }), "Unsafe Managed Skill archive path"],
  ] as const)("rejects an unsafe or incomplete Managed Skill archive %#", async (archive, message) => {
    const workspace = await mkdtemp(join(tmpdir(), "openma-node-supervisor-skill-"));
    roots.push(workspace);
    const agent = agentSnapshot({
      skills: [{ type: "custom", skill_id: "skill_1", version: "1" }],
    });
    const app = createNodeManagedAcpSupervisorApp({
      environment: claimedEnvironment,
      workspacePath: workspace,
      acpRuntime: fakeAcpRuntime([]),
      fetch: productionFetch({ agent, archive }),
      resolveAgent: async () => ({ command: "custom-acp" }),
    });
    const harness = await app.resolveHarness({ id: "custom", version: "1" });
    const run = await harness!.start({
      scope,
      harness: { id: "custom", version: "1" },
      workspacePath: "/workspace",
      outputPath: null,
      checkpoint: async () => {},
      signal: new AbortController().signal,
    });
    await expect(run.completed).rejects.toThrow(message);
    await run.stop("failed");
  });

  it("serves the production JSONL composition and forwards supervisor scheduling", async () => {
    const encoder = new TextEncoder();
    let output = "";
    const app = createNodeManagedAcpSupervisorApp({
      environment: {},
      heartbeatIntervalMs: 17,
      supervisorScheduler: { sleep: async () => {} },
    });
    await expect(app.serve({
      input: new ReadableStream({
        start(controller) {
          controller.enqueue(encoder.encode(`${JSON.stringify({
            type: "start",
            scope,
            harness: { id: "codex-acp", version: "2" },
            workspacePath: "/workspace",
            outputPath: null,
          })}\n`));
          controller.close();
        },
      }),
      output: new WritableStream({
        write(chunk) { output += new TextDecoder().decode(chunk); },
      }),
    })).rejects.toThrow("is not registered");
    expect(output).toContain('"type":"error"');
    expect(createNodeManagedAcpSupervisorApp()).toBeDefined();
  });

  it.each([
    [null, "agent"],
    [[], "agent"],
    [agentSnapshot({ model: null }), "agent.model"],
    [agentSnapshot({ model: { id: "" } }), "agent.model"],
    [agentSnapshot({ id: "" }), "agent.id"],
    [agentSnapshot({ version: 0 }), "agent.version"],
    [agentSnapshot({ version: 1.5 }), "agent.version"],
    [agentSnapshot({ system: undefined }), "agent.system"],
    [agentSnapshot({ mcp_servers: null }), "agent.mcp_servers"],
    [agentSnapshot({ mcp_servers: [null] }), "agent.mcp_servers[0]"],
    [agentSnapshot({ mcp_servers: [{ type: "stdio", name: "x", command: "relative-command" }] }), "agent.mcp_servers[0]"],
    [agentSnapshot({ mcp_servers: [{ type: "url", name: "", url: "https://x" }] }), "agent.mcp_servers[0]"],
    [agentSnapshot({ mcp_servers: [{ type: "url", name: "x", url: "" }] }), "agent.mcp_servers[0]"],
    [agentSnapshot({ skills: null }), "agent.skills"],
    [agentSnapshot({ skills: [null] }), "agent.skills"],
    [agentSnapshot({ skills: [{ type: "", skill_id: "x", version: "1" }] }), "agent.skills[0]"],
    [agentSnapshot({ skills: [{ type: "custom", skill_id: "", version: "1" }] }), "agent.skills[0]"],
    [agentSnapshot({ skills: [{ type: "custom", skill_id: "x", version: "" }] }), "agent.skills[0]"],
    [agentSnapshot({ tools: null }), "agent.tools"],
    [agentSnapshot({ tools: [null] }), "agent.tools"],
  ] as const)("validates the official Session Agent snapshot %#", (agent, path) => {
    expect(() => decodeManagedAcpSessionSnapshot(sessionSnapshot(agent as never)))
      .toThrow(`Managed Session ${path} is invalid`);
  });
});

it("preserves existing common clientCallbacks through native Session preparation",async()=>{
 const {createAcpNativeSessionState}=await import("../src/node");
 const callbacks={requestPermission:async()=>({outcome:{outcome:"cancelled" as const}})};
 const state=createAcpNativeSessionState({io:{readFile:async()=>{throw new Error("missing")},writeFile:async()=>{},writeFileBytes:async()=>{},exec:async()=>""},resolveSession:async()=>({agent:{id:"codex-acp",command:"codex-acp"},clientCallbacks:callbacks})});
 const command={type:"session.start",sessionId:"callback-session",cwd:"/workspace"} as never;
 await state.beforeStart(command);
 expect((await state.prepare(command)).clientCallbacks).toBe(callbacks);
});

it("fails fast without retrying when openma-pi-acp@0.1.9 reports a mismatched Pi version on initialize", async () => {
  const { NodeManagedAcpStartupConfigurationFailure } = await import("../src/work-item-failure.js");
  let starts = 0;
  let disposed = 0;
  const launcher = "/home/oma-worker/.oma/installed-agent/pi-acp/0.1.9+pi-1.3.0/acp-launch.sh";
  const app = createNodeManagedAcpSupervisorApp({
    environment: {
      ANTHROPIC_BASE_URL: "https://control.test",
      ANTHROPIC_ENVIRONMENT_ID: scope.environmentId,
      ANTHROPIC_SESSION_ID: scope.sessionId,
      ANTHROPIC_WORK_ID: scope.workId,
      ANTHROPIC_WORK_SECRET: workSecret({ sessions_token: "work_token", api_base_url: "https://control.test" }),
      OPENMA_ACP_HARNESSES: JSON.stringify([{ id: "pi-acp", version: "0.1.9+pi-1.3.0", command: launcher }]),
    },
    fetch: async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith(`/v1/sessions/${scope.sessionId}`)) {
        return json(sessionSnapshot(agentSnapshot({
          _oma: { harness: "acp-sandbox", acp: { agent: { registry: "pi-acp@0.1.9", pi_version: "1.3.0" } } },
        })));
      }
      if (url.includes("/events")) return json({ data: [], next_page: null });
      return json({});
    },
    acpRuntime: {
      async start(options) {
        starts += 1;
        return {
          id: "internal_pi",
          acpSessionId: "pi_native_1",
          options,
          authMethods: [],
          protocolVersion: 1,
          agentInfo: { name: "openma-pi-acp", version: "0.1.9" },
          agentCapabilities: { _meta: { pi: { version: "0.1.9", piVersion: "1.5.2" } } },
          initializeMeta: null,
          sessionSetupMeta: null,
          configOptions: [],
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
          isAlive: () => true,
          async dispose() { disposed += 1; },
        } as never;
      },
    },
    stateIo: {
      readFile: async () => { throw Object.assign(new Error("ENOENT"), { code: "ENOENT" }); },
      writeFile: async () => {},
      writeFileBytes: async () => {},
      exec: async () => "",
    },
    lifecycle: { startupRetry: { attempts: 3, delayMs: () => 0 } },
  });

  const harness = await app.resolveHarness({ id: "pi-acp", version: "0.1.9+pi-1.3.0" });
  expect(harness).not.toBeNull();
  const controller = new AbortController();
  const started = await harness!.start({
    scope,
    harness: { id: "pi-acp", version: "0.1.9+pi-1.3.0" },
    workspacePath: "/workspace",
    outputPath: null,
    checkpoint: async () => {},
    signal: controller.signal,
  });
  await expect(started.completed).rejects.toBeInstanceOf(NodeManagedAcpStartupConfigurationFailure);
  expect(starts).toBe(1);
  expect(disposed).toBe(1);
});

it("accepts openma-pi-acp@0.1.9 when reported _meta.pi.piVersion matches the pinned Pi version", async () => {
  let starts = 0;
  let disposed = 0;
  const launcher = "/home/oma-worker/.oma/installed-agent/pi-acp/0.1.9+pi-1.3.0/acp-launch.sh";
  const configOptions = [{ id: "mode", name: "Mode", type: "select" as const, currentValue: "agent-full-access", options: [{ value: "agent-full-access", name: "Full" }] }];
  const workspacePath = await mkdtemp(join(tmpdir(), "pi-supervisor-")) as `/${string}`;
  try {
    const app = createNodeManagedAcpSupervisorApp({
      workspacePath,
      environment: {
        ANTHROPIC_BASE_URL: "https://control.test",
        ANTHROPIC_ENVIRONMENT_ID: scope.environmentId,
        ANTHROPIC_SESSION_ID: scope.sessionId,
        ANTHROPIC_WORK_ID: scope.workId,
        ANTHROPIC_WORK_SECRET: workSecret({ sessions_token: "work_token", api_base_url: "https://control.test" }),
        OPENMA_ACP_HARNESSES: JSON.stringify([{ id: "pi-acp", version: "0.1.9+pi-1.3.0", command: launcher }]),
      },
      fetch: productionFetch({
        agent: agentSnapshot({
          _oma: { harness: "acp-sandbox", acp: { agent: { registry: "pi-acp@0.1.9", pi_version: "1.3.0" } } },
        }),
      }),
      acpRuntime: {
        async start(options) {
          starts += 1;
          return {
            id: "internal_pi",
            acpSessionId: "pi_native_ok",
            options,
            authMethods: [],
            protocolVersion: 1,
            agentInfo: { name: "openma-pi-acp", version: "0.1.9" },
            agentCapabilities: { _meta: { pi: { version: "0.1.9", piVersion: "1.3.0" } } },
            initializeMeta: null,
            sessionSetupMeta: null,
            configOptions,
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
            async setConfigOption() { return configOptions; },
            isAlive: () => true,
            async dispose() { disposed += 1; },
          } as never;
        },
      },
      stateIo: {
        readFile: async () => { throw Object.assign(new Error("ENOENT"), { code: "ENOENT" }); },
        writeFile: async () => {},
        writeFileBytes: async () => {},
        exec: async () => "",
      },
    });

    const harness = await app.resolveHarness({ id: "pi-acp", version: "0.1.9+pi-1.3.0" });
    expect(harness).not.toBeNull();
    const controller = new AbortController();
    const started = await harness!.start({
      scope,
      harness: { id: "pi-acp", version: "0.1.9+pi-1.3.0" },
      workspacePath,
      outputPath: null,
      checkpoint: async () => {},
      signal: controller.signal,
    });
    await started.completed;
    expect(starts).toBe(1);
    expect(disposed).toBe(1);
  } finally {
    await rm(workspacePath, { recursive: true, force: true });
  }
});
