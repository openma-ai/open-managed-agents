import { describe, expect, it } from "vitest";
import {
  allocateTenantShard,
  DEFAULT_TENANT_SHARD_AUTOSCALE_POLICY,
  evaluateShardPressure,
  formatTenantShardKey,
  parseTenantShardKey,
  type TenantShardDescriptor,
  type TenantShardLoadMetrics,
} from "../src/tenant-sharding";

function makeLoad(overrides: Partial<TenantShardLoadMetrics> = {}): TenantShardLoadMetrics {
  return {
    activeSessions: 0,
    inFlightSlots: 0,
    sqliteBytes: 0,
    hotCacheBytes: 0,
    totalSessions: 0,
    websocketCount: 0,
    ...overrides,
  };
}

function makeShard(
  workspaceId: string,
  shardIndex: number,
  overrides: {
    state?: "open" | "saturated" | "draining";
    load?: Partial<TenantShardLoadMetrics>;
  } = {},
): TenantShardDescriptor {
  return {
    workspaceId,
    shardIndex,
    shardKey: formatTenantShardKey(workspaceId, shardIndex),
    state: overrides.state ?? "open",
    load: makeLoad(overrides.load),
    updatedAtMs: 1_000,
  };
}

describe("Auto-Scaling Single-Tenant Sharding Algorithm (ADR 0019)", () => {
  it("enforces strict single-tenant shard key format and rejects cross-tenant pinned keys", () => {
    expect(formatTenantShardKey("ws_acme", 0)).toBe("ws_acme#0");
    expect(formatTenantShardKey("ws_acme", 12)).toBe("ws_acme#12");
    expect(parseTenantShardKey("ws_acme#3", "ws_acme")).toEqual({
      workspaceId: "ws_acme",
      shardIndex: 3,
    });

    expect(() => parseTenantShardKey("ws_evil#0", "ws_acme")).toThrow(/does not belong to tenant/);
    expect(() => parseTenantShardKey("ws_acme#abc", "ws_acme")).toThrow(/Invalid shard index/);
    expect(() =>
      allocateTenantShard({
        workspaceId: "ws_acme",
        shards: [],
        pinnedShardKey: "ws_other#0",
      }),
    ).toThrow(/does not belong to tenant/);
  });

  it("bootstraps #0 for a brand-new tenant and first-fit packs low traffic onto #0 for scale-to-zero savings", () => {
    const first = allocateTenantShard({ workspaceId: "ws_small", shards: [] });
    expect(first).toMatchObject({
      shardKey: "ws_small#0",
      shardIndex: 0,
      scaledOut: true,
      reason: "bootstrap_zero",
      activeShardCount: 1,
    });

    // Even when #0 and #1 both exist, low traffic packs onto #0 so #1 can stay hibernated at $0!
    const packed = allocateTenantShard({
      workspaceId: "ws_small",
      shards: [
        makeShard("ws_small", 0, { load: { activeSessions: 8 } }), // 25% pressure (< 0.75 packWatermark)
        makeShard("ws_small", 1, { load: { activeSessions: 0 } }),
      ],
    });
    expect(packed).toMatchObject({
      shardKey: "ws_small#0",
      shardIndex: 0,
      scaledOut: false,
      reason: "first_fit_pack",
    });
  });

  it("switches to least-loaded spread during elevated bursts before triggering auto scale-out", () => {
    // Both #0 (90% active) and #1 (80% active) are above packWatermark (75%) but below 100%.
    // Must spread burst onto least-loaded #1 instead of piling onto #0 or scaling prematurely.
    const spread = allocateTenantShard({
      workspaceId: "ws_burst",
      shards: [
        makeShard("ws_burst", 0, { load: { activeSessions: 29 } }), // 29/32 = 0.906
        makeShard("ws_burst", 1, { load: { activeSessions: 26 } }), // 26/32 = 0.8125
      ],
    });
    expect(spread).toMatchObject({
      shardKey: "ws_burst#1",
      shardIndex: 1,
      scaledOut: false,
      reason: "least_loaded_spread",
    });
  });

  it("auto-scales out monotonically across ANY saturated dimension (sessions, slots, SQLite, RAM, WS)", () => {
    const dims: Array<Partial<TenantShardLoadMetrics>> = [
      { activeSessions: DEFAULT_TENANT_SHARD_AUTOSCALE_POLICY.maxActiveSessions },
      { inFlightSlots: DEFAULT_TENANT_SHARD_AUTOSCALE_POLICY.maxInFlightSlots },
      { sqliteBytes: DEFAULT_TENANT_SHARD_AUTOSCALE_POLICY.maxSqliteBytes },
      { hotCacheBytes: DEFAULT_TENANT_SHARD_AUTOSCALE_POLICY.maxHotCacheBytes },
      { totalSessions: DEFAULT_TENANT_SHARD_AUTOSCALE_POLICY.maxTotalSessions },
      { websocketCount: DEFAULT_TENANT_SHARD_AUTOSCALE_POLICY.maxWebSockets },
    ];

    for (const load of dims) {
      const scaled = allocateTenantShard({
        workspaceId: "ws_scale",
        shards: [makeShard("ws_scale", 0, { load })],
      });
      expect(scaled).toMatchObject({
        shardKey: "ws_scale#1",
        shardIndex: 1,
        scaledOut: true,
        reason: "auto_scale_out",
        activeShardCount: 2,
      });
    }

    // Unbounded growth: once #0..#7 are saturated, automatically mints #8.
    const eightFull = Array.from({ length: 8 }, (_, idx) =>
      makeShard("ws_mega", idx, { load: { activeSessions: 32 } }),
    );
    const ninth = allocateTenantShard({ workspaceId: "ws_mega", shards: eightFull });
    expect(ninth).toMatchObject({
      shardKey: "ws_mega#8",
      shardIndex: 8,
      scaledOut: true,
      reason: "auto_scale_out",
      activeShardCount: 9,
    });
  });

  it("applies hysteresis (70% reopen) to prevent open/saturated flapping and permanently seals hard-full SQLite shards", () => {
    // Previously saturated shard at 80% load (> 70% reopenWatermark) STAYS saturated.
    const stillSaturated = evaluateShardPressure(
      makeLoad({ activeSessions: 26 }), // 26/32 = 81.25%
      "saturated",
    );
    expect(stillSaturated.nextState).toBe("saturated");

    // Once load drops to <= 70% (22/32 = 68.75%), hysteresis reopens the shard cleanly.
    const reopened = evaluateShardPressure(
      makeLoad({ activeSessions: 22 }),
      "saturated",
    );
    expect(reopened.nextState).toBe("open");

    // Hard SQLite seal (>= 6 GiB) permanently transitions shard to draining.
    const sealed = evaluateShardPressure(
      makeLoad({ sqliteBytes: 6 * 1024 * 1024 * 1024 }),
      "open",
    );
    expect(sealed.hardSealed).toBe(true);
    expect(sealed.nextState).toBe("draining");

    // Draining shard stays draining even if active sessions drop to 0, while pinned sessions still resolve to it!
    const staysDraining = evaluateShardPressure(makeLoad({ activeSessions: 0 }), "draining");
    expect(staysDraining.nextState).toBe("draining");

    const pinnedToDraining = allocateTenantShard({
      workspaceId: "ws_hyst",
      shards: [makeShard("ws_hyst", 0, { state: "draining" })],
      pinnedShardKey: "ws_hyst#0",
    });
    expect(pinnedToDraining).toMatchObject({
      shardKey: "ws_hyst#0",
      shardIndex: 0,
      scaledOut: false,
      reason: "pinned",
    });

    // Meanwhile a new session skips draining #0 and auto-scales to #1.
    const newSession = allocateTenantShard({
      workspaceId: "ws_hyst",
      shards: [makeShard("ws_hyst", 0, { state: "draining" })],
    });
    expect(newSession).toMatchObject({
      shardKey: "ws_hyst#1",
      shardIndex: 1,
      scaledOut: true,
      reason: "auto_scale_out",
    });
  });
});
