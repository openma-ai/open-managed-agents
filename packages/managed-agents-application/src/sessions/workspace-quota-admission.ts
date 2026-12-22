/**
 * White-box workspace budget/quota admission hook and in-memory usage source.
 *
 * Composes on `SessionCreateAdmissionPort` without any customer charging or
 * stored-value ledger. When no workspace quota applies, admission short-circuits
 * to the next hook with zero storage reads.
 */

import {
  calculateVirtualUnitUsageCost,
  calculateWhiteBoxUsageSpend,
  EMPTY_VIRTUAL_UNIT_PRICING_CATALOG,
  evaluateWorkspaceQuota,
  formatPicoAsUsd,
  normalizeWorkspaceQuotaLimits,
  parseUnsignedBigInt,
  parseUsdToPico,
  parseVirtualUnitPricingCatalog,
  parseWorkspaceQuotaPolicy,
  PICO_PER_USD,
  resolveEffectiveWorkspaceQuotaLimits,
  resolveQuotaWindowBounds,
  serializeWorkspaceQuotaPolicyForDiagnostics,
  virtualUnitCostPico,
  WELL_KNOWN_VIRTUAL_UNITS,
  type VirtualUnitPricingCatalog,
  type WorkspaceQuotaPolicy,
} from "@open-managed-agents/domain/usage-pricing";
import type {
  SessionCreateAdmissionDecision,
  SessionCreateAdmissionInput,
  SessionCreateAdmissionLogger,
  SessionCreateAdmissionPort,
  SessionVaultAdmissionInput,
} from "@open-managed-agents/managed-agents-ports/sessions/admission";
import type {
  WorkspaceUsageQuery,
  WorkspaceUsageSnapshot,
  WorkspaceUsageSourcePort,
} from "@open-managed-agents/managed-agents-ports/sessions/workspace-quota";

export {
  calculateVirtualUnitUsageCost,
  calculateWhiteBoxUsageSpend,
  EMPTY_VIRTUAL_UNIT_PRICING_CATALOG,
  evaluateWorkspaceQuota,
  formatPicoAsUsd,
  normalizeWorkspaceQuotaLimits,
  parseUnsignedBigInt,
  parseUsdToPico,
  parseVirtualUnitPricingCatalog,
  parseWorkspaceQuotaPolicy,
  PICO_PER_USD,
  resolveEffectiveWorkspaceQuotaLimits,
  resolveQuotaWindowBounds,
  serializeWorkspaceQuotaPolicyForDiagnostics,
  virtualUnitCostPico,
  WELL_KNOWN_VIRTUAL_UNITS,
};

export type * from "@open-managed-agents/managed-agents-ports/sessions/workspace-quota";

export type WorkspaceQuotaSourceErrorMode = "fail_open" | "fail_closed";

export interface WorkspaceQuotaAdmissionDependencies {
  policy: WorkspaceQuotaPolicy;
  usageSource: WorkspaceUsageSourcePort;
  /** Optional catalog override; falls back to `policy.virtualUnitPricing`. */
  virtualUnitPricing?: VirtualUnitPricingCatalog;
  clock: { now(): Date };
  logger?: SessionCreateAdmissionLogger;
  /** Behavior if `usageSource.readWorkspaceUsage` throws (default: `"fail_open"`). */
  onSourceError?: WorkspaceQuotaSourceErrorMode;
}

const defaultLogger: SessionCreateAdmissionLogger = {
  warn: (message, fields) => console.warn(`[sessions] ${message}`, fields),
  error: (message, fields) => console.error(`[sessions] ${message}`, fields),
};

export function emptyWorkspaceUsageSnapshot(): WorkspaceUsageSnapshot {
  return {
    modelListCostPico: 0n,
    virtualUnits: {},
  };
}

/**
 * Enforces optional per-workspace white-box spend and virtual-unit quotas on
 * Session creation while preserving `admitVaultUpdate` delegation.
 */
export class WorkspaceQuotaAdmission implements SessionCreateAdmissionPort {
  constructor(
    private readonly next: SessionCreateAdmissionPort,
    private readonly dependencies: WorkspaceQuotaAdmissionDependencies,
  ) {}

  async admit(input: SessionCreateAdmissionInput): Promise<SessionCreateAdmissionDecision> {
    const { policy, usageSource, clock } = this.dependencies;
    const logger = this.dependencies.logger ?? defaultLogger;

    if (input.isLocalRuntime && policy.applyToLocalRuntime !== true) {
      return this.next.admit(input);
    }

    const limits = resolveEffectiveWorkspaceQuotaLimits(policy, input.workspaceId);
    if (limits === null) {
      return this.next.admit(input);
    }

    const window = policy.window ?? { type: "total" as const };
    const bounds = resolveQuotaWindowBounds(window, clock.now());

    let snapshot: WorkspaceUsageSnapshot;
    try {
      snapshot = await usageSource.readWorkspaceUsage({
        workspaceId: input.workspaceId,
        ...bounds,
      });
    } catch (error) {
      logger.error("workspace quota usage source failed", {
        op: "quota.workspace_usage_read_failed",
        workspace_id: input.workspaceId,
        mode: this.dependencies.onSourceError ?? "fail_open",
        error_name: error instanceof Error ? error.name : "unknown",
        error: error instanceof Error ? error.message : String(error),
      });
      if (this.dependencies.onSourceError === "fail_closed") {
        const message = "Workspace usage quota could not be evaluated";
        return {
          type: "admission_denied",
          status: 503,
          message,
          code: "workspace_quota_unavailable",
          body: {
            type: "error",
            error: {
              type: "api_error",
              message,
              code: "workspace_quota_unavailable",
            },
          },
        };
      }
      return this.next.admit(input);
    }

    const evaluation = evaluateWorkspaceQuota({
      modelListCostPico: snapshot.modelListCostPico,
      virtualUnits: snapshot.virtualUnits,
      limits,
      virtualUnitPricing: this.dependencies.virtualUnitPricing ?? policy.virtualUnitPricing,
      window,
      denyResponse: policy.denyResponse,
    });

    if (!evaluation.admitted) {
      logger.warn("workspace exceeded configured white-box usage quota", {
        op: "quota.workspace_quota_exceeded",
        workspace_id: input.workspaceId,
        status: evaluation.denial.status,
        code: evaluation.denial.code,
        total_cost_pico: evaluation.spend.totalCostPico.toString(),
        breach_count: evaluation.breaches.length,
      });
      return {
        type: "admission_denied",
        status: evaluation.denial.status,
        message: evaluation.denial.message,
        code: evaluation.denial.code,
        body: evaluation.denial.body,
      };
    }

    return this.next.admit(input);
  }

  async admitVaultUpdate(
    input: SessionVaultAdmissionInput,
  ): Promise<SessionCreateAdmissionDecision> {
    if (this.next.admitVaultUpdate !== undefined) {
      return this.next.admitVaultUpdate(input);
    }
    return { type: "admitted" };
  }
}

/**
 * Compose multiple `SessionCreateAdmissionPort` layers sequentially, preserving
 * both `admit` and `admitVaultUpdate` short-circuiting across every layer.
 */
export function composeSessionCreateAdmissions(
  ...admissions: readonly (SessionCreateAdmissionPort | undefined | null)[]
): SessionCreateAdmissionPort {
  const active = admissions.filter(
    (entry): entry is SessionCreateAdmissionPort => entry !== undefined && entry !== null,
  );
  if (active.length === 0) {
    return {
      admit: async () => ({ type: "admitted" }),
      admitVaultUpdate: async () => ({ type: "admitted" }),
    };
  }
  if (active.length === 1) return active[0]!;
  return {
    async admit(input) {
      for (const layer of active) {
        const decision = await layer.admit(input);
        if (decision.type !== "admitted") return decision;
      }
      return { type: "admitted" };
    },
    async admitVaultUpdate(input) {
      for (const layer of active) {
        if (layer.admitVaultUpdate === undefined) continue;
        const decision = await layer.admitVaultUpdate(input);
        if (decision.type !== "admitted") return decision;
      }
      return { type: "admitted" };
    },
  };
}

export interface MemoryWorkspaceUsageRecord {
  workspaceId: string;
  recordedAtMs: number;
  modelListCostPico?: bigint;
  virtualUnits?: Readonly<Record<string, number | bigint>>;
}

/**
 * In-memory `WorkspaceUsageSourcePort` for unit tests and embedded runtimes.
 */
export class MemoryWorkspaceUsageSource implements WorkspaceUsageSourcePort {
  private readonly records: MemoryWorkspaceUsageRecord[] = [];

  constructor(initial: readonly MemoryWorkspaceUsageRecord[] = []) {
    for (const record of initial) this.record(record);
  }

  record(entry: MemoryWorkspaceUsageRecord): void {
    this.records.push({
      workspaceId: entry.workspaceId,
      recordedAtMs: entry.recordedAtMs,
      ...(entry.modelListCostPico !== undefined && {
        modelListCostPico: parseUnsignedBigInt(entry.modelListCostPico, "modelListCostPico"),
      }),
      ...(entry.virtualUnits !== undefined && {
        virtualUnits: Object.fromEntries(
          Object.entries(entry.virtualUnits).map(([unit, value]) => [
            unit,
            parseUnsignedBigInt(value, `virtualUnits.${unit}`),
          ]),
        ),
      }),
    });
  }

  clear(): void {
    this.records.length = 0;
  }

  async readWorkspaceUsage(query: WorkspaceUsageQuery): Promise<WorkspaceUsageSnapshot> {
    let modelListCostPico = 0n;
    const virtualUnits: Record<string, bigint> = {};
    for (const entry of this.records) {
      if (entry.workspaceId !== query.workspaceId) continue;
      if (query.sinceMs !== undefined && entry.recordedAtMs < query.sinceMs) continue;
      if (query.untilMs !== undefined && entry.recordedAtMs >= query.untilMs) continue;
      if (entry.modelListCostPico !== undefined) {
        modelListCostPico += entry.modelListCostPico;
      }
      if (entry.virtualUnits !== undefined) {
        for (const [unit, value] of Object.entries(entry.virtualUnits)) {
          const delta = typeof value === "bigint" ? value : BigInt(value);
          if (delta > 0n) {
            virtualUnits[unit] = (virtualUnits[unit] ?? 0n) + delta;
          }
        }
      }
    }
    return { modelListCostPico, virtualUnits };
  }
}
