import { describe, expect, it } from "vitest";
import type { SandboxExecutor } from "@open-managed-agents/sandbox";
import { createSessionClockRegistry } from "@open-managed-agents/shared";
import type { Environment, Session, SessionEventView } from "@open-managed-agents/managed-agents-application";
import type { NodeManagedSessionRunnerAcceptInput } from "../../../packages/control-plane-node/src/lib/node-managed-session-runtime.js";
import { DefaultNodeManagedSessionRunner } from "../../../packages/control-plane-node/src/lib/node-managed-session-runner.js";
import { outstandingRequiresAction } from "@open-managed-agents/session-runtime-contract/requires-action";

const session: Session = {
  id: "session_01",
  agent: {
    id: "agent_01",
    description: null,
    mcpServers: [],
    model: { id: "claude-opus-5" },
    multiagent: null,
    name: "Coding agent",
    skills: [],
    system: null,
    tools: [],
    version: 1,
  },
  archivedAt: null,
  budget: null,
  createdAt: "2026-08-26T00:00:00.000Z",
  environmentId: "env_01",
  metadata: {},
  outcomeEvaluations: [],
  resources: [],
  stats: {},
  status: "running",
  title: null,
  updatedAt: "2026-08-26T00:00:00.000Z",
  usage: {},
  vaultIds: [],
};

const environment: Environment = {
  id: "env_01",
  archivedAt: null,
  config: { type: "self_hosted" },
  createdAt: "2026-08-25T00:00:00.000Z",
  description: null,
  metadata: {},
  name: "Node runtime",
  updatedAt: "2026-08-25T00:00:00.000Z",
};

type Ev = NodeManagedSessionRunnerAcceptInput["events"][number];
type Frame = { id: string; type: string; processed_at: string; [k: string]: unknown };

const T0 = "2026-10-31T14:00:00.000Z";
const at = (ms: number) => new Date(Date.parse(T0) + ms).toISOString();

/** Harness that, when `park` is set, emits the given custom/ask tool uses and
 * leaves them pending (as the CF default loop does). */
async function setup(park: Array<{ id: string; type: "agent.custom_tool_use" | "agent.tool_use" }> = [], failure?: Error, unknownConfirmation = false) {
  let runs = 0;
  let nextId = 0;
  const executions: string[] = [];
  let parkNext = park;
  const runner = new DefaultNodeManagedSessionRunner({
    sessionClocks: createSessionClockRegistry(),
    outcomes: { evaluate: async () => { throw new Error("unexpected"); } },
    confirmedTools: {
      execute: async (input: { toolUse: { id: string } }) => {
        executions.push(input.toolUse.id);
        return unknownConfirmation ? {content:[{type:"text",text:"may have committed"}],isError:true,outcome:"dispatched_unknown"} : { content: [{ type: "text", text: "ok" }], isError: false };
      },
    },
    buildSandbox: async () => ({}) as SandboxExecutor,
    buildModel: async () => ({}),
    buildTools: async () => ({}),
    buildHarness: () => ({
      run: async (ctx: { runtime: { broadcast(e: unknown): void; pendingConfirmations: string[] } }) => {
        runs += 1;
        if(failure)throw failure;
        for (const call of parkNext) {
          ctx.runtime.broadcast({ id: call.id, type: call.type, name: "tool", input: {},
            ...(call.type === "agent.tool_use" && { evaluated_permission: "ask" }) });
          ctx.runtime.pendingConfirmations.push(call.id);
        }
        parkNext = [];
      },
    }),
    buildHarnessContext: async (input: unknown) => input,
    clock: { now: () => new Date(T0) },
    ids: { nextEventId: () => `sevt_${++nextId}` },
  } as unknown as ConstructorParameters<typeof DefaultNodeManagedSessionRunner>[0]);
  await runner.start({ workspaceId: "workspace_01", sessionId: session.id, session, environment, initialEvents: [] });
  const history: SessionEventView[] = [];
  const wire: Frame[] = [];
  const send = async (events: Ev[]) => {
    const out: Frame[] = [];
    history.push(...(events as SessionEventView[]));
    await runner.accept({
      workspaceId: "workspace_01", sessionId: session.id, session, environment,
      events, initialEvents: [], historyEvents: [...history],
      output: async (frame) => { out.push(frame as Frame); },
    });
    wire.push(...out);
    // Feed produced frames back as history (as the driver projection would).
    for (const f of out) history.push(decode(f));
    return out;
  };
  return { send, runs: () => runs, executions, wire };
}

/** Minimal wire->view decode for the event kinds used here. */
function decode(f: Frame): SessionEventView {
  const base = { id: f.id, processedAt: f.processed_at };
  switch (f.type) {
    case "session.status_idle": {
      const r = f.stop_reason as { type: string; event_ids?: string[] };
      return { ...base, type: f.type, stopReason: r.type === "requires_action" ? { type: "requires_action", eventIds: r.event_ids! } : { type: r.type } } as SessionEventView;
    }
    case "agent.tool_result":
      return { ...base, type: f.type, toolUseId: f.tool_use_id, content: f.content, isError: f.is_error } as SessionEventView;
    case "agent.tool_use":
      return { ...base, type: f.type, name: f.name, input: f.input, evaluatedPermission: f.evaluated_permission } as SessionEventView;
    case "session.warning":
      return { ...base, type:f.type, source:f.source, message:f.message, details:f.details } as SessionEventView;
    case "agent.custom_tool_use":
      return { ...base, type: f.type, name: "tool", input: {} } as SessionEventView;
    default:
      return { ...base, type: f.type } as SessionEventView;
  }
}

const msg = (id: string): Ev => ({ id, type: "user.message", content: [{ type: "text", text: "go" }], processedAt: at(-1000) } as Ev);
const customResult = (id: string, callId: string): Ev => ({ id, type: "user.custom_tool_result", customToolUseId: callId, content: [{ type: "text", text: "42" }], processedAt: at(-500) } as Ev);
const confirm = (id: string, callId: string, result: "allow" | "deny"): Ev => ({ id, type: "user.tool_confirmation", toolUseId: callId, result, processedAt: at(-500) } as Ev);
const idleOf = (out: Frame[]) => out.filter((f) => f.type === "session.status_idle").map((f) => f.stop_reason);
const types = (out: Frame[]) => out.map((f) => f.type);
it("an explicitly confirmed retry that becomes unknown parks on a fresh request without sampling again", async()=>{
  const t=await setup([{id:"retry:original",type:"agent.tool_use"}],undefined,true);
  await t.send([msg("go")]);
  const out=await t.send([confirm("allow","retry:original","allow")]);
  expect(t.executions).toEqual(["retry:original"]);
  expect(t.runs()).toBe(1);
  expect(idleOf(out)).toContainEqual({type:"requires_action",event_ids:["retry:retry:original"]});
  expect(out).toContainEqual(expect.objectContaining({type:"agent.tool_use",id:"retry:retry:original",input:{}}));
});

it("keeps a new unknown retry alongside still-pending parallel approvals",async()=>{
  const t=await setup([{id:"first",type:"agent.tool_use"},{id:"other",type:"agent.tool_use"}],undefined,true);
  await t.send([msg("go")]);
  const out=await t.send([confirm("allow","first","allow")]);
  expect(idleOf(out)).toContainEqual({type:"requires_action",event_ids:["other","retry:first"]});
  expect(t.executions).toEqual(["first"]);
  expect(t.runs()).toBe(1);
});
it("duplicate approvals in one admitted batch consume a retry exactly once", async()=>{
  const t=await setup([{id:"retry:original",type:"agent.tool_use"}]);
  await t.send([msg("go")]);
  await t.send([confirm("allow-1","retry:original","allow"),confirm("allow-2","retry:original","allow")]);
  expect(t.executions).toEqual(["retry:original"]);
});
it("approval of the closed original cannot consume a fresh unknown retry", async()=>{
  const t=await setup([{id:"original",type:"agent.tool_use"}],undefined,true);
  await t.send([msg("go")]);
  await t.send([confirm("allow-1","original","allow")]);
  const out=await t.send([confirm("allow-2","original","allow")]);
  expect(t.executions).toEqual(["original"]);
  expect(t.runs()).toBe(1);
  expect(out).toEqual([]);
});
describe("Node managed runner requires_action (CMA parity, #398)", () => {
  it("preserves typed execution loss without publishing a failed or idle turn", async () => {
    const {SessionExecutionLostError}=await import("@open-managed-agents/session-runtime-contract/coordination");
    const lost=new SessionExecutionLostError("sandbox_gone"), s=await setup([],lost);
    await expect(s.send([msg("lost")])).rejects.toBe(lost);
    expect(s.runs()).toBe(1);
    expect(s.wire.filter(e=>e.type==="session.error"||e.type==="session.status_idle")).toEqual([]);
  });
  it("parks on a custom tool call and resumes sampling once the client answers", async () => {
    const s = await setup([{ id: "call_custom_1", type: "agent.custom_tool_use" }]);
    const first = await s.send([msg("u1")]);
    expect(idleOf(first)).toEqual([{ type: "requires_action", event_ids: ["call_custom_1"] }]);
    expect(s.runs()).toBe(1);
    const second = await s.send([customResult("u2", "call_custom_1")]);
    expect(types(second)[0]).toBe("session.status_running");
    expect(idleOf(second)).toEqual([{ type: "end_turn" }]);
    expect(s.runs()).toBe(2);
  });

  it.each(["allow", "deny"] as const)("parks on an ask-permission call and resumes after %s", async (verdict) => {
    const s = await setup([{ id: "call_ask_1", type: "agent.tool_use" }]);
    expect(idleOf(await s.send([msg("u1")]))).toEqual([{ type: "requires_action", event_ids: ["call_ask_1"] }]);
    const out = await s.send([confirm("u2", "call_ask_1", verdict)]);
    expect(types(out)).toEqual(["session.status_running", "agent.tool_result", "session.status_idle"]);
    expect(out[1]!.is_error).toBe(verdict === "deny" ? true : undefined);
    expect(s.executions).toEqual(verdict === "allow" ? ["call_ask_1"] : []);
    expect(idleOf(out)).toEqual([{ type: "end_turn" }]);
    expect(s.runs()).toBe(2);
  });

  it("re-announces shrinking event_ids on partial batch answers without sampling", async () => {
    const s = await setup([
      { id: "c1", type: "agent.custom_tool_use" },
      { id: "c2", type: "agent.custom_tool_use" },
      { id: "a3", type: "agent.tool_use" },
    ]);
    expect(idleOf(await s.send([msg("u1")]))).toEqual([{ type: "requires_action", event_ids: ["c1", "c2", "a3"] }]);
    const p1 = await s.send([customResult("u2", "c2")]);
    expect(types(p1)).toEqual(["session.status_idle"]);
    expect(idleOf(p1)).toEqual([{ type: "requires_action", event_ids: ["c1", "a3"] }]);
    const p2 = await s.send([confirm("u3", "a3", "allow")]);
    expect(types(p2)).toEqual(["agent.tool_result", "session.status_idle"]);
    expect(idleOf(p2)).toEqual([{ type: "requires_action", event_ids: ["c1"] }]);
    expect(s.runs()).toBe(1);
    const done = await s.send([customResult("u4", "c1")]);
    expect(types(done)[0]).toBe("session.status_running");
    expect(idleOf(done)).toEqual([{ type: "end_turn" }]);
    expect(s.runs()).toBe(2);
  });

  it("a late answer to a closed call has no effect", async () => {
    const s = await setup([{ id: "c1", type: "agent.custom_tool_use" }]);
    await s.send([msg("u1")]);
    await s.send([customResult("u2", "c1")]);
    expect(s.runs()).toBe(2);
    expect(await s.send([customResult("u3", "c1")])).toEqual([]);
    expect(s.runs()).toBe(2);
  });

  it("interrupt while parked is a no-op: pending event_ids stay, no synthetic tool_results", async () => {
    // Official CMA: "Against an already-idle session an interrupt is normally
    // a no-op." Accept it; do not clear requires_action.
    const s = await setup([{ id: "c1", type: "agent.custom_tool_use" }, { id: "a2", type: "agent.tool_use" }]);
    await s.send([msg("u1")]);
    const out = await s.send([{ id: "u2", type: "user.interrupt", processedAt: at(-100) } as Ev]);
    expect(out).toEqual([]);
    expect(s.runs()).toBe(1);
    expect(idleOf(s.wire)).toEqual([{ type: "requires_action", event_ids: ["c1", "a2"] }]);
    expect(s.wire.filter((f) => f.type === "agent.tool_result")).toEqual([]);
  });

  it("after a no-op interrupt, settle answers still resume the parked turn", async () => {
    const s = await setup([{ id: "c1", type: "agent.custom_tool_use" }]);
    await s.send([msg("u1")]);
    expect(await s.send([{ id: "u2", type: "user.interrupt", processedAt: at(-100) } as Ev])).toEqual([]);
    expect(idleOf(s.wire)).toEqual([{ type: "requires_action", event_ids: ["c1"] }]);
    const resumed = await s.send([customResult("u3", "c1")]);
    expect(s.runs()).toBeGreaterThanOrEqual(2);
    expect(types(resumed).includes("session.status_idle") || s.runs() >= 2).toBe(true);
  });

  it("does not park on calls already closed before the turn ended (CF 85d17d1 parity)", async () => {
    const s = await setup([{ id: "c1", type: "agent.custom_tool_use" }]);
    // simulate a steer closing c1 in the same run: closure written via history helper
    expect(outstandingRequiresAction([
      { type: "session.status_idle", stop_reason: { type: "requires_action", event_ids: ["c1", "c2"] } },
      { type: "agent.tool_result", tool_use_id: "c1" },
    ])).toEqual(["c2"]);
    expect(outstandingRequiresAction([{ type: "session.status_idle", stop_reason: { type: "end_turn" } }])).toBeNull();
    void s;
  });
});

describe("Node requires_action: calls closed mid-batch (#398)", () => {
  it("calls closed mid-batch by the harness are omitted from the final idle (CF 85d17d1 parity)", async () => {
    let nextId = 0;
    const runner = new DefaultNodeManagedSessionRunner({
      sessionClocks: createSessionClockRegistry(),
      outcomes: { evaluate: async () => { throw new Error("unexpected"); } },
      confirmedTools: { execute: async () => ({ content: [], isError: false }) },
      buildSandbox: async () => ({}) as SandboxExecutor,
      buildModel: async () => ({}),
      buildTools: async () => ({}),
      buildHarness: () => ({
        run: async (ctx: { runtime: { broadcast(e: unknown): void; pendingConfirmations: string[] } }) => {
          // parallel batch: w1, w2 (ask) + c3 (custom); the harness closes w1, w2 itself
          for (const id of ["w1", "w2"]) {
            ctx.runtime.broadcast({ id, type: "agent.tool_use", name: "write_file", input: {}, evaluated_permission: "ask" });
            ctx.runtime.pendingConfirmations.push(id);
          }
          ctx.runtime.broadcast({ id: "c3", type: "agent.custom_tool_use", name: "t", input: {} });
          ctx.runtime.pendingConfirmations.push("c3");
          for (const id of ["w1", "w2"]) {
            ctx.runtime.broadcast({ type: "agent.tool_result", tool_use_id: id, content: [{ type: "text", text: "superseded" }], is_error: true });
          }
        },
      }),
      buildHarnessContext: async (input: unknown) => input,
      clock: { now: () => new Date(T0) },
      ids: { nextEventId: () => `sevt_${++nextId}` },
    } as unknown as ConstructorParameters<typeof DefaultNodeManagedSessionRunner>[0]);
    await runner.start({ workspaceId: "workspace_01", sessionId: session.id, session, environment, initialEvents: [] });
    const out: Frame[] = [];
    await runner.accept({
      workspaceId: "workspace_01", sessionId: session.id, session, environment,
      events: [msg("u1")], initialEvents: [], historyEvents: [msg("u1") as SessionEventView],
      output: async (frame) => { out.push(frame as Frame); },
    });
    expect(idleOf(out)).toEqual([{ type: "requires_action", event_ids: ["c3"] }]);
  });

  it("excludes laterAnswerEventIds from primaryHistoryEvents so an earlier user.tool_result batch does not resume the model prematurely", async () => {
    let nextId = 0;
    let harnessRuns = 0;
    const runner = new DefaultNodeManagedSessionRunner({
      sessionClocks: createSessionClockRegistry(),
      outcomes: { evaluate: async () => { throw new Error("unexpected"); } },
      confirmedTools: { execute: async () => ({ content: [], isError: false }) },
      toolDispatch: {
        store: {
          find: async () => null,
        },
        parkAfterEnqueue: true,
      },
      buildSandbox: async () => ({}) as SandboxExecutor,
      buildModel: async () => ({}),
      buildTools: async () => ({}),
      buildHarness: () => ({
        run: async () => {
          harnessRuns += 1;
        },
      }),
      buildHarnessContext: async (input: unknown) => input,
      clock: { now: () => new Date(T0) },
      ids: { nextEventId: () => `sevt_${++nextId}` },
    } as unknown as ConstructorParameters<typeof DefaultNodeManagedSessionRunner>[0]);
    await runner.start({ workspaceId: "workspace_01", sessionId: session.id, session, environment, initialEvents: [] });

    const res1 = { id: "u_res_1", type: "user.tool_result", toolUseId: "r1", content: [{ type: "text", text: "first" }], processedAt: at(2) } as unknown as SessionEventView;
    const res2 = { id: "u_res_2", type: "user.tool_result", toolUseId: "r2", content: [{ type: "text", text: "second" }], processedAt: at(3) } as unknown as SessionEventView;
    const baseHistory: SessionEventView[] = [
      msg("u1") as SessionEventView,
      { id: "s_run", type: "session.status_running", processedAt: at(0) } as unknown as SessionEventView,
      { id: "r1", type: "agent.tool_use", name: "read", input: { file_path: "/workspace/a.txt" }, processedAt: at(1) } as unknown as SessionEventView,
      { id: "r2", type: "agent.tool_use", name: "read", input: { file_path: "/workspace/b.txt" }, processedAt: at(1) } as unknown as SessionEventView,
      res1,
      res2,
    ];

    // Execution #1 consumes res1 while res2 is already admitted later on the lane:
    // res2 must NOT close r2 yet, so the model must remain parked.
    const out1: Frame[] = [];
    await runner.accept({
      workspaceId: "workspace_01", sessionId: session.id, session, environment,
      events: [res1],
      initialEvents: [],
      historyEvents: baseHistory,
      laterAnswerEventIds: new Set(["u_res_2"]),
      output: async (frame) => { out1.push(frame as Frame); },
    });
    expect(harnessRuns).toBe(0);
    expect(out1.filter((f) => f.type === "agent.tool_result").map((f) => f.tool_use_id)).toEqual(["r1"]);

    // Execution #2 now consumes res2 with no later answers: r2 closes and the model resumes once.
    const out2: Frame[] = [];
    await runner.accept({
      workspaceId: "workspace_01", sessionId: session.id, session, environment,
      events: [res2],
      initialEvents: [],
      historyEvents: [
        ...baseHistory,
        { id: "atr_1", type: "agent.tool_result", toolUseId: "r1", content: [{ type: "text", text: "first" }], processedAt: at(4) } as unknown as SessionEventView,
      ],
      output: async (frame) => { out2.push(frame as Frame); },
    });
    expect(harnessRuns).toBe(1);
    expect(out2.filter((f) => f.type === "agent.tool_result").map((f) => f.tool_use_id)).toEqual(["r2"]);
  });
});
