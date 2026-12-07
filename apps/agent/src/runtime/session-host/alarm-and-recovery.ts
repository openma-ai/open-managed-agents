/**
 * Cloudflare `SessionDO` Alarm Multiplexer, Lease Recovery, Stale-Turn Settlement & Work Lease Port.
 *
 * Isolates DO alarm multiplexing (`_multiplexAlarm`), recovery sweeps/renewals,
 * Work-provider lease maintenance, stale-turn cleanup, and `alarm()` dispatch
 * behind `SessionDoAlarmRecoveryPort`.
 */

import type { EventLogRepo, StreamRepo } from "@open-managed-agents/event-log";
import { buildCfTenantDbProvider } from "@open-managed-agents/services";
import {
  decideExpiredExecution,
  decideLeaseRenewal,
  decideRecoveryFromCanonicalStream,
  evaluateCoordinationPolicy,
  finalizeStaleTurns,
  sessionExecutionLeaseTtlMs,
  type ActiveTurnRecord,
  type CanonicalTurnEvidence,
  type CoordinationAction,
  type ExecutionLeaseRecord,
  type QueuedInputRecord,
  type RuntimeAdapter,
  type ScheduleWakeRecord,
  type StaleToolUse,
} from "@open-managed-agents/session-runtime";
import type { SessionExecution, SessionExecutionFence } from "@open-managed-agents/session-runtime-contract/coordination";
import { UNKNOWN_TOOL_RESULT_TEXT } from "@open-managed-agents/session-runtime-contract/history";
import type { SettleOnlyReason } from "@open-managed-agents/session-runtime-contract/settle-events";
import type { SqlSessionExecutionStore } from "@open-managed-agents/session-runtime-sql/coordination";
import { logWarn, type Env, type MonotonicClock, type SessionEvent } from "@open-managed-agents/shared";
import { CfD1SqlClient } from "@open-managed-agents/sql-client/adapters/cf-d1";
import { waitForAlarmMaintenance } from "../alarm-maintenance";
import { recoverCfWorkLease, type CfWorkLeaseScope } from "../cf-work-lease-recovery";
import type { CfE2BWorkLease } from "../cf-work-provider-lease";
import { recoverInterruptedState as runRecovery } from "../recovery";
import {
  hasActiveRemoteBrainLease,
  isRemoteBrainTurnActive,
  reconcileRemoteBrainLeasesWithExecutions,
} from "../session-do-brain-bridge";
import type { SqliteHistory } from "../sqlite-history";
import { appendStaleTurnEvent, backfillStaleTurnEvents } from "../stale-turn-settlement";
import type { SessionToolDispatchController } from "../tool-dispatch-worker";
import {
  BLOCKED_QUEUE_SAFETY_WAKE_MS,
  HUNG_SCHEDULE_TIMEOUT_SECONDS,
  KEEP_ALIVE_INTERVAL_MS,
  QUEUE_DRAIN_BACKOFF_BASE_MS,
  QUEUE_DRAIN_BACKOFF_MAX_MS,
  QUEUE_WAKE_DELAY_MS,
  RECOVERY_BACKOFF_BASE_MS,
  RECOVERY_BACKOFF_MAX_MS,
  nextCronFireSeconds,
  sdoLog,
  type PendingToolCall,
  type SessionState,
} from "./types";

export interface SessionDoAlarmRecoveryPort {
  readonly env: Env;
  readonly storage: DurableObjectStorage;
  readonly sql: SqlStorage;
  readonly doIdString: string;
  readonly state: SessionState;
  readonly rawState: SessionState | undefined;
  readonly processedClock: MonotonicClock;
  readonly instanceStartedAt: number;
  readonly queue: EventLogRepo;
  readonly hasQueue: boolean;
  readonly streams: StreamRepo | null;
  readonly runtimeAdapter: RuntimeAdapter;
  readonly cfWorkLease: CfE2BWorkLease;
  cfWorkLeaseRecovered: boolean;
  readonly maintenanceRuns: Map<string, Promise<void>>;
  readonly dispatchedLanes: Set<string>;
  readonly recoveryDispatchedLanes: Set<string>;
  readonly draining: Set<string>;
  readonly activeTurnIds: Set<string>;
  readonly executionActiveLanes: Set<string>;
  readonly executionFences: Map<string, SessionExecutionFence>;
  readonly recoveryPromise: Promise<void> | null;
  finalizePromise: Promise<void> | null;
  recoveryRun: Promise<void> | null;
  recoveryFailures: number;
  recoveryRetryAtMs: number | null;
  queueDrainFailures: number;
  queueDrainRetryAtMs: number | null;
  toolWorkerNextWakeAtMs: number | null;
  readonly toolDispatchController: SessionToolDispatchController | undefined;
  initializeSessionState(): void;
  setState(next: SessionState): void;
  ensureSchema(): void;
  openHistory(): SqliteHistory;
  getWebSockets(tag?: string): WebSocket[];
  ensureToolDispatchController(): SessionToolDispatchController;
  getExecutionStore(): Promise<SqlSessionExecutionStore | null>;
  getPendingToolCalls(threadId?: string): PendingToolCall[];
  laneSettleOnlyReason(threadId: string): SettleOnlyReason | null;
  getSchedules(): Array<{
    id: string;
    callback: string;
    payload: unknown;
    type: string;
    time: number;
    cron?: string;
  }>;
  cancelSchedule(id: string): Promise<boolean>;
  nextScheduleWakeMs(nowMs: number): number | null;
  getScheduleCallback(callbackName: string): ((payload: unknown, row: unknown) => unknown) | undefined;
  dispatchEventQueue(threadId?: string): Promise<void>;
  broadcastEvent(event: SessionEvent, explicitFence?: SessionExecutionFence): void;
  finalizeStaleTurns(): Promise<void>;
  runRecovery(reason: "cold_start" | "alarm"): Promise<void>;
  sweepExpiredLeases(nowMs: number): Promise<void>;
  applyPolicyLeaseRenewals(nowMs: number): Promise<void>;
}

const DURABLE_TURN_OUTPUT_TYPES: ReadonlySet<string> = new Set([
  "agent.message",
  "agent.thinking",
  "agent.tool_use",
  "agent.tool_result",
  "agent.custom_tool_use",
  "agent.mcp_tool_use",
  "agent.mcp_tool_result",
  "session.error",
  "session.outcome_evaluated",
]);

async function cancelMaintainCfWorkLeaseSchedules(port: SessionDoAlarmRecoveryPort): Promise<void> {
  for (const schedule of port.getSchedules()) {
    if (schedule.callback === "maintainCfWorkLease") {
      await port.cancelSchedule(schedule.id);
    }
  }
}

/** Existing durable schedules provide routing/retry, not ownership. A failed
 * or unresolved provider RPC leaves this interval intact. No request timer. */
export async function maintainSessionDoCfWorkLease(
  port: SessionDoAlarmRecoveryPort,
  scope: CfWorkLeaseScope,
): Promise<void> {
  if (port.env.SANDBOX_ADAPTER !== "e2b") return;
  if (port.env.SESSION_DO?.idFromName(JSON.stringify([scope.workspaceId, scope.sessionId])).toString() !== port.doIdString) {
    throw new Error("Work lease maintenance scope mismatch");
  }
  if (port.cfWorkLease.active) {
    await port.cfWorkLease.maintain();
    if (port.cfWorkLease.active) return;
  } else {
    const sql = new CfD1SqlClient(await buildCfTenantDbProvider(port.env).resolve(scope.workspaceId));
    port.cfWorkLeaseRecovered = true;
    await recoverCfWorkLease({ sql, storage: port.storage, scope, env: port.env, lease: port.cfWorkLease });
    if (port.cfWorkLease.active) {
      await port.cfWorkLease.maintain();
      if (!port.cfWorkLease.active) {
        await cancelMaintainCfWorkLeaseSchedules(port);
      }
    }
    // A pre-launch wake may race a pending native start. Do not delete it
    // merely because there is no local target or sandbox record yet.
    return;
  }
  await cancelMaintainCfWorkLeaseSchedules(port);
}

export async function runSessionDoAlarmMaintenance(
  port: SessionDoAlarmRecoveryPort,
  key: string,
  work: () => Promise<void>,
  onError?: (error: unknown) => Promise<void>,
): Promise<void> {
  let run = port.maintenanceRuns.get(key);
  if (!run) {
    run = Promise.resolve().then(work).catch(async (error) => {
      if (onError) await onError(error);
      else console.error("[session_do] alarm maintenance failed", { key, error });
    }).finally(() => {
      port.maintenanceRuns.delete(key);
    });
    port.maintenanceRuns.set(key, run);
  }
  try {
    await waitForAlarmMaintenance(run);
  } catch (error) {
    console.warn("[session_do] alarm maintenance still pending", { key, error });
  }
}

export async function runSessionDoRecovery(
  port: SessionDoAlarmRecoveryPort,
  reason: "cold_start" | "alarm",
): Promise<void> {
  if (port.recoveryRun !== null) return port.recoveryRun;
  // Set the single-flight slot BEFORE the body runs: runSessionDoRecoveryInner may
  // cold-start ensureSchema(), which fires `void runSessionDoRecovery("cold_start")`
  // synchronously. Without this gate that nested call would start a second
  // pass and both would sweep the same execution.
  let release!: () => void;
  const start = new Promise<void>((resolve) => { release = resolve; });
  const run = start
    .then(() => runSessionDoRecoveryInner(port, reason))
    .catch((err) => recordSessionDoRecoveryFailure(port, reason, err))
    .finally(() => {
      if (port.recoveryRun === run) port.recoveryRun = null;
    });
  port.recoveryRun = run;
  release();
  return run;
}

async function recordSessionDoRecoveryFailure(
  port: SessionDoAlarmRecoveryPort,
  reason: string,
  err: unknown,
): Promise<void> {
  port.recoveryFailures += 1;
  const backoffMs = Math.min(
    RECOVERY_BACKOFF_BASE_MS * 2 ** (port.recoveryFailures - 1),
    RECOVERY_BACKOFF_MAX_MS,
  );
  port.recoveryRetryAtMs = port.processedClock.nowMs() + backoffMs;
  sdoLog("recovery.failed", {
    session_id: port.rawState?.session_id,
    reason,
    attempt: port.recoveryFailures,
    backoff_ms: backoffMs,
    retry_at_ms: port.recoveryRetryAtMs,
    error: err instanceof Error ? err.message : String(err),
  });
  // Retain the wake through the single alarm slot. Never rethrow into
  // the request/alarm caller: the next wake retries the same hook.
  try {
    await runSessionDoAlarmMaintenance(port, "recovery_retry", () => multiplexSessionDoAlarm(port, {
      reason: "recovery_retry",
      atMs: port.recoveryRetryAtMs ?? undefined,
    }));
  } catch { /* the persisted schedule/lease wake still covers us */ }
}

async function runSessionDoRecoveryInner(
  port: SessionDoAlarmRecoveryPort,
  reason: "cold_start" | "alarm",
): Promise<void> {
  port.recoveryDispatchedLanes.clear();
  const nowMs = port.processedClock.nowMs();
  if (port.recoveryRetryAtMs !== null && nowMs < port.recoveryRetryAtMs) {
    sdoLog("recovery.held", {
      session_id: port.rawState?.session_id,
      reason,
      retry_at_ms: port.recoveryRetryAtMs,
    });
    await runSessionDoAlarmMaintenance(port, "recovery_rearm", () => multiplexSessionDoAlarm(port, { reason: "recovery_backoff" }));
    return;
  }
  // alarm() can reach here before any fetch() warmed the in-memory schema.
  port.ensureSchema();
  await multiplexSessionDoAlarm(port, { reason: "recovery_start", backstop: true });
  const inFlightFinalize = port.finalizePromise;
  sdoLog("recovery.start", {
    session_id: port.rawState?.session_id,
    reason,
  });
  const failures = port.recoveryFailures;
  const phase = (key: string, work: () => Promise<void>) =>
    runSessionDoAlarmMaintenance(port, key, work, (err) => recordSessionDoRecoveryFailure(port, reason, err));
  await phase("recovery_sweep", async () => {
    if (port.recoveryPromise) {
      try { await port.recoveryPromise; }
      catch (err) { console.warn(`[recovery] cold-start stream scan failed:`, err); }
    }
    await port.sweepExpiredLeases(nowMs);
    if (port.rawState?.remote_brain_leases) {
      try {
        const active = await listSessionDoExecutionLeaseRecords(port);
        const reconciled = reconcileRemoteBrainLeasesWithExecutions(
          port.rawState.remote_brain_leases,
          active,
        );
        if (reconciled !== port.rawState.remote_brain_leases) {
          port.setState({ ...port.state, remote_brain_leases: reconciled });
        }
      } catch {
        // Leave leases untouched if D1 lookup transiently failed; next pass retries.
      }
    }
  });
  if (reason === "cold_start") {
    for (const schedule of port.getSchedules()) {
      if (schedule.callback === "maintainCfWorkLease" && !port.cfWorkLease.active) {
        await phase(`schedule:${schedule.id}`, () => maintainSessionDoCfWorkLease(port, schedule.payload as CfWorkLeaseScope));
      }
    }
  }
  await phase("recovery_renew", () => port.applyPolicyLeaseRenewals(nowMs));
  await phase("recovery_finalize", () => inFlightFinalize ?? port.finalizeStaleTurns());
  await phase("recovery_tool_dispatch", async () => {
    port.toolWorkerNextWakeAtMs = (await port.ensureToolDispatchController().recoverSession()).nextWakeAtMs;
  });
  await recoverSessionDoExecutionQueue(port);
  if (port.recoveryFailures === failures && !["recovery_sweep", "recovery_renew", "recovery_finalize", "recovery_tool_dispatch"].some((key) => port.maintenanceRuns.has(key))) {
    port.recoveryFailures = 0;
    port.recoveryRetryAtMs = null;
  }
  sdoLog("recovery.done", {
    session_id: port.rawState?.session_id,
    reason,
  });
  await runSessionDoAlarmMaintenance(port, "recovery_rearm", () => multiplexSessionDoAlarm(port, { reason: `recovery_${reason}` }));
}

export async function multiplexSessionDoAlarm(
  port: SessionDoAlarmRecoveryPort,
  hint: { reason?: string; atMs?: number; backstop?: boolean } = {},
): Promise<void> {
  try {
    const nowMs = port.processedClock.nowMs();
    if (hint.backstop) {
      const current = await port.storage.getAlarm();
      await port.storage.setAlarm(Math.min(current ?? Infinity, nowMs + KEEP_ALIVE_INTERVAL_MS));
      return; // Storage-only heartbeat before any failable external maintenance.
    }
    let executions: ExecutionLeaseRecord[] = [];
    try {
      executions = await listSessionDoExecutionLeaseRecords(port);
    } catch (err) {
      console.warn(`[session-do] alarm policy read failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    // Read synchronous DO SQLite schedules/queue AFTER the async D1 read so
    // a schedule or alarm written while awaiting D1 is never clobbered by deleteAlarm().
    const scheduleNextMs = port.nextScheduleWakeMs(nowMs);
    const queuedInputs = listSessionDoLocalQueuedInputs(port);
    const activeTurns = listSessionDoActiveTurnRecords(port);
    const schedules: ScheduleWakeRecord[] = scheduleNextMs === null
      ? []
      : [{ id: "cf_agents_schedules", dueAtMs: scheduleNextMs }];
    const queueBackoffAtMs =
      port.queueDrainRetryAtMs !== null && port.queueDrainRetryAtMs > nowMs
        ? port.queueDrainRetryAtMs
        : undefined;
    const policy = evaluateCoordinationPolicy({
      nowMs,
      executions,
      queuedInputs,
      activeTurns,
      schedules,
      heartbeatIntervalMs: Math.floor(sessionExecutionLeaseTtlMs(port.env.OMA_SESSION_EXECUTION_LEASE_TTL_MS) / 3),
      queuedWakeDelayMs: QUEUE_WAKE_DELAY_MS,
      ...(queueBackoffAtMs === undefined
        ? {}
        : { queuedWakeNotBeforeMs: queueBackoffAtMs }),
    });

    const queuedExecutions = executions.filter((e) => e.state === "queued");
    const hasQueued =
      queuedInputs.length > 0 ||
      queuedExecutions.length > 0 ||
      policy.actions.some((action) => action.type === "requeue");
    const hasBlocked = policy.blockedQueuedRows > 0;
    const hasToolWorkerWork = (port.toolDispatchController?.hasActiveDrain() ?? false)
      || (Boolean(port.state.session_id) && port.getPendingToolCalls().some((p) => p.execution === "worker"));
    const hasRunning =
      executions.some((e) => e.state === "running") || activeTurns.length > 0 || port.dispatchedLanes.size > 0 || hasToolWorkerWork ||
      ["recovery_sweep", "recovery_renew", "recovery_finalize", "recovery_tool_dispatch"].some((key) => port.maintenanceRuns.has(key));
    const hasSchedule = scheduleNextMs !== null;
    const mustStayArmed = hasQueued || hasRunning || hasBlocked;

    let nextMs = policy.nextWakeAtMs;
    if (port.toolWorkerNextWakeAtMs !== null && hasToolWorkerWork) {
      const toolWake = Math.max(port.toolWorkerNextWakeAtMs, nowMs);
      nextMs = nextMs === null ? toolWake : Math.min(nextMs, toolWake);
    } else if (!hasToolWorkerWork) {
      port.toolWorkerNextWakeAtMs = null;
    }
    if (hasBlocked) {
      const safetyAtMs = nowMs + BLOCKED_QUEUE_SAFETY_WAKE_MS;
      nextMs = nextMs === null ? safetyAtMs : Math.min(nextMs, safetyAtMs);
    }
    if (hint.atMs !== undefined) {
      const requested = Math.max(hint.atMs, nowMs);
      nextMs = nextMs === null ? requested : Math.min(nextMs, requested);
    }
    if (nextMs === null && mustStayArmed) {
      nextMs = nowMs + (hasRunning
        ? KEEP_ALIVE_INTERVAL_MS
        : BLOCKED_QUEUE_SAFETY_WAKE_MS);
    }
    if (port.recoveryRetryAtMs !== null && port.recoveryRetryAtMs > nowMs) {
      nextMs = hasSchedule ? nextMs : port.recoveryRetryAtMs;
    }

    const reason = hint.reason ?? ([
      hasQueued ? "queued_work" : null,
      hasRunning ? "lease" : null,
      hasBlocked ? "blocked_rows" : null,
      hasSchedule ? "schedule" : null,
      queueBackoffAtMs !== undefined ? "queue_backoff" : null,
      port.recoveryRetryAtMs !== null ? "recovery_backoff" : null,
    ].filter((part): part is string => part !== null).join("+") || "policy");

    if (nextMs !== null) {
      await port.storage.setAlarm(nextMs);
      sdoLog("alarm.armed", {
        session_id: port.rawState?.session_id,
        reason,
        next_ms: nextMs,
        next_at: new Date(nextMs).toISOString(),
        queued: queuedInputs.length + queuedExecutions.length,
        blocked: policy.blockedQueuedRows,
        running_executions: executions.filter((e) => e.state === "running").length,
        schedule: hasSchedule,
        drainable_at_ms: policy.nextDrainableWakeAtMs,
      });
    } else if (mustStayArmed) {
      const guardedAt = nowMs + (hasRunning
        ? KEEP_ALIVE_INTERVAL_MS
        : BLOCKED_QUEUE_SAFETY_WAKE_MS);
      await port.storage.setAlarm(guardedAt);
      sdoLog("alarm.armed", {
        session_id: port.rawState?.session_id,
        reason: `${reason}+guard`,
        next_ms: guardedAt,
        next_at: new Date(guardedAt).toISOString(),
      });
    } else {
      await port.storage.deleteAlarm();
      sdoLog("alarm.cleared", {
        session_id: port.rawState?.session_id,
        reason: "quiescent",
      });
    }
  } catch (err) {
    console.warn(`[session-do] alarm multiplex failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

export async function armSessionDoLeaseWake(
  port: SessionDoAlarmRecoveryPort,
  reason = "turn_lease",
): Promise<void> {
  await multiplexSessionDoAlarm(port, {
    reason,
    atMs: Date.now() + KEEP_ALIVE_INTERVAL_MS,
  });
}

export function latestSessionDoStatusEvent(
  port: Pick<SessionDoAlarmRecoveryPort, "sql">,
): { type: string; ts: number } | null {
  try {
    const row = port.sql.exec<{ type: string; ts: number }>(
      `SELECT type, ts FROM events
        WHERE type IN ('session.status_running','session.status_idle',
                       'session.status_rescheduled','session.status_terminated')
        ORDER BY seq DESC LIMIT 1`,
    ).toArray()[0];
    return row ? { type: row.type, ts: row.ts } : null;
  } catch {
    return null;
  }
}

export async function recoverSessionDoInterruptedState(
  port: SessionDoAlarmRecoveryPort,
): Promise<void> {
  if (!port.streams) return;
  const history = port.openHistory();
  try {
    const parkedToolUseIds = new Set(
      port.getPendingToolCalls().map((pending) => pending.toolCallId),
    );
    const { warnings } = await runRecovery(
      port.streams,
      history,
      { skipToolUseIds: parkedToolUseIds },
    );
    for (const w of warnings) {
      port.broadcastEvent({
        type: "session.warning",
        source: w.source,
        message: w.message,
        details: w.details,
      } as SessionEvent);
    }
  } catch (err) {
    logWarn(
      { op: "session_do.recover", err },
      "recovery scan failed; continuing",
    );
  }
}

export async function recoverSessionDoEventQueue(
  port: SessionDoAlarmRecoveryPort,
): Promise<void> {
  await runSessionDoAlarmMaintenance(port, "event_queue", () => recoverSessionDoEventQueueInner(port));
}

async function recoverSessionDoEventQueueInner(port: SessionDoAlarmRecoveryPort): Promise<void> {
  port.ensureSchema();
  const threads = [...new Set(listSessionDoLocalQueuedInputs(port).filter((input) => !input.heldAfterExhausted && !input.blocked).map((input) => input.laneId))];
  if (threads.length === 0) {
    return;
  }
  await Promise.all(threads.map((t) => port.dispatchEventQueue(t)));
}

export function listSessionDoLocalQueuedInputs(
  port: SessionDoAlarmRecoveryPort,
): QueuedInputRecord[] {
  if (!port.state.session_id) return [];
  const out: QueuedInputRecord[] = [];
  try {
    for (const laneId of port.queue.threadsWithQueueInputs()) {
      const exhaustedAt = port.state.exhausted_at_by_lane?.[laneId];
      let settleOnly: SettleOnlyReason | null | undefined;
      for (const row of port.queue.listQueue(laneId)) {
        const heldAfterExhausted =
          exhaustedAt !== undefined && row.enqueued_at <= exhaustedAt;
        const isContinuation =
          row.type === "user.tool_confirmation" ||
          row.type === "user.custom_tool_result" ||
          row.type === "user.tool_result";
        let blocked = false;
        let blockedReason: "requires_action" | "budget_reached" | undefined;
        if (!heldAfterExhausted && !isContinuation) {
          if (settleOnly === undefined) {
            settleOnly = laneSettleOnlyReasonSafe(port, laneId);
          }
          if (settleOnly !== null) {
            blocked = true;
            blockedReason = settleOnly;
          }
        }
        out.push({
          id: row.event_id,
          laneId,
          ...(heldAfterExhausted ? { heldAfterExhausted: true } : {}),
          ...(blocked && blockedReason !== undefined
            ? { blocked: true, blockedReason }
            : {}),
        });
      }
    }
  } catch {
    // Schema cold start / queue unavailable — the policy simply sees no
    // local work this pass.
  }
  return out;
}

function laneSettleOnlyReasonSafe(
  port: SessionDoAlarmRecoveryPort,
  threadId: string,
): SettleOnlyReason | null {
  try {
    return port.laneSettleOnlyReason(threadId);
  } catch {
    return null;
  }
}

export function buildSessionDoQueueProgressToken(
  port: SessionDoAlarmRecoveryPort,
  executions: readonly ExecutionLeaseRecord[],
  inputs: readonly QueuedInputRecord[],
): string {
  const executionToken = executions
    .map((execution) => [
      execution.executionId,
      execution.laneId ?? "",
      execution.state,
      execution.attemptCount,
      execution.ownerId ?? "",
      execution.leaseExpiresAtMs ?? "",
    ].join(":"))
    .sort()
    .join("|");
  const inputToken = inputs
    .map((input) => input.id ?? "")
    .sort()
    .join("|");
  const activeToken = [
    ...[...port.activeTurnIds].sort().map((id) => `turn:${id}`),
    ...[...port.executionActiveLanes].sort().map((lane) => `lane:${lane}`),
    ...[...port.draining].sort().map((lane) => `drain:${lane}`),
  ].join("|");
  return `${executionToken}#${inputToken}#${activeToken}`;
}

export function resetSessionDoQueueDrainBackoff(port: SessionDoAlarmRecoveryPort): void {
  port.queueDrainFailures = 0;
  port.queueDrainRetryAtMs = null;
}

export function recordSessionDoQueueDrainNoProgress(
  port: SessionDoAlarmRecoveryPort,
  context: { queued: number; blocked: number; running: number },
): void {
  const nowMs = port.processedClock.nowMs();
  port.queueDrainFailures += 1;
  const backoffMs = Math.min(
    QUEUE_DRAIN_BACKOFF_BASE_MS * 2 ** (port.queueDrainFailures - 1),
    QUEUE_DRAIN_BACKOFF_MAX_MS,
  );
  port.queueDrainRetryAtMs = nowMs + backoffMs;
  sdoLog("alarm.backoff", {
    session_id: port.rawState?.session_id,
    reason: "queue_no_progress",
    attempt: port.queueDrainFailures,
    backoff_ms: backoffMs,
    retry_at_ms: port.queueDrainRetryAtMs,
    queued: context.queued,
    blocked: context.blocked,
    running_executions: context.running,
  });
}

function listSessionDoActiveTurnRecords(port: SessionDoAlarmRecoveryPort): ActiveTurnRecord[] {
  const turns: ActiveTurnRecord[] = [];
  for (const id of port.activeTurnIds) turns.push({ id });
  for (const lane of port.executionActiveLanes) turns.push({ id: `lane:${lane}` });
  for (const lane of port.draining) turns.push({ id: `drain:${lane}` });
  if (hasActiveRemoteBrainLease(port.rawState?.remote_brain_leases)) {
    for (const [lane, lease] of Object.entries(port.rawState!.remote_brain_leases!)) {
      turns.push({ id: `brain:${lane}:${lease.turnId}` });
    }
  }
  if (latestSessionDoStatusEvent(port)?.type === "session.status_running") {
    turns.push({ id: "event_log_turn" });
  }
  return turns;
}

function leaseRecordForSessionDoExecution(execution: SessionExecution): ExecutionLeaseRecord {
  return {
    executionId: execution.id,
    laneId: execution.laneId,
    state: execution.state,
    attemptCount: execution.attemptCount,
    maxAttempts: execution.maxAttempts,
    admittedAtMs: Date.parse(execution.admittedAt),
    leaseExpiresAtMs: execution.attempt === null
      ? null
      : Date.parse(execution.attempt.leaseExpiresAt),
    deadlineAtMs: Date.parse(execution.deadlineAt),
    ownerId: execution.attempt?.ownerId ?? null,
    heldAfterExhausted: execution.heldAfterExhaustedAt !== null,
  };
}

async function listSessionDoExecutionLeaseRecords(port: SessionDoAlarmRecoveryPort): Promise<ExecutionLeaseRecord[]> {
  const store = await port.getExecutionStore();
  if (store === null) return [];
  const active = await store.listActive({
    workspaceId: port.state.tenant_id,
    sessionId: port.state.session_id,
  });
  return active.map((execution) => leaseRecordForSessionDoExecution(execution));
}

function canonicalSessionDoTurnEvidence(
  port: SessionDoAlarmRecoveryPort,
  record: ExecutionLeaseRecord,
): CanonicalTurnEvidence {
  const laneId = record.laneId ?? "sthr_primary";
  const admittedAtMs = Number.isSafeInteger(record.admittedAtMs)
    ? record.admittedAtMs as number
    : 0;
  const base: CanonicalTurnEvidence = {
    inputAtMs: admittedAtMs,
    eventsAfterInput: [],
    unpairedToolUseCount: 0,
    completedOutputCount: 0,
    providerDispatches: record.attemptCount,
  };
  try {
    const sql = port.sql;
    let inputSeq: number | null = null;
    for (const row of sql.exec(
      `SELECT seq FROM events
        WHERE json_extract(data, '$.id') = ?
        ORDER BY seq ASC LIMIT 1`,
      record.executionId,
    )) {
      inputSeq = row.seq as number;
    }
    const rows = inputSeq !== null
      ? sql.exec(
        `SELECT type, data FROM events
          WHERE seq > ?
            AND coalesce(session_thread_id, 'sthr_primary') = ?
            AND processed_at IS NOT NULL
          ORDER BY seq ASC`,
        inputSeq, laneId,
      )
      : sql.exec(
        `SELECT type, data FROM events
          WHERE ts * 1000 >= ?
            AND coalesce(session_thread_id, 'sthr_primary') = ?
            AND processed_at IS NOT NULL
          ORDER BY seq ASC`,
        admittedAtMs, laneId,
      );

    const toolUses = new Map<string, boolean>();
    const outputs: Array<{ type: string }> = [];
    let completedOutputCount = 0;
    for (const row of rows) {
      const type = row.type as string;
      let data: Record<string, unknown> = {};
      try {
        data = JSON.parse(row.data as string) as Record<string, unknown>;
      } catch { /* malformed row: ignore for recovery evidence */ }
      if (type === "agent.tool_use" || type === "agent.mcp_tool_use") {
        const id = data.id;
        if (typeof id === "string" && id.length > 0) toolUses.set(id, false);
      } else if (type === "agent.tool_result") {
        const id = data.tool_use_id;
        if (typeof id === "string" && toolUses.has(id)) toolUses.set(id, true);
      } else if (type === "agent.mcp_tool_result") {
        const id = data.mcp_tool_use_id;
        if (typeof id === "string" && toolUses.has(id)) toolUses.set(id, true);
      }
      if (!DURABLE_TURN_OUTPUT_TYPES.has(type)) continue;
      outputs.push({ type });
      if (
        type === "agent.message" ||
        type === "agent.tool_result" ||
        type === "agent.mcp_tool_result"
      ) {
        completedOutputCount += 1;
      }
    }
    return {
      ...base,
      eventsAfterInput: outputs,
      unpairedToolUseCount: [...toolUses.values()].filter((resolved) => !resolved).length,
      completedOutputCount,
    };
  } catch {
    return base;
  }
}

function decideSessionDoSweepForRecord(
  port: SessionDoAlarmRecoveryPort,
  record: ExecutionLeaseRecord,
  nowMs: number,
): CoordinationAction | null {
  const base = decideExpiredExecution(record, nowMs);
  if (base === null || base.type !== "requeue") return base;
  const evidence = canonicalSessionDoTurnEvidence(port, record);
  const decision = decideRecoveryFromCanonicalStream(evidence, {
    maxAttempts: record.maxAttempts,
  });
  if (decision.type === "requeue") return base;
  const reason = decision.reason;
  sdoLog("recovery.stream", {
    session_id: port.rawState?.session_id,
    lane_id: record.laneId ?? "sthr_primary",
    execution_id: record.executionId,
    decision: "interrupt",
    reason,
    applied_events: evidence.eventsAfterInput.length,
    completed_outputs: evidence.completedOutputCount,
    unpaired_tool_uses: evidence.unpairedToolUseCount,
    provider_dispatches: evidence.providerDispatches,
  });
  return {
    type: "finalize-interrupted",
    executionId: base.executionId,
    ...(base.laneId === undefined ? {} : { laneId: base.laneId }),
    reason,
    attemptCount: base.attemptCount,
    maxAttempts: base.maxAttempts,
  };
}

export async function sweepSessionDoExpiredLeases(
  port: SessionDoAlarmRecoveryPort,
  nowMs: number,
): Promise<void> {
  const store = await port.getExecutionStore();
  if (store === null) return;
  await store.sweepExpired(nowMs, {
    excludeAttemptIds: [...port.executionFences.values()].map((fence) => fence.attemptId),
    decideForRecord: (record) => decideSessionDoSweepForRecord(port, record, nowMs),
    onDecision: (action: CoordinationAction) => {
      if (action.type === "requeue") {
        sdoLog("lease.expire", {
          session_id: port.state.session_id,
          lane_id: action.laneId ?? "sthr_primary",
          execution_id: action.executionId,
          decision: "requeue",
          attempt_count: action.attemptCount,
          max_attempts: action.maxAttempts,
        });
      } else if (action.type === "finalize-interrupted") {
        sdoLog("lease.sweep", {
          session_id: port.state.session_id,
          lane_id: action.laneId ?? "sthr_primary",
          execution_id: action.executionId,
          decision: "finalize_interrupted",
          reason: action.reason,
          attempt_count: action.attemptCount,
          max_attempts: action.maxAttempts,
        });
      }
    },
  });
}

export async function applySessionDoPolicyLeaseRenewals(
  port: SessionDoAlarmRecoveryPort,
  nowMs: number,
): Promise<void> {
  const store = await port.getExecutionStore();
  if (store === null) return;
  const active = await store.listActive({
    workspaceId: port.state.tenant_id,
    sessionId: port.state.session_id,
  });
  if (active.length === 0) return;
  const policy = evaluateCoordinationPolicy({
    nowMs,
    executions: active.map((execution) => leaseRecordForSessionDoExecution(execution)),
    heartbeatIntervalMs: Math.floor(sessionExecutionLeaseTtlMs(port.env.OMA_SESSION_EXECUTION_LEASE_TTL_MS) / 3),
    queuedWakeDelayMs: QUEUE_WAKE_DELAY_MS,
  });
  for (const action of policy.actions) {
    if (action.type !== "renew") continue;
    const laneId = action.laneId ?? "sthr_primary";
    const fence = port.executionFences.get(laneId);
    if (fence === undefined || fence.executionId !== action.executionId) {
      sdoLog("lease.renew_skipped", {
        session_id: port.state.session_id,
        lane_id: laneId,
        execution_id: action.executionId,
        reason: "no_local_fence",
      });
      continue;
    }
    const execution = active.find((candidate) => candidate.id === action.executionId);
    if (execution === undefined) continue;
    const renewal = decideLeaseRenewal(
      leaseRecordForSessionDoExecution(execution),
      nowMs,
      { leaseTtlMs: sessionExecutionLeaseTtlMs(port.env.OMA_SESSION_EXECUTION_LEASE_TTL_MS) },
    );
    if (renewal === null) continue;
    try {
      const renewed = await store.renew({
        fence,
        renewedAt: new Date(nowMs).toISOString(),
        leaseTtlMs: sessionExecutionLeaseTtlMs(port.env.OMA_SESSION_EXECUTION_LEASE_TTL_MS),
      });
      if (renewed.type === "renewed") {
        port.executionFences.set(laneId, renewed.fence);
        sdoLog("lease.renew", {
          session_id: port.state.session_id,
          lane_id: laneId,
          execution_id: action.executionId,
          generation: renewed.fence.generation,
          lease_expires_at: renewed.fence.expiresAt,
        });
      } else {
        sdoLog("lease.renew_lost", {
          session_id: port.state.session_id,
          lane_id: laneId,
          execution_id: action.executionId,
        });
      }
    } catch (err) {
      sdoLog("lease.renew_failed", {
        session_id: port.state.session_id,
        lane_id: laneId,
        execution_id: action.executionId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
}

export async function recoverSessionDoExecutionQueue(
  port: SessionDoAlarmRecoveryPort,
): Promise<void> {
  await runSessionDoAlarmMaintenance(port, "execution_queue", () => recoverSessionDoExecutionQueueInner(port));
}

async function recoverSessionDoExecutionQueueInner(port: SessionDoAlarmRecoveryPort): Promise<void> {
  port.ensureSchema();
  const nowMs = port.processedClock.nowMs();
  let executions: ExecutionLeaseRecord[] = [];
  try {
    executions = await listSessionDoExecutionLeaseRecords(port);
  } catch (err) {
    console.warn(`[alarm] execution lease read failed: ${err instanceof Error ? err.message : String(err)}`);
    return;
  }
  const queuedInputs = listSessionDoLocalQueuedInputs(port);
  if (executions.length === 0 && queuedInputs.length === 0) {
    resetSessionDoQueueDrainBackoff(port);
    return;
  }
  const policy = evaluateCoordinationPolicy({
    nowMs,
    executions,
    queuedInputs,
    heartbeatIntervalMs: Math.floor(sessionExecutionLeaseTtlMs(port.env.OMA_SESSION_EXECUTION_LEASE_TTL_MS) / 3),
    queuedWakeDelayMs: QUEUE_WAKE_DELAY_MS,
  });
  const lanes = new Set<string>();
  for (const action of policy.actions) {
    if (action.type === "drain") lanes.add(action.laneId);
    else if (action.type === "claim" || action.type === "requeue") {
      lanes.add(action.laneId ?? "sthr_primary");
    }
  }
  if (lanes.size === 0) {
    resetSessionDoQueueDrainBackoff(port);
    return;
  }
  const laneIds = [...lanes];
  sdoLog("recover.execution_queue", { session_id: port.state.session_id, lane_ids: laneIds });
  await Promise.all(laneIds.map((lane) => port.dispatchEventQueue(lane)));
}

export async function handleSessionDoAlarm(port: SessionDoAlarmRecoveryPort): Promise<void> {
  port.initializeSessionState();
  const nowSec = Math.floor(Date.now() / 1000);
  const due = port.sql
    .exec<{
      id: string;
      callback: string;
      payload: string;
      type: string;
      cron: string | null;
      intervalSeconds: number | null;
      running: number;
      execution_started_at: number | null;
    }>(`SELECT id, callback, payload, type, cron, intervalSeconds, running, execution_started_at FROM cf_agents_schedules WHERE time <= ?`, nowSec)
    .toArray();

  sdoLog("alarm.fired", {
    session_id: port.rawState?.session_id,
    fired_at_ms: nowSec * 1000,
    due_schedules: due.length,
    reason: due.length > 0 ? "schedule" : "lease_or_queue",
  });
  if (due.length || port.dispatchedLanes.size || listSessionDoLocalQueuedInputs(port).length) {
    await runSessionDoAlarmMaintenance(port, "prearm", () => multiplexSessionDoAlarm(port, { reason: "alarm_start" }));
  }
  for (const row of due) {
    if (row.type === "interval" && row.running === 1) {
      const startedAt = row.execution_started_at ?? 0;
      const elapsed = nowSec - startedAt;
      if (elapsed < HUNG_SCHEDULE_TIMEOUT_SECONDS) {
        continue;
      }
      console.warn(`[schedule] forcing reset of hung interval schedule ${row.id} (started ${elapsed}s ago)`);
    }
    if (row.type === "interval") {
      port.sql.exec(
        `UPDATE cf_agents_schedules SET running = 1, execution_started_at = ? WHERE id = ?`,
        nowSec, row.id,
      );
    }

    const callback = port.getScheduleCallback(row.callback);
    if (!callback) {
      console.error(`[schedule] callback ${row.callback} not found on SessionDO; skipping ${row.id}`);
      continue;
    }
    let parsedPayload: unknown;
    try {
      parsedPayload = JSON.parse(row.payload);
    } catch (err) {
      console.error(`[schedule] payload parse failed for ${row.id} (${row.callback}):`, err);
      port.sql.exec(`DELETE FROM cf_agents_schedules WHERE id = ?`, row.id);
      continue;
    }
    await runSessionDoAlarmMaintenance(port, `schedule:${row.id}`, async () => {
      try {
        await callback(parsedPayload, row);
      } catch (err) {
        console.error(`[schedule] callback "${row.callback}" (${row.id}) threw:`, err);
      } finally {
        if (row.type === "cron" && row.cron) {
          try {
            const nextSec = nextCronFireSeconds(row.cron);
            port.sql.exec(`UPDATE cf_agents_schedules SET time = ? WHERE id = ?`, nextSec, row.id);
          } catch (err) {
            console.error(`[schedule] cron parse failed during reschedule for ${row.id}:`, err);
            port.sql.exec(`DELETE FROM cf_agents_schedules WHERE id = ?`, row.id);
          }
        } else if (row.type === "interval") {
          const interval = row.intervalSeconds ?? 0;
          const nextSec = Math.floor(Date.now() / 1000) + interval;
          port.sql.exec(
            `UPDATE cf_agents_schedules SET running = 0, execution_started_at = NULL, time = ? WHERE id = ?`,
            nextSec, row.id,
          );
        } else {
          port.sql.exec(`DELETE FROM cf_agents_schedules WHERE id = ?`, row.id);
        }
      }
    });
  }

  if (port.state.session_id) await port.runRecovery("alarm");

  await runSessionDoAlarmMaintenance(port, "rearm", () => multiplexSessionDoAlarm(port, { reason: "alarm" }));
}

function listSessionDoStaleToolUses(port: Pick<SessionDoAlarmRecoveryPort, "sql">): StaleToolUse[] {
  const uses: StaleToolUse[] = [];
  try {
    const cursor = port.sql.exec(
      `SELECT type, data, session_thread_id FROM events
        WHERE type IN ('agent.tool_use','agent.custom_tool_use','agent.mcp_tool_use')`,
    );
    for (const row of cursor) {
      try {
        const d = JSON.parse(row.data as string) as { id?: string };
        if (d.id) uses.push({ id: d.id, type: row.type as string, thread: row.session_thread_id as string | null });
      } catch { /* skip malformed */ }
    }
  } catch { /* events table missing — skip flush, do row cleanup */ }
  return uses;
}

function listSessionDoStaleToolResultIds(port: Pick<SessionDoAlarmRecoveryPort, "sql">): string[] {
  const ids: string[] = [];
  try {
    const cursor = port.sql.exec(
      `SELECT data FROM events
        WHERE type IN ('agent.tool_result','agent.mcp_tool_result','user.tool_result')`,
    );
    for (const row of cursor) {
      try {
        const d = JSON.parse(row.data as string) as { tool_use_id?: string; mcp_tool_use_id?: string };
        const id = d.tool_use_id ?? d.mcp_tool_use_id;
        if (id) ids.push(id);
      } catch { /* skip */ }
    }
  } catch { /* skip */ }
  return ids;
}

async function clearSessionDoMarkerlessTurn(
  port: SessionDoAlarmRecoveryPort,
  now: number,
): Promise<boolean> {
  try {
    const update = await port.runtimeAdapter.sql
      .prepare(
        `UPDATE sessions
            SET status='idle', turn_id=NULL, turn_started_at=NULL, updated_at=?
          WHERE id=? AND status='running' AND turn_id IS NULL`,
      )
      .bind(now, port.state.session_id)
      .run();
    return (update.meta?.changes ?? 0) > 0;
  } catch (err) {
    console.warn(`[finalize-stale] markerless row cleanup failed:`, err);
    return false;
  }
}

export async function finalizeSessionDoStaleTurns(port: SessionDoAlarmRecoveryPort): Promise<void> {
  if (port.finalizePromise) return port.finalizePromise;
  const pass = finalizeSessionDoStaleTurnsInner(port).finally(() => {
    if (port.finalizePromise === pass) port.finalizePromise = null;
  });
  port.finalizePromise = pass;
  return pass;
}

async function finalizeSessionDoStaleTurnsInner(port: SessionDoAlarmRecoveryPort): Promise<void> {
  if (!port.rawState) return;
  try { port.ensureSchema(); } catch { /* schema already up-to-date */ }

  if (port.recoveryPromise) {
    try {
      await port.recoveryPromise;
    } catch (err) {
      console.warn(`[finalize-stale] cold-start recovery failed:`, err);
    }
  }

  await backfillStaleTurnEvents({
    binding: port.env.MAIN_MCP,
    workspaceId: port.state.tenant_id,
    sessionId: port.state.session_id,
    history: port.openHistory(),
    sockets: () => port.getWebSockets(),
  });
  await finalizeStaleTurns({
    unknownToolResultText: UNKNOWN_TOOL_RESULT_TEXT,
    instanceStartedAt: port.instanceStartedAt,
    now: () => Date.now(),
    listToolUses: () => listSessionDoStaleToolUses(port),
    listToolResultIds: () => listSessionDoStaleToolResultIds(port),
    parkedCallIds: () => port.getPendingToolCalls().map((pending) => pending.toolCallId),
    append: async (event, fence) =>
      fence
        ? appendStaleTurnEvent({
          binding: port.env.MAIN_MCP,
          workspaceId: port.state.tenant_id,
          sessionId: port.state.session_id,
          append: (e) => port.runtimeAdapter.eventLog.append(e),
          sockets: () => port.getWebSockets(),
        }, event, fence)
        : port.runtimeAdapter.eventLog.append(event),
    broadcast: (event) => { if (!event.id?.startsWith("stale:")) port.broadcastEvent(event); },
    hasEvent: (id) => port.sql.exec("SELECT 1 FROM events WHERE json_extract(data, '$.id') = ? LIMIT 1", id).toArray().length > 0,
    listOrphanTurns: () => port.runtimeAdapter.listOrphanTurns(port.state.session_id),
    endTurn: (turnId) => port.runtimeAdapter.endTurn(port.state.session_id, turnId, "idle"),
    isTurnActive: (turnId) => port.activeTurnIds.has(turnId) || isRemoteBrainTurnActive(port.rawState?.remote_brain_leases, turnId),
    hasLiveWork: () =>
      port.activeTurnIds.size > 0 ||
      port.executionActiveLanes.size > 0 ||
      port.draining.size > 0 ||
      hasActiveRemoteBrainLease(port.rawState?.remote_brain_leases) ||
      (port.toolDispatchController?.hasActiveDrain() ?? false),
    latestSessionStatus: () => latestSessionDoStatusEvent(port),
    clearMarkerlessTurn: (now) => clearSessionDoMarkerlessTurn(port, now),
    executions: async () => ({
      store: await port.getExecutionStore(),
      workspaceId: port.state.tenant_id,
      sessionId: port.state.session_id,
    }),
    scheduleGraceRetry: (atMs) => multiplexSessionDoAlarm(port, { reason: "turn_grace_retry", atMs }),
    log: (event, fields) => sdoLog(event, { session_id: port.state.session_id, ...fields }),
  });

  if (port.hasQueue) {
    try {
      await recoverSessionDoEventQueue(port);
    } catch (err) {
      console.warn(`[finalize-stale] post-recovery drain failed:`, err);
    }
  }
}
