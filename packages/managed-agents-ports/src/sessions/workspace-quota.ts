/**
 * Pure outbound port contracts for white-box workspace usage and quota
 * admission. Storage backends (SQLite, PostgreSQL, MySQL, Cloudflare D1,
 * in-memory, or external telemetry stores) implement `WorkspaceUsageSourcePort`.
 */

export type {
  NormalizedWorkspaceQuotaLimits,
  VirtualUnitCostLine,
  VirtualUnitPriceRule,
  VirtualUnitPricingCatalog,
  VirtualUnitRounding,
  VirtualUnitUsageCostBreakdown,
  WellKnownVirtualUnit,
  WhiteBoxSpendSummary,
  WhiteBoxUsageSpendInput,
  WorkspaceQuotaBreach,
  WorkspaceQuotaDenial,
  WorkspaceQuotaDenyResponseConfig,
  WorkspaceQuotaEvaluation,
  WorkspaceQuotaLimits,
  WorkspaceQuotaPolicy,
  WorkspaceQuotaWindow,
} from "@open-managed-agents/domain/usage-pricing";

export interface WorkspaceUsageQuery {
  workspaceId: string;
  /** Inclusive UTC lower bound in epoch milliseconds (absent for total window). */
  sinceMs?: number;
  /** Exclusive UTC upper bound in epoch milliseconds. */
  untilMs?: number;
}

export interface WorkspaceUsageSnapshot {
  /** Accumulated model token list cost in picodollars (1e-12 USD). */
  modelListCostPico: bigint;
  /** Accumulated virtual-unit quantities keyed by unit name. */
  virtualUnits: Readonly<Record<string, bigint>>;
}

/** Provider-neutral workspace usage read port for white-box quota admission. */
export interface WorkspaceUsageSourcePort {
  readWorkspaceUsage(query: WorkspaceUsageQuery): Promise<WorkspaceUsageSnapshot>;
}
