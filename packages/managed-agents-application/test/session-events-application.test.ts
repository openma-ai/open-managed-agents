import { describe, expect, it } from "vitest";
import type { SessionEventLogStore } from "@open-managed-agents/session-event-store";
import type {
  SentSessionEvent,
  StreamSessionEvent,
} from "../src/ports/session-events";
import type { SessionEventView } from "@open-managed-agents/domain/sessions";
import type { Session } from "@open-managed-agents/managed-agents-ports/domain/session";
import type { Environment } from "@open-managed-agents/managed-agents-ports/domain/environment";
import { SessionEventsApplicationService } from "../src/index";

class MemorySessionEventStore implements SessionEventLogStore {
  private readonly events: Array<SentSessionEvent | SessionEventView> = [];
  readonly appendCalls: object[] = [];

  seed(events: SessionEventView[]): void {
    this.events.push(...structuredClone(events));
  }

  async append(input: {
    workspaceId: string;
    sessionId: string;
    expectedRevision: number;
    events: SentSessionEvent[];
    nextSession: Session;
  }): Promise<{
    type: "appended";
    events: SentSessionEvent[];
    session: Session;
  }> {
    this.appendCalls.push(structuredClone(input));
    this.events.push(...structuredClone(input.events));
    return {
      type: "appended",
      events: structuredClone(input.events),
      session: structuredClone(input.nextSession),
    };
  }

  async list(input: {
    workspaceId: string;
    sessionId: string;
    limit: number;
    order: "asc" | "desc";
    position?: { processedAt: string; eventId: string };
  }): Promise<SentSessionEvent[]> {
    const multiplier = input.order === "asc" ? 1 : -1;
    return this.events
      .filter((event) => event.processedAt != null)
      .filter((event) => {
        if (input.position === undefined) return true;
        const comparison =
          multiplier *
          (event.processedAt!.localeCompare(input.position.processedAt) ||
            event.id.localeCompare(input.position.eventId));
        return comparison > 0;
      })
      .sort(
        (left, right) =>
          multiplier *
          (left.processedAt!.localeCompare(right.processedAt!) ||
            left.id.localeCompare(right.id)),
      )
      .slice(0, input.limit)
      .map((event) => structuredClone(event) as SentSessionEvent);
  }
}

const emptySessionEventStream = {
  subscribe(): AsyncIterable<StreamSessionEvent> {
    return (async function* () {})();
  },
};

const silentEventDispatch = {
  sessionEventsAccepted: async () => {},
};

const activeSession: Session = {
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
  createdAt: "2026-08-26T04:00:00.000Z",
  environmentId: "env_01",
  metadata: {},
  outcomeEvaluations: [],
  resources: [],
  stats: {},
  status: "running",
  title: null,
  updatedAt: "2026-08-26T04:00:00.000Z",
  usage: {},
  vaultIds: [],
};

const executionEnvironment: Environment = {
  id: "env_01",
  archivedAt: null,
  config: { type: "self_hosted" },
  createdAt: "2026-08-26T03:00:00.000Z",
  description: null,
  metadata: {},
  name: "Node runtime",
  updatedAt: "2026-08-26T03:00:00.000Z",
};

describe("SessionEventsApplicationService", () => {
  it("assigns semantic IDs and processing time before appending events", async () => {
    let nextEvent = 0;
    const dispatchSignals: object[] = [];
    const store = new MemorySessionEventStore();
    const service = new SessionEventsApplicationService({
      workspaceId: "workspace_01",
      store,
      sessions: {
        find: async (input: { workspaceId: string; sessionId: string }) =>
          input.workspaceId === "workspace_01" &&
          input.sessionId === "session_01"
            ? structuredClone(activeSession)
            : null,
      },
      execution: {
        find: async () => ({
          session: structuredClone(activeSession),
          environment: structuredClone(executionEnvironment),
          revision: 7,
        }),
      },
      stream: emptySessionEventStream,
      dispatch: {
        sessionEventsAccepted: async (input: object) => {
          dispatchSignals.push(input);
        },
      },
      clock: { now: () => new Date("2026-08-26T05:00:00.000Z") },
      ids: {
        nextEventId: () => `event_0${++nextEvent}`,
        nextOutcomeId: () => "outcome_01",
      },
    });

    const result = await service.sendSessionEvents({
      sessionId: "session_01",
      events: [
        {
          type: "system.message",
          content: [{ type: "text", text: "Use the checklist" }],
        },
        {
          type: "user.define_outcome",
          description: "Migration complete",
          rubric: { type: "file", fileId: "file_rubric" },
          maxIterations: 4,
        },
      ],
    });

    expect(result).toEqual({
      type: "accepted",
      events: [
        {
          id: "event_01",
          type: "system.message",
          content: [{ type: "text", text: "Use the checklist" }],
          processedAt: "2026-08-26T05:00:00.000Z",
        },
        {
          id: "event_02",
          type: "user.define_outcome",
          description: "Migration complete",
          rubric: { type: "file", fileId: "file_rubric" },
          maxIterations: 4,
          outcomeId: "outcome_01",
          processedAt: "2026-08-26T05:00:00.000Z",
        },
      ],
    });
    const nextSession = {
      ...activeSession,
      outcomeEvaluations: [{
        type: "outcome_evaluation" as const,
        completedAt: null,
        description: "Migration complete",
        explanation: null,
        iteration: 0,
        outcomeId: "outcome_01",
        result: "pending",
      }],
      updatedAt: "2026-08-26T05:00:00.000Z",
    };
    expect(store.appendCalls).toEqual([{
      workspaceId: "workspace_01",
      sessionId: "session_01",
      expectedRevision: 7,
      events: result.type === "accepted" ? result.events : [],
      nextSession,
    }]);
    expect(dispatchSignals).toEqual([
      {
        workspaceId: "workspace_01",
        sessionId: "session_01",
        session: nextSession,
        environment: executionEnvironment,
        events: result.type === "accepted" ? result.events : [],
      },
    ]);
  });

  it("lists event history through an application-owned stable cursor", async () => {
    let now = new Date("2026-08-26T05:00:00.000Z");
    let nextEvent = 0;
    const service = new SessionEventsApplicationService({
      workspaceId: "workspace_01",
      store: new MemorySessionEventStore(),
      sessions: { find: async () => structuredClone(activeSession) },
      execution: {
        find: async () => ({
          session: structuredClone(activeSession),
          environment: structuredClone(executionEnvironment),
          revision: 1,
        }),
      },
      stream: emptySessionEventStream,
      dispatch: silentEventDispatch,
      clock: { now: () => now },
      ids: {
        nextEventId: () => `event_0${++nextEvent}`,
        nextOutcomeId: () => "outcome_unused",
      },
    });
    await service.sendSessionEvents({
      sessionId: "session_01",
      events: [{ type: "user.tool_result", toolUseId: "tool_01", content: [{ type: "text", text: "First" }] }],
    });
    now = new Date("2026-08-26T06:00:00.000Z");
    await service.sendSessionEvents({
      sessionId: "session_01",
      events: [{ type: "user.tool_result", toolUseId: "tool_02", content: [{ type: "text", text: "Second" }] }],
    });

    const first = await service.listSessionEvents({
      sessionId: "session_01",
      pageSize: 1,
      order: "desc",
    });
    if (first.type !== "page") throw new Error("expected first events page");
    const second = await service.listSessionEvents({
      sessionId: "session_01",
      pageSize: 1,
      order: "desc",
      cursor: first.page.nextCursor ?? undefined,
    });

    expect(first).toMatchObject({
      type: "page",
      page: {
        events: [{ id: "event_02", content: [{ text: "Second" }] }],
        nextCursor: expect.any(String),
      },
    });
    expect(second).toEqual({
      type: "page",
      page: {
        events: [
          {
            id: "event_01",
            type: "user.tool_result",
            toolUseId: "tool_01",
            content: [{ type: "text", text: "First" }],
            processedAt: "2026-08-26T05:00:00.000Z",
          },
        ],
        nextCursor: null,
      },
    });
  });

  it("opens an application stream without leaking a transport protocol", async () => {
    const streamed: StreamSessionEvent[] = [
      {
        id: "event_01",
        type: "session.status_running",
        processedAt: "2026-08-26T07:00:00.000Z",
      },
      {
        type: "event_start",
        event: { id: "event_02", type: "agent.message" },
      },
    ];
    const subscriptions: object[] = [];
    const service = new SessionEventsApplicationService({
      workspaceId: "workspace_01",
      store: new MemorySessionEventStore(),
      sessions: { find: async () => structuredClone(activeSession) },
      execution: {
        find: async () => ({
          session: structuredClone(activeSession),
          environment: structuredClone(executionEnvironment),
          revision: 1,
        }),
      },
      stream: {
        subscribe(input: object): AsyncIterable<StreamSessionEvent> {
          subscriptions.push(input);
          return (async function* () {
            yield* streamed;
          })();
        },
      },
      dispatch: silentEventDispatch,
      clock: { now: () => new Date("2026-08-26T07:00:00.000Z") },
      ids: {
        nextEventId: () => "event_unused",
        nextOutcomeId: () => "outcome_unused",
      },
    });

    const result = await service.streamSessionEvents({
      sessionId: "session_01",
      deltaEventTypes: ["agent.message"],
    });
    if (result.type !== "stream") throw new Error("expected event stream");
    const received: StreamSessionEvent[] = [];
    for await (const event of result.events) received.push(event);

    expect(subscriptions).toEqual([
      {
        workspaceId: "workspace_01",
        sessionId: "session_01",
        session: activeSession,
        deltaEventTypes: ["agent.message"],
      },
    ]);
    expect(received).toEqual(streamed);
  });

  it("rejects user.message with 400 while idle requires_action (CMA settle-only)", async () => {
    const store = new MemorySessionEventStore();
    store.seed([
      {
        id: "c1",
        type: "agent.custom_tool_use",
        name: "tool",
        input: {},
        processedAt: "2026-08-26T04:00:01.000Z",
      } as SessionEventView,
      {
        id: "idle1",
        type: "session.status_idle",
        stopReason: { type: "requires_action", eventIds: ["c1"] },
        processedAt: "2026-08-26T04:00:02.000Z",
      } as SessionEventView,
    ]);
    const service = new SessionEventsApplicationService({
      workspaceId: "workspace_01",
      store,
      sessions: { find: async () => structuredClone(activeSession) },
      execution: {
        find: async () => ({
          session: structuredClone(activeSession),
          environment: structuredClone(executionEnvironment),
          revision: 1,
        }),
      },
      stream: emptySessionEventStream,
      dispatch: silentEventDispatch,
      clock: { now: () => new Date("2026-08-26T05:00:00.000Z") },
      ids: {
        nextEventId: () => "event_msg",
        nextOutcomeId: () => "outcome_unused",
      },
    });
    const result = await service.sendSessionEvents({
      sessionId: "session_01",
      events: [{ type: "user.message", content: [{ type: "text", text: "hi" }] }],
    });
    expect(result).toMatchObject({
      type: "invalid_request",
      message: expect.stringContaining("requires_action"),
    });
    expect(store.appendCalls).toEqual([]);
  });

  it("rejects user.message while idle budget_reached (CMA settle-only)", async () => {
    const store = new MemorySessionEventStore();
    store.seed([
      {
        id: "idle_budget",
        type: "session.status_idle",
        stopReason: { type: "budget_reached" },
        processedAt: "2026-08-26T04:00:02.000Z",
      } as SessionEventView,
    ]);
    // Pause stays only while the session still has a budget at/under the
    // consumed cost (budget: null lifts the pause — official one-way remove).
    const budgeted = {
      ...activeSession,
      status: "idle" as const,
      budget: { amountMinor: "100", currency: "USD" as const },
      usage: { listCost: { amountMinor: "150", currency: "USD" as const }, list_cost_pico: "1500000000000" },
    };
    const service = new SessionEventsApplicationService({
      workspaceId: "workspace_01",
      store,
      sessions: { find: async () => structuredClone(budgeted) },
      execution: {
        find: async () => ({
          session: structuredClone(budgeted),
          environment: structuredClone(executionEnvironment),
          revision: 1,
        }),
      },
      stream: emptySessionEventStream,
      dispatch: silentEventDispatch,
      clock: { now: () => new Date("2026-08-26T05:00:00.000Z") },
      ids: {
        nextEventId: () => "event_msg",
        nextOutcomeId: () => "outcome_unused",
      },
    });
    const result = await service.sendSessionEvents({
      sessionId: "session_01",
      events: [{ type: "user.message", content: [{ type: "text", text: "hi" }] }],
    });
    expect(result).toMatchObject({
      type: "invalid_request",
      message: expect.stringContaining("budget_reached"),
    });
  });

  it("allows settle events while idle requires_action", async () => {
    const store = new MemorySessionEventStore();
    store.seed([
      {
        id: "c1",
        type: "agent.custom_tool_use",
        name: "tool",
        input: {},
        processedAt: "2026-08-26T04:00:01.000Z",
      } as SessionEventView,
      {
        id: "idle1",
        type: "session.status_idle",
        stopReason: { type: "requires_action", eventIds: ["c1"] },
        processedAt: "2026-08-26T04:00:02.000Z",
      } as SessionEventView,
    ]);
    const service = new SessionEventsApplicationService({
      workspaceId: "workspace_01",
      store,
      sessions: { find: async () => structuredClone(activeSession) },
      execution: {
        find: async () => ({
          session: structuredClone(activeSession),
          environment: structuredClone(executionEnvironment),
          revision: 1,
        }),
      },
      stream: emptySessionEventStream,
      dispatch: silentEventDispatch,
      clock: { now: () => new Date("2026-08-26T05:00:00.000Z") },
      ids: {
        nextEventId: () => "event_ctr",
        nextOutcomeId: () => "outcome_unused",
      },
    });
    const result = await service.sendSessionEvents({
      sessionId: "session_01",
      events: [{ type: "user.custom_tool_result", customToolUseId: "c1", content: [{ type: "text", text: "ok" }] }],
    });
    expect(result.type).toBe("accepted");
  });

});

// The compatibility guard must survive a status change between read and append.
it("rechecks the opt-in interrupt precondition after a CAS conflict without dispatching", async () => {
  let current = structuredClone(activeSession), revision = 7, appends = 0, dispatched = 0;
  const service = new SessionEventsApplicationService({
    workspaceId: "workspace_01",
    store: {
      list: async () => [],
      append: async () => {
        appends++;
        current.status = "idle";
        revision++;
        return { type: "revision_conflict", actualRevision: revision };
      },
    },
    sessions: { find: async () => structuredClone(current) },
    execution: { find: async () => ({ session: structuredClone(current), environment: executionEnvironment, revision }) },
    stream: emptySessionEventStream,
    dispatch: { sessionEventsAccepted: async () => { dispatched++; } },
    clock: { now: () => new Date("2026-11-05T00:00:00Z") },
    ids: { nextEventId: () => "interrupt_1", nextOutcomeId: () => "outcome_1" },
  });
  const result = await service.sendSessionEvents({ sessionId: current.id,
    events: [{ type: "user.interrupt" }], requireRunningInterrupt: true });
  expect(result).toMatchObject({ type: "invalid_request", reason: "failed_precondition" });
  expect(appends).toBe(1);
  expect(dispatched).toBe(0);
  current.status = "terminated";
  expect(await service.sendSessionEvents({ sessionId: current.id,
    events: [{ type: "user.interrupt" }], requireRunningInterrupt: true }))
    .toMatchObject({ type: "invalid_request", reason: "failed_precondition" });
  expect(appends).toBe(1);
});
