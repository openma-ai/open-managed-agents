/**
 * Pure, storage-independent Auto-Scaling Single-Tenant Sharding Algorithm (ADR 0019).
 *
 * Core invariants:
 * 1. **Strict single-tenant isolation (`1 DO <= 1 Tenant`)**: every shard key
 *    takes the canonical form `${workspaceId}#${shardIndex}` and cross-tenant
 *    shard keys fail closed at validation time.
 * 2. **Zero-migration birth pinning**: each session records its birth `shardKey`
 *    immutably; scaling a tenant out from `1 -> 2 -> ... -> N` shards never
 *    moves or orphans existing sessions.
 * 3. **Cost-optimal bin-packing + burst spreading + natural scale-to-zero**:
 *    - Low/normal pressure (`pressure < packWatermark`, default 0.75):
 *      **First-Fit** packs new sessions onto the lowest-index open shard so
 *      higher-index shards drain to idle and hibernate at $0 Duration.
 *    - Elevated pressure (`packWatermark <= pressure < 1.0`):
 *      **Least-Loaded** spreads bursts across open shards with headroom to
 *      avoid hot-shard saturation.
 *    - Saturated (`pressure >= 1.0` on every open shard):
 *      **Auto Scale-Out** mints `${workspaceId}#${maxIndex + 1}` immediately
 *      with no static per-tenant shard ceiling.
 *    - **Hysteresis (`reopenWatermark`, default 0.70)**: a saturated shard only
 *      transitions back to `"open"` once every pressure dimension drops at or
 *      below 70% of its limit, preventing open/saturated thrashing.
 *    - **Hard storage seal (`hardStopSqliteBytes`, default 6 GiB)**: shards
 *      approaching Cloudflare DO SQLite's 10 GiB cap transition permanently to
 *      `"draining"` so existing pinned sessions keep working while zero new
 *      sessions land on them.
 */

export type TenantShardState = "open" | "saturated" | "draining";

export type TenantShardPressureDimension =
  | "active_sessions"
  | "in_flight_slots"
  | "sqlite_bytes"
  | "hot_cache_bytes"
  | "total_sessions"
  | "websockets";

export interface TenantShardAutoScalePolicy {
  /** Soft cap on concurrent non-idle sessions per shard (default: 32). */
  readonly maxActiveSessions: number;
  /** Soft cap on concurrent in-flight Brain/LLM slots per shard (default: 8). */
  readonly maxInFlightSlots: number;
  /** Soft cap on SQLite DB size per shard before scale-out (default: 2 GiB). */
  readonly maxSqliteBytes: number;
  /** Hard seal SQLite size below Cloudflare's 10 GiB DO cap (default: 6 GiB). */
  readonly hardStopSqliteBytes: number;
  /** Soft cap on hot LRU context cache bytes per shard (default: 24 MiB). */
  readonly maxHotCacheBytes: number;
  /** Soft cap on cumulative sessions stored in one shard (default: 500). */
  readonly maxTotalSessions: number;
  /** Soft cap on concurrent Hibernatable WebSockets per shard (default: 256). */
  readonly maxWebSockets: number;
  /** Below this pressure ratio, prefer First-Fit lowest index for scale-to-zero packing (default: 0.75). */
  readonly packWatermark: number;
  /** Hysteresis reopen threshold: a saturated shard reopens only when pressure <= this ratio (default: 0.70). */
  readonly reopenWatermark: number;
}

export const DEFAULT_TENANT_SHARD_AUTOSCALE_POLICY: Readonly<TenantShardAutoScalePolicy> = {
  maxActiveSessions: 32,
  maxInFlightSlots: 8,
  maxSqliteBytes: 2 * 1024 * 1024 * 1024, // 2 GiB
  hardStopSqliteBytes: 6 * 1024 * 1024 * 1024, // 6 GiB (4 GiB safety margin under 10 GiB DO cap)
  maxHotCacheBytes: 24 * 1024 * 1024, // 24 MiB (inside 32 MiB LRU / 128 MiB DO RAM)
  maxTotalSessions: 500,
  maxWebSockets: 256,
  packWatermark: 0.75,
  reopenWatermark: 0.70,
};

export interface TenantShardLoadMetrics {
  readonly activeSessions: number;
  readonly inFlightSlots: number;
  readonly sqliteBytes: number;
  readonly hotCacheBytes: number;
  readonly totalSessions: number;
  readonly websocketCount: number;
}

export interface TenantShardDescriptor {
  readonly workspaceId: string;
  readonly shardIndex: number;
  readonly shardKey: string;
  readonly state: TenantShardState;
  readonly load: TenantShardLoadMetrics;
  readonly updatedAtMs: number;
}

export interface TenantShardPressureAssessment {
  /** Normalized max pressure ratio across all 6 dimensions (`>= 1.0` means saturated). */
  readonly pressure: number;
  /** Per-dimension utilization ratios (`current / limit`). */
  readonly ratios: Record<TenantShardPressureDimension, number>;
  /** Dimensions currently at or above `1.0`. */
  readonly saturatedDimensions: TenantShardPressureDimension[];
  /** True when `sqliteBytes >= hardStopSqliteBytes` (permanently sealed to new sessions). */
  readonly hardSealed: boolean;
  /** Next lifecycle state applying hysteresis relative to `previousState`. */
  readonly nextState: TenantShardState;
}

export type TenantShardAllocationReason =
  | "pinned"
  | "bootstrap_zero"
  | "first_fit_pack"
  | "least_loaded_spread"
  | "auto_scale_out";

export interface TenantShardAllocationDecision {
  readonly shardKey: string;
  readonly shardIndex: number;
  readonly scaledOut: boolean;
  readonly reason: TenantShardAllocationReason;
  readonly pressure: number;
  readonly activeShardCount: number;
}

/** Format the canonical single-tenant shard key `${workspaceId}#${shardIndex}`. */
export function formatTenantShardKey(workspaceId: string, shardIndex: number): string {
  const normalizedWorkspace = workspaceId.trim();
  if (!normalizedWorkspace) {
    throw new Error("workspaceId is required for TenantShardDO routing");
  }
  if (!Number.isSafeInteger(shardIndex) || shardIndex < 0) {
    throw new RangeError(`shardIndex must be a non-negative integer, received ${shardIndex}`);
  }
  return `${normalizedWorkspace}#${shardIndex}`;
}

/**
 * Parse and validate a single-tenant shard key against `expectedWorkspaceId`.
 * Fails closed whenever the key is malformed or belongs to another tenant.
 */
export function parseTenantShardKey(
  shardKey: string,
  expectedWorkspaceId: string,
): { readonly workspaceId: string; readonly shardIndex: number } {
  const workspaceId = expectedWorkspaceId.trim();
  const normalizedKey = shardKey.trim();
  const prefix = `${workspaceId}#`;
  if (!workspaceId || !normalizedKey.startsWith(prefix)) {
    throw new Error(`pinnedShardKey "${shardKey}" does not belong to tenant "${expectedWorkspaceId}"`);
  }
  const suffix = normalizedKey.slice(prefix.length);
  if (!/^\d+$/.test(suffix)) {
    throw new Error(`Invalid shard index in shardKey "${shardKey}"`);
  }
  const shardIndex = Number.parseInt(suffix, 10);
  if (!Number.isSafeInteger(shardIndex) || shardIndex < 0) {
    throw new Error(`Out-of-range shard index in shardKey "${shardKey}"`);
  }
  return { workspaceId, shardIndex };
}

export function mergeAutoScalePolicy(
  overrides?: Partial<TenantShardAutoScalePolicy>,
): TenantShardAutoScalePolicy {
  const base = DEFAULT_TENANT_SHARD_AUTOSCALE_POLICY;
  const maxSqliteBytes = Math.max(1024, overrides?.maxSqliteBytes ?? base.maxSqliteBytes);
  const hardStopSqliteBytes = Math.max(
    maxSqliteBytes,
    overrides?.hardStopSqliteBytes ?? base.hardStopSqliteBytes,
  );
  const packWatermark = Math.min(0.99, Math.max(0.1, overrides?.packWatermark ?? base.packWatermark));
  const reopenWatermark = Math.min(
    packWatermark,
    Math.max(0.05, overrides?.reopenWatermark ?? base.reopenWatermark),
  );
  return {
    maxActiveSessions: Math.max(1, Math.floor(overrides?.maxActiveSessions ?? base.maxActiveSessions)),
    maxInFlightSlots: Math.max(1, Math.floor(overrides?.maxInFlightSlots ?? base.maxInFlightSlots)),
    maxSqliteBytes,
    hardStopSqliteBytes,
    maxHotCacheBytes: Math.max(1024, Math.floor(overrides?.maxHotCacheBytes ?? base.maxHotCacheBytes)),
    maxTotalSessions: Math.max(1, Math.floor(overrides?.maxTotalSessions ?? base.maxTotalSessions)),
    maxWebSockets: Math.max(1, Math.floor(overrides?.maxWebSockets ?? base.maxWebSockets)),
    packWatermark,
    reopenWatermark,
  };
}

/**
 * Evaluate exact 6-dimensional resource pressure and apply hysteresis to compute
 * the next shard state (`open` | `saturated` | `draining`).
 */
export function evaluateShardPressure(
  load: TenantShardLoadMetrics,
  previousState: TenantShardState = "open",
  policyInput?: Partial<TenantShardAutoScalePolicy>,
): TenantShardPressureAssessment {
  const policy = mergeAutoScalePolicy(policyInput);
  const ratios: Record<TenantShardPressureDimension, number> = {
    active_sessions: Math.max(0, load.activeSessions) / policy.maxActiveSessions,
    in_flight_slots: Math.max(0, load.inFlightSlots) / policy.maxInFlightSlots,
    sqlite_bytes: Math.max(0, load.sqliteBytes) / policy.maxSqliteBytes,
    hot_cache_bytes: Math.max(0, load.hotCacheBytes) / policy.maxHotCacheBytes,
    total_sessions: Math.max(0, load.totalSessions) / policy.maxTotalSessions,
    websockets: Math.max(0, load.websocketCount) / policy.maxWebSockets,
  };

  const saturatedDimensions: TenantShardPressureDimension[] = [];
  let pressure = 0;
  for (const [dim, ratio] of Object.entries(ratios) as Array<[TenantShardPressureDimension, number]>) {
    if (ratio > pressure) pressure = ratio;
    if (ratio >= 1.0) saturatedDimensions.push(dim);
  }

  const hardSealed =
    previousState === "draining" || load.sqliteBytes >= policy.hardStopSqliteBytes;

  let nextState: TenantShardState;
  if (hardSealed) {
    nextState = "draining";
  } else if (pressure >= 1.0) {
    nextState = "saturated";
  } else if (previousState === "saturated") {
    // Hysteresis: only reopen once EVERY dimension drops at or below reopenWatermark.
    nextState = pressure <= policy.reopenWatermark ? "open" : "saturated";
  } else {
    nextState = "open";
  }

  return {
    pressure,
    ratios,
    saturatedDimensions,
    hardSealed,
    nextState,
  };
}

/**
 * Precision Auto-Scaling Shard Allocation Algorithm:
 * 1. Existing session with `pinnedShardKey` -> validates single-tenant ownership and returns it verbatim.
 * 2. Empty tenant pool -> bootstraps `${workspaceId}#0`.
 * 3. Evaluates every shard's 6D pressure + hysteresis state.
 * 4. If any open shard has `pressure < packWatermark` -> **First-Fit** picks the lowest `shardIndex`
 *    (maximizes DO 128 MB wall-clock reuse and lets higher shards auto-hibernate at $0).
 * 5. Else if any open shard has `pressure < 1.0` -> **Least-Loaded** picks the shard with lowest
 *    pressure (tie-broken by lowest `shardIndex`) to spread burst spikes smoothly.
 * 6. Else (all existing shards are saturated or draining) -> **Auto Scale-Out** mints
 *    `${workspaceId}#${maxIndex + 1}` with zero static ceiling and zero migration of old sessions.
 */
export function allocateTenantShard(input: {
  readonly workspaceId: string;
  readonly shards: readonly TenantShardDescriptor[];
  readonly pinnedShardKey?: string;
  readonly policy?: Partial<TenantShardAutoScalePolicy>;
}): TenantShardAllocationDecision {
  const workspaceId = input.workspaceId.trim();
  if (!workspaceId) {
    throw new Error("workspaceId is required for TenantShardDO allocation");
  }

  if (input.pinnedShardKey?.trim()) {
    const parsed = parseTenantShardKey(input.pinnedShardKey, workspaceId);
    const existing = input.shards.find((s) => s.shardIndex === parsed.shardIndex);
    const pressure = existing
      ? evaluateShardPressure(existing.load, existing.state, input.policy).pressure
      : 0;
    return {
      shardKey: formatTenantShardKey(workspaceId, parsed.shardIndex),
      shardIndex: parsed.shardIndex,
      scaledOut: false,
      reason: "pinned",
      pressure,
      activeShardCount: Math.max(input.shards.length, 1),
    };
  }

  const policy = mergeAutoScalePolicy(input.policy);
  const tenantShards = input.shards
    .filter((s) => s.workspaceId === workspaceId)
    .sort((a, b) => a.shardIndex - b.shardIndex);

  if (tenantShards.length === 0) {
    return {
      shardKey: formatTenantShardKey(workspaceId, 0),
      shardIndex: 0,
      scaledOut: true,
      reason: "bootstrap_zero",
      pressure: 0,
      activeShardCount: 1,
    };
  }

  const assessed = tenantShards.map((shard) => ({
    shard,
    assessment: evaluateShardPressure(shard.load, shard.state, policy),
  }));

  const openCandidates = assessed.filter(
    ({ assessment }) => assessment.nextState === "open" && assessment.pressure < 1.0,
  );

  // Phase A: First-Fit packing on lowest shard index under packWatermark (scale-to-zero optimal).
  const packable = openCandidates.find(({ assessment }) => assessment.pressure < policy.packWatermark);
  if (packable) {
    return {
      shardKey: packable.shard.shardKey,
      shardIndex: packable.shard.shardIndex,
      scaledOut: false,
      reason: "first_fit_pack",
      pressure: packable.assessment.pressure,
      activeShardCount: tenantShards.length,
    };
  }

  // Phase B: Least-Loaded spread across remaining open shards during elevated bursts.
  if (openCandidates.length > 0) {
    let best = openCandidates[0]!;
    for (let i = 1; i < openCandidates.length; i += 1) {
      const candidate = openCandidates[i]!;
      if (
        candidate.assessment.pressure < best.assessment.pressure ||
        (candidate.assessment.pressure === best.assessment.pressure &&
          candidate.shard.shardIndex < best.shard.shardIndex)
      ) {
        best = candidate;
      }
    }
    return {
      shardKey: best.shard.shardKey,
      shardIndex: best.shard.shardIndex,
      scaledOut: false,
      reason: "least_loaded_spread",
      pressure: best.assessment.pressure,
      activeShardCount: tenantShards.length,
    };
  }

  // Phase C: All existing shards saturated/draining -> Auto Scale-Out to maxIndex + 1!
  const nextIndex = tenantShards[tenantShards.length - 1]!.shardIndex + 1;
  return {
    shardKey: formatTenantShardKey(workspaceId, nextIndex),
    shardIndex: nextIndex,
    scaledOut: true,
    reason: "auto_scale_out",
    pressure: 0,
    activeShardCount: tenantShards.length + 1,
  };
}
