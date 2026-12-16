import type { Logger } from "@open-managed-agents/observability";
import type { SandboxHandle, SandboxLifecyclePort, SandboxPort } from "@open-managed-agents/sandbox";
import type { SqlSessionExecutionStore } from "@open-managed-agents/session-runtime-sql";
import type { SqlClient } from "@open-managed-agents/sql-client";
import type { DefaultNodeManagedSessionRunner } from "./node-managed-session-runner.js";
import type { DefaultNodeManagedSessionRuntimeDriver } from "./node-managed-session-runtime.js";
import { reconcileNodeSessionBudgetGates } from "./node-session-budget-gates.js";

/** Default periodic reconcile cadence (30-60s range per issue #525). */
export const DEFAULT_NODE_EXECUTION_RECONCILE_INTERVAL_MS = 45_000;
/** Default minimum age before reaping a provider sandbox with no running row. */
export const DEFAULT_PROVIDER_ORPHAN_MIN_AGE_MS = 60_000;

export interface ReconcilerProviderSandbox {
  handle: SandboxHandle;
  labels: { workspaceId: string; sessionId: string };
  createdAt: string;
}

export interface NodeExecutionReconcilerProviderSandboxes {
  handle?: "fixed" | "changes";
  list(signal: AbortSignal): Promise<readonly ReconcilerProviderSandbox[]>;
  release(input: {
    workspaceId: string;
    sessionId: string;
    handle: SandboxHandle;
  }): Promise<void>;
  /** Minimum age before reaping a provider sandbox with no running row. */
  minAgeMs?: number;
}

export interface NodeExecutionReconcileReport {
  ownedRunningCount: number;
  budgetGatesDropped: number;
  driverDropped: {
    executionFences: number;
    starts: number;
    startAborts: number;
    outputChains: number;
    pendingCancels: number;
  };
  runnerResult: {
    abortControllers: number;
    startupAborts: number;
    subagentExecutions: number;
    activeToolFences: number;
    orphanSandboxes: number;
    disposalsAttempted: number;
    disposalsCleared: number;
    disposalsRemaining: number;
  };
  providerSandboxesListed: number;
  providerSandboxesReaped: number;
}

export interface NodeExecutionReconcilerDependencies {
  ownerId: string;
  coordinator: Pick<SqlSessionExecutionStore, "listOwnedRunning" | "listRunningSessionKeys">;
  driver: Pick<DefaultNodeManagedSessionRuntimeDriver, "reconcileOwnedAttempts">;
  runner: Pick<DefaultNodeManagedSessionRunner, "reconcileOwnedAttempts">;
  providerSandboxes?: NodeExecutionReconcilerProviderSandboxes;
  /** Optional check for non-execution active session activity (tool worker, environment work). */
  hasActiveSessionActivity?(scope: { workspaceId: string; sessionId: string }): Promise<boolean>;
  /** Interval in ms (default: 45_000). */
  intervalMs?: number;
  clock?: { now(): Date };
  logger?: Pick<Logger, "info" | "warn">;
  onError?(error: unknown): void;
}

function sessionKey(workspaceId: string, sessionId: string): string {
  return `${workspaceId}\u0000${sessionId}`;
}

/**
 * Periodic reconciler for stateless Node execution consumers:
 * 1. Diffs in-process maps (`GATES`, runtime driver maps, runner maps) against
 *    DB rows currently owned by `ownerId` and drops ownerless entries.
 * 2. Retries failed `pendingSandboxDisposals` until physical deletion clears the gate.
 * 3. Reaps orphaned provider sandboxes whose sessions have no running execution row.
 */
export class NodeExecutionReconciler {
  readonly #intervalMs: number;
  readonly #clock: { now(): Date };
  #timer: ReturnType<typeof setInterval> | null = null;
  #inFlight: Promise<NodeExecutionReconcileReport | void> | null = null;
  #stopped = false;

  constructor(private readonly deps: NodeExecutionReconcilerDependencies) {
    this.#intervalMs = deps.intervalMs ?? DEFAULT_NODE_EXECUTION_RECONCILE_INTERVAL_MS;
    if (!Number.isFinite(this.#intervalMs) || this.#intervalMs <= 0) {
      throw new Error("NodeExecutionReconciler intervalMs must be positive");
    }
    this.#clock = deps.clock ?? { now: () => new Date() };
  }

  start(): void {
    if (this.#timer !== null) return;
    this.#stopped = false;
    this.#timer = setInterval(() => {
      if (this.#stopped || this.#inFlight !== null) return;
      const run = this.reconcileOnce().catch((error: unknown) => {
        this.deps.onError?.(error);
        this.deps.logger?.warn(
          { err: error, op: "node.execution.reconcile_failed" },
          "periodic execution reconciliation failed",
        );
      }).finally(() => {
        if (this.#inFlight === run) this.#inFlight = null;
      });
      this.#inFlight = run;
    }, this.#intervalMs);
    this.#timer.unref?.();
  }

  async stop(): Promise<void> {
    this.#stopped = true;
    if (this.#timer !== null) {
      clearInterval(this.#timer);
      this.#timer = null;
    }
    const pending = this.#inFlight;
    if (pending !== null) {
      await pending.catch(() => undefined);
    }
  }

  async reconcileOnce(): Promise<NodeExecutionReconcileReport> {
    const nowMs = this.#clock.now().getTime();
    const nowIso = new Date(nowMs).toISOString();

    const ownedRunning = await this.deps.coordinator.listOwnedRunning({
      ownerId: this.deps.ownerId,
      now: nowIso,
    });
    const ownedAttemptIds = new Set<string>();
    const ownedSessionKeys = new Set<string>();
    for (const execution of ownedRunning) {
      if (execution.attempt !== null) ownedAttemptIds.add(execution.attempt.id);
      ownedSessionKeys.add(sessionKey(execution.workspaceId, execution.sessionId));
    }

    const budgetGatesDropped = reconcileNodeSessionBudgetGates(ownedAttemptIds);
    const driverDropped = this.deps.driver.reconcileOwnedAttempts(ownedAttemptIds, nowMs);
    const runnerResult = await this.deps.runner.reconcileOwnedAttempts({
      ownedAttemptIds,
      ownedSessionKeys,
    });

    let providerSandboxesListed = 0;
    let providerSandboxesReaped = 0;
    const provider = this.deps.providerSandboxes;
    if (provider !== undefined && provider.handle !== "fixed") {
      const runningSessions = await this.deps.coordinator.listRunningSessionKeys({ now: nowIso });
      const activeSessionKeys = new Set(
        runningSessions.map((entry) => sessionKey(entry.workspaceId, entry.sessionId)),
      );
      const minAgeMs = provider.minAgeMs ?? DEFAULT_PROVIDER_ORPHAN_MIN_AGE_MS;
      const listed = await provider.list(new AbortController().signal);
      providerSandboxesListed = listed.length;
      for (const sandbox of listed) {
        const createdAtMs = Date.parse(sandbox.createdAt);
        if (!Number.isFinite(createdAtMs) || nowMs - createdAtMs < minAgeMs) continue;
        const key = sessionKey(sandbox.labels.workspaceId, sandbox.labels.sessionId);
        if (activeSessionKeys.has(key)) continue;
        if (this.deps.hasActiveSessionActivity !== undefined) {
          const busy = await this.deps.hasActiveSessionActivity(sandbox.labels).catch(() => true);
          if (busy) continue;
        }
        try {
          await provider.release({
            workspaceId: sandbox.labels.workspaceId,
            sessionId: sandbox.labels.sessionId,
            handle: sandbox.handle,
          });
          providerSandboxesReaped += 1;
        } catch (error) {
          this.deps.logger?.warn(
            {
              err: error,
              op: "node.execution.reconcile_provider_release_failed",
              workspaceId: sandbox.labels.workspaceId,
              sessionId: sandbox.labels.sessionId,
              runtimeId: sandbox.handle.runtimeId,
            },
            "failed to reap orphaned provider sandbox",
          );
        }
      }
    }

    const report: NodeExecutionReconcileReport = {
      ownedRunningCount: ownedRunning.length,
      budgetGatesDropped,
      driverDropped,
      runnerResult,
      providerSandboxesListed,
      providerSandboxesReaped,
    };
    const totalReaped =
      budgetGatesDropped +
      driverDropped.executionFences +
      driverDropped.starts +
      driverDropped.startAborts +
      driverDropped.outputChains +
      driverDropped.pendingCancels +
      runnerResult.abortControllers +
      runnerResult.startupAborts +
      runnerResult.subagentExecutions +
      runnerResult.activeToolFences +
      runnerResult.orphanSandboxes +
      runnerResult.disposalsCleared +
      providerSandboxesReaped;
    if (totalReaped > 0) {
      this.deps.logger?.info(
        { op: "node.execution.reconciled", ...report },
        "reconciled stale execution state and orphaned sandboxes",
      );
    }
    return report;
  }
}

/**
 * Convenience composition helper used by `node-managed.ts` so the control plane
 * wiring stays concise and respects the session host line ratchet.
 */
export function createNodeExecutionReconciler(input: {
  ownerId: string;
  sql: SqlClient;
  coordinator: Pick<SqlSessionExecutionStore, "listOwnedRunning" | "listRunningSessionKeys">;
  driver: Pick<DefaultNodeManagedSessionRuntimeDriver, "reconcileOwnedAttempts">;
  runner: Pick<DefaultNodeManagedSessionRunner, "reconcileOwnedAttempts">;
  lifecycle?: SandboxLifecyclePort<SandboxPort>;
  intervalMs?: number;
  providerMinAgeMs?: number;
  logger?: Pick<Logger, "info" | "warn">;
}): NodeExecutionReconciler {
  const lifecycle = input.lifecycle;
  const providerSandboxes: NodeExecutionReconcilerProviderSandboxes | undefined =
    lifecycle === undefined
      ? undefined
      : {
          handle: lifecycle.handle,
          list: (signal) => lifecycle.list({ labels: {}, signal }),
          release: ({ workspaceId, sessionId, handle }) =>
            lifecycle.release({
              scope: { workspaceId, sessionId, environmentId: "", workId: sessionId },
              handle,
            }),
          ...(input.providerMinAgeMs !== undefined ? { minAgeMs: input.providerMinAgeMs } : {}),
        };
  return new NodeExecutionReconciler({
    ownerId: input.ownerId,
    coordinator: input.coordinator,
    driver: input.driver,
    runner: input.runner,
    ...(providerSandboxes !== undefined ? { providerSandboxes } : {}),
    hasActiveSessionActivity: async ({ workspaceId, sessionId }) => {
      for (const query of [
        "SELECT 1 AS active FROM managed_tool_requests WHERE workspace_id = ? AND session_id = ? AND state IN ('queued', 'running') LIMIT 1",
        "SELECT 1 AS active FROM managed_environment_work WHERE workspace_id = ? AND session_id = ? AND state IN ('queued', 'active') LIMIT 1",
      ]) {
        try {
          const row = await input.sql.prepare(query).bind(workspaceId, sessionId).first<{ active?: number }>();
          if (row !== null) return true;
        } catch {
          // Table may be absent in minimal fixtures; ignore and continue checking.
        }
      }
      return false;
    },
    ...(input.intervalMs !== undefined ? { intervalMs: input.intervalMs } : {}),
    logger: input.logger,
  });
}
