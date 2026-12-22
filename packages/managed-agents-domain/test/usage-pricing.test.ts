import { describe, expect, it } from "vitest";
import {
  calculateVirtualUnitUsageCost,
  calculateWhiteBoxUsageSpend,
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
  type VirtualUnitPricingCatalog,
} from "../src/usage-pricing";
import type { ListPricing } from "../src/sessions/budget";

describe("white-box picodollar USD parsing and formatting", () => {
  it("parses exact USD decimals down to 1 picodollar with zero float drift", () => {
    expect(parseUsdToPico("0")).toBe(0n);
    expect(parseUsdToPico("1")).toBe(PICO_PER_USD);
    expect(parseUsdToPico("0.01")).toBe(10_000_000_000n);
    expect(parseUsdToPico("0.00005")).toBe(50_000_000n);
    expect(parseUsdToPico("0.000000000001")).toBe(1n);
    expect(parseUsdToPico("12.345678901234")).toBe(12_345_678_901_234n);
  });

  it("formats picodollars back to exact decimal USD strings", () => {
    expect(formatPicoAsUsd(0n)).toBe("0");
    expect(formatPicoAsUsd(PICO_PER_USD)).toBe("1");
    expect(formatPicoAsUsd(1_250_000_000_000n)).toBe("1.25");
    expect(formatPicoAsUsd(50_000_000n)).toBe("0.00005");
    expect(formatPicoAsUsd(1n)).toBe("0.000000000001");
  });

  it("rejects malformed or negative USD strings and unsigned bigints", () => {
    expect(() => parseUsdToPico("-1")).toThrow(/invalid USD price/);
    expect(() => parseUsdToPico("01.00")).toThrow(/invalid USD price/);
    expect(() => parseUsdToPico("1e-5")).toThrow(/invalid USD price/);
    expect(() => parseUsdToPico("0.0000000000001")).toThrow(/invalid USD price/);
    expect(() => parseUnsignedBigInt(-1)).toThrow(/non-negative/);
    expect(() => parseUnsignedBigInt(-1n)).toThrow(/non-negative/);
    expect(() => parseUnsignedBigInt("1.5")).toThrow(/non-negative/);
    expect(() => formatPicoAsUsd(-1n)).toThrow(/non-negative/);
  });
});

describe("virtual-unit pricing math", () => {
  it("computes exact integer picodollars for per-unit and scaled denominators with rounding modes", () => {
    // $0.003 per 60 seconds = $0.00005 per second
    expect(
      virtualUnitCostPico(60, { usd_per_units: "0.003", unit_quantity: 60 }),
    ).toBe(3_000_000_000n);
    expect(
      virtualUnitCostPico(1, { usd_per_units: "0.003", unit_quantity: 60 }),
    ).toBe(50_000_000n);

    // Non-terminating division: $0.01 / 3 units = 3_333_333_333.333... pico per unit
    expect(
      virtualUnitCostPico(1, { usd_per_units: "0.01", unit_quantity: 3, rounding: "floor" }),
    ).toBe(3_333_333_333n);
    expect(
      virtualUnitCostPico(1, { usd_per_units: "0.01", unit_quantity: 3, rounding: "half_up" }),
    ).toBe(3_333_333_333n);
    expect(
      virtualUnitCostPico(2, { usd_per_units: "0.01", unit_quantity: 3, rounding: "half_up" }),
    ).toBe(6_666_666_667n);
    expect(
      virtualUnitCostPico(1, { usd_per_units: "0.01", unit_quantity: 3, rounding: "ceil" }),
    ).toBe(3_333_333_334n);

    // Halfway tie on even denominator: 1 / 2 pico -> half_up rounds up to 1n, floor -> 0n
    expect(
      virtualUnitCostPico(1, { usd_per_units: "0.000000000001", unit_quantity: 2, rounding: "half_up" }),
    ).toBe(1n);
    expect(
      virtualUnitCostPico(1, { usd_per_units: "0.000000000001", unit_quantity: 2, rounding: "floor" }),
    ).toBe(0n);

    // Zero and negative counts clamp to 0n
    expect(virtualUnitCostPico(0, { usd_per_units: "1.00" })).toBe(0n);
    expect(virtualUnitCostPico(-5, { usd_per_units: "1.00" })).toBe(0n);
    expect(virtualUnitCostPico(-5n, { usd_per_units: "1.00" })).toBe(0n);
  });

  it("prices built-in and custom operator units deterministically and reports unpriced units", () => {
    const catalog: VirtualUnitPricingCatalog = {
      version: 1,
      currency: "USD",
      units: {
        sandbox_active_seconds: { usd_per_units: "0.003", unit_quantity: 60 },
        tool_invocations: { usd_per_units: "0.01", unit_quantity: 100 },
        custom_gpu_seconds: { usd_per_units: "0.02", unit_quantity: 1 },
      },
    };

    const breakdown = calculateVirtualUnitUsageCost(
      {
        tool_invocations: 250,
        sandbox_active_seconds: 120n,
        custom_gpu_seconds: 5,
        untracked_metric: 42,
        zero_metric: 0,
      },
      catalog,
    );

    expect(breakdown.lines).toEqual([
      { unit: "custom_gpu_seconds", quantity: 5n, costPico: 100_000_000_000n },
      { unit: "sandbox_active_seconds", quantity: 120n, costPico: 6_000_000_000n },
      { unit: "tool_invocations", quantity: 250n, costPico: 25_000_000_000n },
    ]);
    expect(breakdown.totalPico).toBe(131_000_000_000n);
    expect(breakdown.unpricedUnits).toEqual(["untracked_metric"]);
  });

  it("combines existing model token list prices with virtual-unit prices in exact picodollars", () => {
    const modelPricing: ListPricing = {
      version: 1,
      currency: "USD",
      input_per_mtok: "3",
      output_per_mtok: "15",
    };
    const virtualUnitPricing: VirtualUnitPricingCatalog = {
      version: 1,
      currency: "USD",
      units: {
        sandbox_active_seconds: { usd_per_units: "0.006", unit_quantity: 60 },
      },
    };

    const spend = calculateWhiteBoxUsageSpend({
      modelListCostPico: 500_000_000_000n, // $0.50 already accumulated
      tokenUsage: { input_tokens: 100_000, output_tokens: 10_000 }, // $0.30 + $0.15 = $0.45
      modelPricing,
      virtualUnits: { sandbox_active_seconds: 600 }, // 10 min * $0.006/min = $0.06
      virtualUnitPricing,
    });

    expect(spend.modelListCostPico).toBe(950_000_000_000n);
    expect(spend.virtualUnitsCostPico).toBe(60_000_000_000n);
    expect(spend.totalCostPico).toBe(1_010_000_000_000n);
    expect(formatPicoAsUsd(spend.totalCostPico)).toBe("1.01");
  });
});

describe("workspace quota policy parsing, windows, and evaluation", () => {
  it("parses strict JSON catalogs and policies (snake_case and camelCase)", () => {
    const catalog = parseVirtualUnitPricingCatalog(
      JSON.stringify({
        version: 1,
        currency: "USD",
        units: {
          sandbox_active_seconds: { usd_per_units: "0.003", unit_quantity: 60 },
        },
      }),
    );
    expect(catalog.units.sandbox_active_seconds).toEqual({
      usd_per_units: "0.003",
      unit_quantity: 60,
    });

    const policy = parseWorkspaceQuotaPolicy(
      JSON.stringify({
        window: { type: "rolling_seconds", seconds: 3600 },
        apply_to_local_runtime: true,
        default_limits: {
          max_total_spend_usd: "5.50",
          max_virtual_units: { sandbox_active_seconds: 1800, sessions_created: "10" },
        },
        workspaces: {
          ws_vip: { max_total_spend_pico: "100000000000000" },
          ws_exempt: null,
        },
        deny_response: {
          status: 402,
          error_type: "org_budget_exceeded",
          code: "workspace_cap",
          message: "Workspace spend limit reached",
          extra: { docs_url: "https://example.test/quotas" },
        },
      }),
    );

    expect(resolveEffectiveWorkspaceQuotaLimits(policy, "ws_default")).toEqual({
      maxTotalSpendPico: 5_500_000_000_000n,
      maxVirtualUnits: { sandbox_active_seconds: 1800n, sessions_created: 10n },
    });
    expect(resolveEffectiveWorkspaceQuotaLimits(policy, "ws_vip")).toEqual({
      maxTotalSpendPico: 100_000_000_000_000n,
      maxVirtualUnits: {},
    });
    expect(resolveEffectiveWorkspaceQuotaLimits(policy, "ws_exempt")).toBeNull();

    // Diagnostics serialization produces JSON-safe plain values (no BigInt).
    const serialized = serializeWorkspaceQuotaPolicyForDiagnostics(policy);
    expect(() => JSON.stringify(serialized)).not.toThrow();
  });

  it("rejects invalid catalogs, ambiguous caps, unknown keys, and non-error HTTP statuses", () => {
    expect(() => parseVirtualUnitPricingCatalog("{not-json")).toThrow(/valid JSON/);
    expect(() => parseVirtualUnitPricingCatalog({ version: 2, units: {} })).toThrow(/version must be 1/);
    expect(() => parseVirtualUnitPricingCatalog({ units: { a: { usd_per_units: "1", bogus: true } } })).toThrow(/unknown key/);
    expect(() =>
      parseWorkspaceQuotaPolicy({
        default_limits: { max_total_spend_pico: "100", max_total_spend_usd: "1" },
      }),
    ).toThrow(/ambiguous/);
    expect(() =>
      parseWorkspaceQuotaPolicy({
        deny_response: { status: 200 },
      }),
    ).toThrow(/between 400 and 599/);
    expect(() =>
      parseWorkspaceQuotaPolicy({
        window: { type: "rolling_seconds", seconds: 0 },
      }),
    ).toThrow(/positive integer/);
    expect(() => parseWorkspaceQuotaPolicy({ unknown_field: true })).toThrow(/unknown key/);
  });

  it("computes UTC quota window bounds accurately", () => {
    const now = new Date("2026-11-15T14:30:00.000Z");
    expect(resolveQuotaWindowBounds({ type: "total" }, now)).toEqual({});
    expect(resolveQuotaWindowBounds({ type: "rolling_seconds", seconds: 3600 }, now)).toEqual({
      sinceMs: Date.parse("2026-11-15T13:30:00.000Z"),
      untilMs: now.getTime() + 1,
    });
    expect(resolveQuotaWindowBounds({ type: "calendar_day_utc" }, now)).toEqual({
      sinceMs: Date.parse("2026-11-15T00:00:00.000Z"),
      untilMs: Date.parse("2026-11-16T00:00:00.000Z"),
    });
    expect(resolveQuotaWindowBounds({ type: "calendar_month_utc" }, now)).toEqual({
      sinceMs: Date.parse("2026-11-01T00:00:00.000Z"),
      untilMs: Date.parse("2026-12-01T00:00:00.000Z"),
    });
  });

  it("evaluates spend and virtual-unit caps and builds customizable deny responses", () => {
    const limits = normalizeWorkspaceQuotaLimits({
      maxTotalSpendUsd: "1.00",
      maxVirtualUnits: { tool_invocations: 50n },
    })!;
    const catalog: VirtualUnitPricingCatalog = {
      version: 1,
      currency: "USD",
      units: { sandbox_active_seconds: { usd_per_units: "0.01", unit_quantity: 10 } },
    };

    // Under quota -> admitted
    expect(
      evaluateWorkspaceQuota({
        modelListCostPico: 500_000_000_000n,
        virtualUnits: { sandbox_active_seconds: 100, tool_invocations: 49 }, // $0.10 virtual -> $0.60 total
        limits,
        virtualUnitPricing: catalog,
      }),
    ).toMatchObject({
      admitted: true,
      spend: { totalCostPico: 600_000_000_000n },
    });

    // Breached -> custom status, errorType, code, message, extra
    const denied = evaluateWorkspaceQuota({
      modelListCostPico: 800_000_000_000n,
      virtualUnits: { sandbox_active_seconds: 300, tool_invocations: 50 }, // $0.30 virtual -> $1.10 total
      limits,
      virtualUnitPricing: catalog,
      window: { type: "calendar_day_utc" },
      denyResponse: {
        status: 402,
        errorType: "workspace_budget_exhausted",
        code: "daily_spend_cap",
        message: "Daily workspace budget reached",
        extra: { retry_after_seconds: 3600 },
      },
    });
    expect(denied.admitted).toBe(false);
    if (!denied.admitted) {
      expect(denied.breaches).toHaveLength(2);
      expect(denied.denial.status).toBe(402);
      expect(denied.denial.code).toBe("daily_spend_cap");
      expect(denied.denial.body).toEqual({
        type: "error",
        error: {
          type: "workspace_budget_exhausted",
          message: "Daily workspace budget reached",
          code: "daily_spend_cap",
        },
        quota: {
          window: { type: "calendar_day_utc" },
          model_list_cost_pico: "800000000000",
          virtual_units_cost_pico: "300000000000",
          total_cost_pico: "1100000000000",
          total_cost_usd: "1.1",
          breaches: [
            {
              metric: "total_spend_pico",
              observed_pico: "1100000000000",
              limit_pico: "1000000000000",
              observed_usd: "1.1",
              limit_usd: "1",
            },
            {
              metric: "virtual_unit",
              unit: "tool_invocations",
              observed: "50",
              limit: "50",
            },
          ],
        },
        retry_after_seconds: 3600,
      });
    }

    // Full body override replaces envelope verbatim
    const verbatim = evaluateWorkspaceQuota({
      modelListCostPico: 2_000_000_000_000n,
      virtualUnits: {},
      limits,
      denyResponse: {
        status: 429,
        code: "custom_cap",
        message: "Custom cap",
        body: { ok: false, reason: "operator_quota_limit" },
        extra: { contact: "ops@example.test" },
      },
    });
    expect(verbatim.admitted).toBe(false);
    if (!verbatim.admitted) {
      expect(verbatim.denial.body).toEqual({
        ok: false,
        reason: "operator_quota_limit",
        contact: "ops@example.test",
      });
    }
  });
});
