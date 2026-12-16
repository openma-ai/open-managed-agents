/**
 * Cloudflare `SessionDO` Per-Lane Execution Queue & Outbox Drain Port.
 *
 * Isolates D1 `SqlSessionExecutionStore` initialization, local fallback queue
 * persistence/promotion, coherent-turn steering intake, per-thread drain
 * scheduling, and `runSessionDoLaneExecution` behind `SessionDoLaneQueuePort`.
 */

import { nanoid } from "nanoid";
import type { HistoryStore } from "@open-managed-agents/agent-harness";
import type { EventLogRepo, QueueInputRow } from "@open-managed-agents/event-log";
import { encodeRuntimeSessionEvent } from "@open-managed-agents/managed-agents-adapters-runtime";
import {
  classifyTurnInput,
  executionContinuationEvents,
  isTurnCancellationError,
  openTurnMarker,
  runAgentTurn,
  sessionExecutionLeaseTtlMs,
  SessionExecutionHost,
  TurnAborted,
  type QueuedInputRecord,
  type RuntimeAdapter,
  type SessionExecutionRunResult,
  type TurnRuntimeAgent,
} from "@open-managed-agents/session-runtime";
import {
  takeQueuedSteeringInputs,
  type SessionExecution,
  type SessionExecutionFence,
} from "@open-managed-agents/session-runtime-contract/coordination";
import {
  ensureSessionExecutionCoordinatorSchema,
  SqlSessionExecutionStore,
} from "@open-managed-agents/session-runtime-sql/coordination";
import { buildCfTenantDbProvider } from "@open-managed-agents/services";
import {
  generateEventId,
  logWarn,
  type Env,
  type MonotonicClock,
  type SessionEvent,
  type SystemUserMessagePromotedEvent,
} from "@open-managed-agents/shared";
import { CfD1SqlClient } from "@open-managed-agents/sql-client/adapters/cf-d1";
import {
  tryOffloadToHostBrainQueue,
  type SessionDoBrainBridgeHost,
} from "../session-do-brain-bridge";
import type { SqliteHistory } from "../sqlite-history";
import { appendStaleTurnEvent, backfillStaleTurnEvents } from "../stale-turn-settlement";
import {
  ENQUEUE_WAKE_DELAY_MS,
  KEEP_ALIVE_INTERVAL_MS,
  sdoLog,
  type PendingToolCall,
  type SessionState,
} from "./types";

export interface SessionDoLaneQueuePort {
  readonly env: Env;
  readonly sql: SqlStorage;
  readonly state: SessionState;
  readonly rawState: SessionState | undefined;
  readonly processedClock: MonotonicClock;
  readonly executionOwnerId: string;
  readonly queue: EventLogRepo;
  readonly runtimeAdapter: RuntimeAdapter;
  executionStore: SqlSessionExecutionStore | null;
  executionStoreReady: Promise<void> | null;
  readonly draining: Set<string>;
  readonly brainOffloading: Set<string>;
  readonly dispatchedLanes: Set<string>;
  readonly recoveryDispatchedLanes: Set<string>;
  readonly recoveryRun: Promise<void> | null;
  readonly activeTurnIds: Set<string>;
  readonly executionActiveLanes: Set<string>;
  readonly executionFences: Map<string, SessionExecutionFence>;
  readonly executionParentLane: Map<string, string>;
  readonly broadcastedMessageIds: Set<string>;
  readonly reportedTurnErrors: WeakSet<Error>;
  readonly managedProjectionChain: Promise<void>;
  setState(next: SessionState): void;
  deriveStatus(): "idle" | "running" | "terminated";
  openHistory(): SqliteHistory;
  guardHistoryForExecution(history: HistoryStore, fence?: SessionExecutionFence): HistoryStore;
  getWebSockets(tag?: string): WebSocket[];
  schedule(when: Date | number | string, callback: string, payload?: unknown): Promise<{ id: string }>;
  multiplexAlarm(hint: { reason?: string; atMs?: number; backstop?: boolean }): Promise<void>;
  armLeaseWake(reason?: string): Promise<void>;
  brainBridgeHost(): SessionDoBrainBridgeHost;
  consumeAcceptedInputs(inputs: readonly { id: string }[], consumingExecutionId: string, processedAt: string): Promise<Set<string>>;
  stampEventForPending(event: SessionEvent): void;
  broadcastEvent(event: SessionEvent, explicitFence?: SessionExecutionFence): void;
  publishAgentsApiArtifacts(executionFence: SessionExecutionFence): Promise<void>;
  getPendingToolCalls(threadId?: string): PendingToolCall[];
  runAcceptedTurn(
    trigger: SessionEvent | null,
    batch: readonly SessionEvent[],
    history: HistoryStore,
    signal?: AbortSignal,
    fence?: SessionExecutionFence,
  ): Promise<{ holdQueuedOnLane?: boolean } | void>;
  describeError(err: unknown): string;
  terminate(reason: string): void;
  drainEventQueue(threadId?: string): Promise<void>;
  getExecutionStore(): Promise<SqlSessionExecutionStore | null>;
  admitQueueFallback(store: SqlSessionExecutionStore, threadId: string): Promise<boolean>;
  localQueuedInputs(): QueuedInputRecord[];
  queueProgressToken(inputs: readonly QueuedInputRecord[]): string;
  resetQueueDrainBackoff(): void;
  recordQueueDrainNoProgress(context: { queued: number; blocked: number; running: number }): void;
}

export async function getSessionDoExecutionStore(
  port: SessionDoLaneQueuePort,
): Promise<SqlSessionExecutionStore | null> {
  if (!port.env.MAIN_DB || !port.state.tenant_id || !port.state.session_id) return null;
  if (port.executionStore === null) {
    const db = await buildCfTenantDbProvider(port.env).resolve(port.state.tenant_id);
    port.executionStore = new SqlSessionExecutionStore(new CfD1SqlClient(db), {
      recoveryScope: { workspaceId: port.state.tenant_id, sessionId: port.state.session_id },
    });
    port.executionStoreReady = ensureSessionExecutionCoordinatorSchema(
      new CfD1SqlClient(db),
    );
  }
  await port.executionStoreReady;
  return port.executionStore;
}

export function resolveSessionDoExecutionFenceForEvent(
  port: Pick<SessionDoLaneQueuePort, "executionFences" | "executionParentLane">,
  event: SessionEvent,
): SessionExecutionFence | undefined {
  let lane = (event as unknown as { session_thread_id?: string }).session_thread_id
    ?? "sthr_primary";
  for (let depth = 0; depth < 8; depth += 1) {
    const fence = port.executionFences.get(lane);
    if (fence !== undefined) return fence;
    const parent = port.executionParentLane.get(lane);
    if (parent === undefined) break;
    lane = parent;
  }
  return undefined;
}

export function findSessionDoQueueRowForEvent(
  port: Pick<SessionDoLaneQueuePort, "sql">,
  eventId: string,
): QueueInputRow | null {
  if (!eventId) return null;
  for (const row of port.sql.exec(
    `SELECT seq, ts, enqueued_at, session_thread_id, type, data, cancelled_at,
            json_extract(data, '$.id') AS event_id
       FROM events
      WHERE json_extract(data, '$.id') = ?
        AND processed_at IS NULL AND cancelled_at IS NULL
      ORDER BY seq ASC LIMIT 1`,
    eventId,
  )) {
    return {
      seq: row.seq as number,
      enqueued_at: (row.enqueued_at as number | null) ??
        ((row.ts as number | null) ?? 0) * 1000,
      session_thread_id: row.session_thread_id as string,
      type: row.type as string,
      event_id: (row.event_id as string | null) ?? "",
      data: row.data as string,
      cancelled_at: (row.cancelled_at as number | null) ?? null,
    };
  }
  return null;
}

export function localSessionDoEventExists(
  port: Pick<SessionDoLaneQueuePort, "sql">,
  eventId: string,
): boolean {
  if (!eventId) return false;
  for (const row of port.sql.exec(
    `SELECT 1 AS present FROM events
      WHERE json_extract(data, '$.id') = ? LIMIT 1`,
    eventId,
  )) {
    return row.present === 1;
  }
  return false;
}

export function enqueueSessionDoQueueInputIfNew(
  port: SessionDoLaneQueuePort,
  event: SessionEvent,
): boolean {
  const e = event as SessionEvent & { id?: string };
  if (!e.id) e.id = `sevt_${generateEventId()}`;
  if (localSessionDoEventExists(port, e.id)) return false;
  const enqueued = port.queue.enqueueQueueInput(event);
  if (enqueued) {
    port.resetQueueDrainBackoff();
    sdoLog("queue.enqueue", {
      session_id: port.rawState?.session_id,
      thread_id: (event as { session_thread_id?: string }).session_thread_id ?? "sthr_primary",
      event_id: e.id,
      event_type: event.type,
    });
    void port.multiplexAlarm({
      reason: "queue_enqueued",
      atMs: port.processedClock.nowMs() + ENQUEUE_WAKE_DELAY_MS,
    });
  }
  return enqueued;
}

function executionInputFromWire(event: SessionEvent): unknown {
  const camelize = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(camelize);
    if (typeof value !== "object" || value === null) return value;
    return Object.fromEntries(
      Object.entries(value).map(([key, child]) => [
        key.replace(/_([a-z])/gu, (_match, letter: string) => letter.toUpperCase()),
        camelize(child),
      ]),
    );
  };
  return camelize(event);
}

export function setSessionDoExhaustedAt(
  port: Pick<SessionDoLaneQueuePort, "state" | "setState">,
  threadId: string,
  at: number | undefined,
): void {
  const next = { ...(port.state.exhausted_at_by_lane ?? {}) };
  if (at === undefined) delete next[threadId]; else next[threadId] = at;
  port.setState({ ...port.state, exhausted_at_by_lane: next });
}

export async function admitSessionDoQueueFallback(
  port: SessionDoLaneQueuePort,
  store: SqlSessionExecutionStore,
  threadId: string,
): Promise<boolean> {
  const exhaustedAt = port.state.exhausted_at_by_lane?.[threadId];
  for (const row of port.queue.listQueue(threadId)) {
    let event: SessionEvent;
    try {
      event = JSON.parse(row.data) as SessionEvent;
    } catch {
      port.queue.cancelQueueByEventId(row.event_id, Date.now());
      continue;
    }
    const id = (event as unknown as { id?: string }).id ?? row.event_id;
    if (await store.find({ workspaceId: port.state.tenant_id!, executionId: id }) !== null) continue;
    const admitted = await store.admit({
      execution: {
        id,
        workspaceId: port.state.tenant_id!,
        sessionId: port.state.session_id!,
        laneId: threadId,
        admittedAt:
          (event as unknown as { processed_at?: string }).processed_at ??
          new Date().toISOString(),
        events: [executionInputFromWire(event) as never],
      },
    });
    if (admitted.type === "conflict") {
      throw new Error(`Session Execution ${id} conflicts with an existing admission`);
    }
    if (exhaustedAt !== undefined && row.enqueued_at <= exhaustedAt) {
      await store.markHeldAfterExhausted({
        workspaceId: port.state.tenant_id!,
        sessionId: port.state.session_id!,
        executionId: id,
        heldAt: new Date(exhaustedAt),
      });
      continue;
    }
    return true;
  }
  return false;
}

export function ensureSessionDoLocalQueueInput(
  port: SessionDoLaneQueuePort,
  event: SessionEvent,
): QueueInputRow | null {
  if (
    event.type !== "user.message" &&
    event.type !== "user.tool_confirmation" &&
    event.type !== "user.custom_tool_result" &&
    event.type !== "user.tool_result"
  ) return null;
  const eventId = (event as unknown as { id?: string }).id ?? "";
  const existing = findSessionDoQueueRowForEvent(port, eventId);
  if (existing !== null) return existing;
  if (localSessionDoEventExists(port, eventId)) return null;
  if (event.type === "user.custom_tool_result" || event.type === "user.tool_result") {
    const e = event as SessionEvent & { id?: string; processed_at?: string };
    if (!e.id) e.id = `sevt_${generateEventId()}`;
    if (!e.processed_at) e.processed_at = port.processedClock.nowIso();
  } else {
    port.stampEventForPending(event);
  }
  port.queue.enqueueQueueInput(event);
  port.resetQueueDrainBackoff();
  sdoLog("queue.enqueue", {
    session_id: port.rawState?.session_id,
    thread_id: (event as { session_thread_id?: string }).session_thread_id ?? "sthr_primary",
    event_id: (event as { id?: string }).id ?? eventId,
    event_type: event.type,
  });
  void port.multiplexAlarm({
    reason: "queue_enqueued",
    atMs: port.processedClock.nowMs() + ENQUEUE_WAKE_DELAY_MS,
  });
  return findSessionDoQueueRowForEvent(port, eventId);
}

export function promoteSessionDoQueueRow(
  port: SessionDoLaneQueuePort,
  row: QueueInputRow,
  alreadyBroadcast = false,
): SessionEvent {
  const nowMs = port.processedClock.nowMs();
  const nowIso = new Date(nowMs).toISOString();
  const event = JSON.parse(row.data) as SessionEvent & { processed_at?: string };
  const stamp =
    (event.type === "user.custom_tool_result" || event.type === "user.tool_result") && typeof event.processed_at === "string"
      ? event.processed_at
      : nowIso;
  const stampMs = Date.parse(stamp);
  event.processed_at = stamp;
  port.queue.stampProcessed(row.seq, Number.isFinite(stampMs) ? stampMs : nowMs);
  sdoLog("queue.stamp", {
    session_id: port.rawState?.session_id,
    thread_id: row.session_thread_id,
    event_id: row.event_id,
    seq: row.seq,
    processed_at: stamp,
  });
  if (!alreadyBroadcast) port.broadcastEvent(event);
  port.broadcastEvent({
    type: "system.user_message_promoted",
    event_id: row.event_id,
    pending_seq: row.seq,
    seq: row.seq,
    processed_at: stamp,
    session_thread_id: row.session_thread_id,
  } as SystemUserMessagePromotedEvent);
  return event;
}

export async function takeSessionDoSteeringInputs(
  port: SessionDoLaneQueuePort,
  threadId: string,
): Promise<SessionEvent[]> {
  const store = await port.getExecutionStore();
  const fence = port.executionFences.get(threadId);
  const stamp = port.processedClock.nowIso();
  if (store !== null && !fence) return [];
  const inputs = store !== null
    ? await takeQueuedSteeringInputs(store, {
      workspaceId: port.state.tenant_id!,
      sessionId: port.state.session_id!,
      laneId: threadId,
      steeredAt: stamp,
      consumer: fence!,
    })
    : port.queue.listQueue(threadId).filter((row) => row.type === "user.message").map((row) => ({ id: row.event_id }));
  const out: SessionEvent[] = [];
  if (!inputs.length) return out;
  for (const input of inputs) {
    port.broadcastEvent({
      type: "system.user_message_steered",
      event_id: input.id,
      session_thread_id: threadId,
      steered_at: Date.parse(stamp),
    } as unknown as SessionEvent);
  }
  const broadcastIds = await port.consumeAcceptedInputs(inputs, fence?.executionId ?? inputs[0]!.id, stamp);
  for (const input of inputs) {
    const row = findSessionDoQueueRowForEvent(port, input.id);
    if (row) out.push(promoteSessionDoQueueRow(port, row, broadcastIds.has(row.event_id)));
    else if ("type" in input) out.push(encodeRuntimeSessionEvent(input as never) as SessionEvent);
  }
  return out;
}

export async function dispatchSessionDoEventQueue(
  port: SessionDoLaneQueuePort,
  threadId = "sthr_primary",
): Promise<void> {
  if (port.dispatchedLanes.has(threadId) || port.draining.has(threadId) || port.brainOffloading.has(threadId)) return;
  if (port.recoveryRun && port.recoveryDispatchedLanes.has(threadId)) return;
  if (port.env.HOST_BRAIN_QUEUE) {
    port.brainOffloading.add(threadId);
    try {
      if (await tryOffloadToHostBrainQueue(port.brainBridgeHost(), threadId)) return;
    } finally {
      port.brainOffloading.delete(threadId);
    }
    if (port.dispatchedLanes.has(threadId) || port.draining.has(threadId)) return;
  }
  if (port.recoveryRun) port.recoveryDispatchedLanes.add(threadId);

  port.dispatchedLanes.add(threadId);
  try {
    const safety = await port.schedule(5, "recoverEventQueue");
    void Promise.resolve().then(async () => {
      const before = port.queueProgressToken(port.localQueuedInputs());
      await port.drainEventQueue(threadId);
      const after = port.queueProgressToken(port.localQueuedInputs());
      if (before !== after) port.resetQueueDrainBackoff();
      else port.recordQueueDrainNoProgress({ queued: port.queue.listQueue(threadId).length, blocked: 0, running: 0 });
    })
      .catch((error) => {
        port.recordQueueDrainNoProgress({ queued: port.queue.listQueue(threadId).length, blocked: 0, running: 0 });
        console.error("[session_do] detached lane failed", { threadId, error });
      })
      .finally(async () => {
        port.dispatchedLanes.delete(threadId);
        port.sql.exec("DELETE FROM cf_agents_schedules WHERE id = ?", safety.id);
        try { await port.multiplexAlarm({ reason: "lane_settled" }); }
        catch (error) { console.error("[session_do] settlement wake failed", error); }
      });
  } catch (error) {
    port.dispatchedLanes.delete(threadId);
    throw error;
  }
}

export async function drainSessionDoEventQueue(
  port: SessionDoLaneQueuePort,
  threadId: string = "sthr_primary",
): Promise<void> {
  if (port.draining.has(threadId)) return;
  if (port.deriveStatus() === "terminated") return;
  port.draining.add(threadId);

  try {
    const history = port.openHistory();
    const executionStore = await port.getExecutionStore();

    if (executionStore !== null) {
      // Once runSessionDoLaneExecution finishes and removes its fence, the
      // host's final pre-settle renewNow() must not re-insert that finished
      // attempt back into port.executionFences.
      let finishedAttemptId: string | null = null;
      const host = new SessionExecutionHost({
        store: executionStore,
        scope: {
          workspaceId: port.state.tenant_id!,
          sessionId: port.state.session_id!,
          laneId: threadId,
        },
        ownerId: port.executionOwnerId,
        clock: { now: () => new Date() },
        ids: { nextAttemptId: () => `attempt_${nanoid()}` },
        leaseTtlMs: sessionExecutionLeaseTtlMs(port.env.OMA_SESSION_EXECUTION_LEASE_TTL_MS),
        heartbeatIntervalMs: Math.floor(sessionExecutionLeaseTtlMs(port.env.OMA_SESSION_EXECUTION_LEASE_TTL_MS) / 3),
        onFenceChanged: (fence) => {
          if (fence.attemptId === finishedAttemptId) return;
          const previous = port.executionFences.get(threadId);
          port.executionFences.set(threadId, fence);
          if (previous?.attemptId !== fence.attemptId) {
            sdoLog("lease.claim", {
              session_id: port.state.session_id,
              lane_id: threadId,
              execution_id: fence.executionId,
              attempt_id: fence.attemptId,
              generation: fence.generation,
              lease_expires_at: fence.expiresAt,
            });
          }
          void port.multiplexAlarm({
            reason: "lease_fence",
            atMs: Date.now() + KEEP_ALIVE_INTERVAL_MS,
          });
        },
      });
      port.executionActiveLanes.add(threadId);
      await port.armLeaseWake();
      try {
        await host.drainLane({
          beforeClaim: () => {
            port.broadcastedMessageIds.clear();
            return port.getPendingToolCalls(threadId).length > 0;
          },
          run: async (execution, fence, signal) => {
            if (finishedAttemptId === fence.attemptId) finishedAttemptId = null;
            try {
              return await runSessionDoLaneExecution(port, threadId, history, execution, fence, signal);
            } finally {
              finishedAttemptId = fence.attemptId;
            }
          },
          admitUnclaimed: () => port.admitQueueFallback(executionStore, threadId),
          failed: (error) => {
            if (port.reportedTurnErrors.has(error) || isTurnCancellationError(error)) return;
            const errorEvent: SessionEvent = { type: "session.error", error: error.message };
            history.append(errorEvent);
            port.broadcastEvent(errorEvent);
          },
          lost: (execution) => { console.warn(`[drain] execution ${execution.id} lost its lease`); },
        });
      } finally {
        port.executionActiveLanes.delete(threadId);
        port.executionFences.delete(threadId);
      }
      return;
    }

    while (true) {
      const row = port.queue.peekQueueInput(threadId);
      if (!row) break;

      port.broadcastedMessageIds.clear();

      sdoLog("queue.drain", {
        session_id: port.state.session_id,
        thread_id: threadId,
        source: "local_queue",
        event_id: row.event_id,
      });
      sdoLog("queue.claim", {
        session_id: port.state.session_id,
        thread_id: threadId,
        source: "local_queue",
        event_id: row.event_id,
      });
      const broadcastIds = await port.consumeAcceptedInputs([{ id: row.event_id }], row.event_id, port.processedClock.nowIso());
      const event = promoteSessionDoQueueRow(port, row, broadcastIds.has(row.event_id));

      const turnName = `turn:${row.seq}`;
      sdoLog("turn.begin", {
        session_id: port.state.session_id,
        thread_id: threadId,
        turn_id: turnName,
        source: "local_queue",
        event_id: row.event_id,
        event_type: event.type,
      });
      let localTurnReason = "completed";
      try {
        await runAgentTurn(
          getSessionDoTurnRuntimeAdapter(port),
          turnName,
          async () => { await port.runAcceptedTurn(event, [event], history); },
          {},
        );
      } catch (err) {
        if (err instanceof TurnAborted) {
          console.warn(`[drain] turn ${turnName} aborted: ${err.cause.kind}`);
        }
        const isUserInterrupt =
          err instanceof TurnAborted && err.cause.kind === "user_aborted";
        localTurnReason = isUserInterrupt ? "user_aborted" : "error";
        if (!isUserInterrupt) {
          const errorMsg = port.describeError(err);
          const errorEvent: SessionEvent = { type: "session.error", error: errorMsg };
          history.append(errorEvent);
          port.broadcastEvent(errorEvent);
        }

        if (
          err instanceof TurnAborted &&
          err.cause.kind === "model_error" &&
          (err.cause.status === 402 || err.cause.status === 403)
        ) {
          port.terminate("payment_required");
        }
        if (isUserInterrupt) continue;
        break;
      } finally {
        sdoLog("turn.end", {
          session_id: port.state.session_id,
          thread_id: threadId,
          turn_id: turnName,
          source: "local_queue",
          reason: localTurnReason,
        });
      }
    }
  } finally {
    port.draining.delete(threadId);
  }
}

/** One claimed execution on a lane: its turn marker, the inputs it carries,
 * and the commit barrier before the host settles it. */
export async function runSessionDoLaneExecution(
  port: SessionDoLaneQueuePort,
  threadId: string,
  history: HistoryStore,
  execution: SessionExecution,
  fence: SessionExecutionFence,
  signal: AbortSignal,
): Promise<SessionExecutionRunResult> {
  port.executionFences.set(threadId, fence);
  const executionHistory = port.guardHistoryForExecution(history, fence);
  let holdQueuedOnLane = false;
  let turnFailed = false;
  const executionEventIds = execution.events
    .map((e) => (e as { id?: string }).id)
    .filter((id): id is string => typeof id === "string");
  sdoLog("queue.drain", {
    session_id: port.state.session_id,
    thread_id: threadId,
    source: "outbox",
    execution_id: execution.id,
    event_ids: executionEventIds,
  });
  sdoLog("queue.claim", {
    session_id: port.state.session_id,
    thread_id: threadId,
    execution_id: execution.id,
    event_ids: executionEventIds,
  });
  const turnId = `turn_${nanoid()}`;
  const turnMarker = await openTurnMarker(port.runtimeAdapter, port.state.session_id, turnId, {
    began: (id) => { port.activeTurnIds.add(id); },
    ended: (id) => { port.activeTurnIds.delete(id); },
  });
  sdoLog("turn.begin", {
    session_id: port.state.session_id,
    thread_id: threadId,
    turn_id: turnId,
    execution_id: execution.id,
    d1_marked: turnMarker.marked,
  });
  await port.armLeaseWake("turn_start");
  {
    const at = port.state.exhausted_at_by_lane?.[threadId];
    if (at !== undefined && !port.queue.listQueue(threadId).some((r) =>
      r.enqueued_at <= at && !execution.events.some((e) => (e as { id?: string }).id === r.event_id))) {
      setSessionDoExhaustedAt(port, threadId, undefined);
    }
  }
  try {
    await backfillStaleTurnEvents({ binding: port.env.MAIN_MCP, workspaceId: port.state.tenant_id, sessionId: port.state.session_id, history: port.openHistory(), sockets: () => port.getWebSockets() });
    for (const event of executionContinuationEvents(history.getEvents() as never, { executionId: execution.id, attempt: execution.attemptCount, laneId: threadId })) {
      executionHistory.append(event as never);
      port.broadcastEvent(event as never);
    }
    const broadcastIds = await port.consumeAcceptedInputs(execution.events, execution.id, port.processedClock.nowIso());
    const turnInput = classifyTurnInput(execution.events);
    if (turnInput.type === "run") {
      const batch: SessionEvent[] = [];
      for (const rawEvent of execution.events) {
        if (rawEvent.type === "system.message" || rawEvent.type === "session.updated") continue;
        const event = encodeRuntimeSessionEvent(rawEvent as never) as SessionEvent;
        const localQueued = ensureSessionDoLocalQueueInput(port, event);
        if (localQueued !== null) promoteSessionDoQueueRow(port, localQueued, broadcastIds.has(localQueued.event_id));
        batch.push(event);
      }
      const trigger = turnInput.trigger.type === "session.updated" ? null : batch.at(-1) ?? null;
      const turn = await port.runAcceptedTurn(trigger, batch, executionHistory, signal, fence);
      if (turn?.holdQueuedOnLane) {
        holdQueuedOnLane = true;
        setSessionDoExhaustedAt(port, threadId, Date.now());
      }
    }
    await port.managedProjectionChain;
    if (threadId === "sthr_primary" && !signal.aborted) {
      try { await port.publishAgentsApiArtifacts(fence); }
      catch {
        const recorded = await appendStaleTurnEvent({
          binding: port.env.MAIN_MCP,
          workspaceId: port.state.tenant_id,
          sessionId: port.state.session_id,
          append: (event) => executionHistory.append(event),
          sockets: () => port.getWebSockets("chunks"),
        }, {
          type: "session.warning",
          source: "agents_api.artifact_publication",
          message: "The derived Agents API Files publication failed. This does not establish loss of the underlying managed output bytes.",
        }, fence);
        logWarn({
          op: "session_do.openai_agents.artifact_publication_failed",
          session_id: port.state.session_id,
          execution_id: fence.executionId,
          warning_recorded: recorded,
        }, "Derived artifact publication failed");
      }
    }
    signal.throwIfAborted();
    return holdQueuedOnLane ? { holdQueuedOnLane: true } : undefined;
  } catch (err) {
    turnFailed = true;
    await port.managedProjectionChain;
    if ((err as { holdQueuedOnLane?: boolean }).holdQueuedOnLane) setSessionDoExhaustedAt(port, threadId, Date.now());
    throw err;
  } finally {
    const currentFence = port.executionFences.get(threadId);
    if (
      currentFence?.executionId === fence.executionId &&
      currentFence.attemptId === fence.attemptId
    ) {
      port.executionFences.delete(threadId);
    }
    const endTurnOk = await turnMarker.end();
    sdoLog("turn.end", {
      session_id: port.state.session_id,
      thread_id: threadId,
      turn_id: turnId,
      execution_id: execution.id,
      reason: signal.aborted
        ? "aborted"
        : turnFailed
          ? "error"
          : holdQueuedOnLane
            ? "held"
            : "completed",
      d1_marked: turnMarker.marked,
      end_turn_ok: endTurnOk,
    });
  }
}

export function getSessionDoTurnRuntimeAdapter(
  port: Pick<SessionDoLaneQueuePort, "runtimeAdapter" | "state">,
): TurnRuntimeAgent {
  return {
    adapter: port.runtimeAdapter,
    sessionId: port.state.session_id,
  };
}
