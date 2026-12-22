// White-box usage pricing and workspace quota evaluation.
//
// Pure, deterministic integer-picodollar (1e-12 USD) math for:
//   - Existing model token list prices (`ListPricing` / `requestListCostPico`)
//   - Operator-defined virtual-unit prices (sandbox compute seconds, tool
//     invocations, session creations, or arbitrary custom unit keys)
//   - Optional per-workspace spend and unit-count quotas over configurable
//     UTC windows, with customizable HTTP deny status and JSON response body
//
// Zero I/O, zero floating-point drift, zero external dependencies.

import {
  requestListCostPico,
  type ListPricing,
  type TokenUsage,
} from "./sessions/budget";

/** Exact number of picodollars in 1 USD (10^12). */
export const PICO_PER_USD = 1_000_000_000_000n;

const USD_PICO_DECIMAL = /^(0|[1-9]\d*)(?:\.(\d{1,12}))?$/;
const UNSIGNED_INTEGER_STRING = /^(0|[1-9]\d*)$/;

/**
 * Well-known virtual unit names emitted by OpenMA runtimes and session
 * projections. Operators may also define arbitrary custom unit names.
 */
export const WELL_KNOWN_VIRTUAL_UNITS = [
  "sandbox_active_seconds",
  "session_alive_seconds",
  "browser_active_seconds",
  "session_active_seconds",
  "sessions_created",
  "tool_invocations",
  "web_fetch_requests",
  "web_search_requests",
  "input_tokens",
  "output_tokens",
  "cache_read_input_tokens",
  "cache_creation_input_tokens",
] as const;

export type WellKnownVirtualUnit = (typeof WELL_KNOWN_VIRTUAL_UNITS)[number];

export type VirtualUnitRounding = "floor" | "half_up" | "ceil";

/**
 * Exact rational USD price for a single virtual unit key:
 * `usd_per_units` USD per `unit_quantity` units (default 1).
 */
export interface VirtualUnitPriceRule {
  /** Non-negative decimal USD string (up to 12 fraction digits), e.g. "0.00005" or "0.003". */
  usd_per_units: string;
  /** Positive integer denominator: how many units `usd_per_units` covers (default 1). */
  unit_quantity?: number;
  /** Rounding mode when `(quantity * unitPricePico)` is not divisible by `unit_quantity` (default "half_up"). */
  rounding?: VirtualUnitRounding;
}

/** Versioned operator catalog mapping virtual unit names to exact USD price rules. */
export interface VirtualUnitPricingCatalog {
  version: 1;
  currency: "USD";
  effective_at?: string;
  units: Readonly<Record<string, VirtualUnitPriceRule>>;
}

export const EMPTY_VIRTUAL_UNIT_PRICING_CATALOG: VirtualUnitPricingCatalog = Object.freeze({
  version: 1,
  currency: "USD",
  units: Object.freeze({}),
});

export interface VirtualUnitCostLine {
  unit: string;
  quantity: bigint;
  costPico: bigint;
}

export interface VirtualUnitUsageCostBreakdown {
  totalPico: bigint;
  lines: readonly VirtualUnitCostLine[];
  unpricedUnits: readonly string[];
}

export interface WhiteBoxUsageSpendInput {
  /** Pre-accumulated model list cost in picodollars (e.g. summed `list_cost_pico`). */
  modelListCostPico?: bigint;
  /** Optional incremental model token usage priced with `modelPricing`. */
  tokenUsage?: TokenUsage;
  /** Model token list pricing (same contract as model-card pricing). */
  modelPricing?: ListPricing | null;
  /** Accumulated virtual-unit counts keyed by unit name. */
  virtualUnits?: Readonly<Record<string, number | bigint>>;
  /** Operator-configured virtual-unit pricing catalog. */
  virtualUnitPricing?: VirtualUnitPricingCatalog | null;
}

export interface WhiteBoxSpendSummary {
  /** Model token list cost in picodollars. */
  modelListCostPico: bigint;
  /** Virtual-unit cost in picodollars. */
  virtualUnitsCostPico: bigint;
  /** Combined spend in picodollars (`modelListCostPico + virtualUnitsCostPico`). */
  totalCostPico: bigint;
  /** Per-unit cost breakdown for every priced virtual unit with non-zero usage. */
  virtualUnitLines: readonly VirtualUnitCostLine[];
  /** Non-zero virtual units that had no price rule in the catalog. */
  unpricedVirtualUnits: readonly string[];
}

/** Parse a non-negative decimal USD string (up to 12 fraction digits) into exact picodollars. */
export function parseUsdToPico(value: string): bigint {
  if (typeof value !== "string") {
    throw new Error(`invalid USD price: expected a decimal string`);
  }
  const match = USD_PICO_DECIMAL.exec(value);
  if (!match) {
    throw new Error(
      `invalid USD price "${value}": expected a non-negative decimal with at most 12 fraction digits`,
    );
  }
  const whole = BigInt(match[1]);
  const fraction = BigInt((match[2] ?? "").padEnd(12, "0"));
  return whole * PICO_PER_USD + fraction;
}

/** Parse a non-negative integer value (bigint, safe integer number, or unsigned integer string). */
export function parseUnsignedBigInt(value: string | number | bigint, label = "value"): bigint {
  if (typeof value === "bigint") {
    if (value < 0n) throw new Error(`invalid ${label}: must be non-negative`);
    return value;
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value) || !Number.isInteger(value) || value < 0 || !Number.isSafeInteger(value)) {
      throw new Error(`invalid ${label}: expected a non-negative safe integer`);
    }
    return BigInt(value);
  }
  if (typeof value === "string" && UNSIGNED_INTEGER_STRING.test(value)) {
    return BigInt(value);
  }
  throw new Error(`invalid ${label}: expected a non-negative integer`);
}

/** Format non-negative picodollars as an exact decimal USD string without floating-point math. */
export function formatPicoAsUsd(pico: bigint): string {
  if (pico < 0n) {
    throw new Error(`invalid picodollar amount: must be non-negative`);
  }
  const whole = pico / PICO_PER_USD;
  const fraction = pico % PICO_PER_USD;
  if (fraction === 0n) return whole.toString();
  const padded = fraction.toString().padStart(12, "0").replace(/0+$/u, "");
  return `${whole.toString()}.${padded}`;
}

function normalizeUnitQuantityInput(quantity: number | bigint, unitLabel: string): bigint {
  if (typeof quantity === "bigint") {
    return quantity > 0n ? quantity : 0n;
  }
  if (!Number.isFinite(quantity)) {
    throw new Error(`invalid usage quantity for "${unitLabel}": must be finite`);
  }
  if (quantity <= 0) return 0n;
  return BigInt(Math.trunc(quantity));
}

function validatePositiveUnitDenominator(value: number | undefined, unitLabel: string): bigint {
  if (value === undefined) return 1n;
  if (typeof value !== "number" || !Number.isFinite(value) || !Number.isInteger(value) || value <= 0 || !Number.isSafeInteger(value)) {
    throw new Error(`invalid unit_quantity for "${unitLabel}": expected a positive integer`);
  }
  return BigInt(value);
}

function validateRounding(value: string | undefined, unitLabel: string): VirtualUnitRounding {
  if (value === undefined) return "half_up";
  if (value === "floor" || value === "half_up" || value === "ceil") return value;
  throw new Error(`invalid rounding "${value}" for "${unitLabel}": expected "floor", "half_up", or "ceil"`);
}

/** Compute exact integer picodollar cost for `quantity` units under `rule`. */
export function virtualUnitCostPico(
  quantity: number | bigint,
  rule: VirtualUnitPriceRule,
  unitLabel = "virtual_unit",
): bigint {
  const q = normalizeUnitQuantityInput(quantity, unitLabel);
  const pricePico = parseUsdToPico(rule.usd_per_units);
  const denom = validatePositiveUnitDenominator(rule.unit_quantity, unitLabel);
  const rounding = validateRounding(rule.rounding, unitLabel);
  if (q === 0n || pricePico === 0n) return 0n;

  const numerator = q * pricePico;
  if (denom === 1n) return numerator;
  if (rounding === "floor") return numerator / denom;
  if (rounding === "ceil") return (numerator + denom - 1n) / denom;
  // Exact half-up for both even and odd denominators: floor((2*n + d) / (2*d)).
  return (numerator * 2n + denom) / (2n * denom);
}

/** Price a map of virtual-unit usage counts against a catalog with deterministic sorted output. */
export function calculateVirtualUnitUsageCost(
  usage: Readonly<Record<string, number | bigint>>,
  catalog: VirtualUnitPricingCatalog | null | undefined,
): VirtualUnitUsageCostBreakdown {
  const rules = catalog?.units ?? {};
  const lines: VirtualUnitCostLine[] = [];
  const unpricedUnits: string[] = [];
  let totalPico = 0n;

  for (const unit of Object.keys(usage).sort()) {
    const raw = usage[unit];
    if (raw === undefined) continue;
    const quantity = normalizeUnitQuantityInput(raw, unit);
    if (quantity === 0n) continue;
    const rule = rules[unit];
    if (!rule) {
      unpricedUnits.push(unit);
      continue;
    }
    const costPico = virtualUnitCostPico(quantity, rule, unit);
    totalPico += costPico;
    lines.push({ unit, quantity, costPico });
  }

  return { totalPico, lines, unpricedUnits };
}

/** Combine model list cost and virtual-unit cost into one deterministic picodollar spend summary. */
export function calculateWhiteBoxUsageSpend(
  input: WhiteBoxUsageSpendInput,
): WhiteBoxSpendSummary {
  const baseModelPico = input.modelListCostPico === undefined
    ? 0n
    : parseUnsignedBigInt(input.modelListCostPico, "modelListCostPico");
  const incrementalModelPico = input.tokenUsage && input.modelPricing
    ? requestListCostPico(input.tokenUsage, input.modelPricing)
    : 0n;
  const modelListCostPico = baseModelPico + incrementalModelPico;

  const virtualBreakdown = input.virtualUnits
    ? calculateVirtualUnitUsageCost(input.virtualUnits, input.virtualUnitPricing)
    : { totalPico: 0n, lines: [], unpricedUnits: [] };

  return {
    modelListCostPico,
    virtualUnitsCostPico: virtualBreakdown.totalPico,
    totalCostPico: modelListCostPico + virtualBreakdown.totalPico,
    virtualUnitLines: virtualBreakdown.lines,
    unpricedVirtualUnits: virtualBreakdown.unpricedUnits,
  };
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function parseJsonOrObject(raw: unknown, label: string): Record<string, unknown> {
  let value = raw;
  if (typeof value === "string") {
    try {
      value = JSON.parse(value);
    } catch (error) {
      throw new Error(
        `${label} must be valid JSON: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  if (!isPlainRecord(value)) {
    throw new Error(`${label} must be a JSON object`);
  }
  return value;
}

const VIRTUAL_UNIT_RULE_KEYS = new Set(["usd_per_units", "unit_quantity", "rounding"]);
const VIRTUAL_UNIT_CATALOG_KEYS = new Set(["version", "currency", "effective_at", "units"]);

/** Parse and strictly validate a `VirtualUnitPricingCatalog` from JSON or a plain object. */
export function parseVirtualUnitPricingCatalog(
  raw: unknown,
  label = "virtual unit pricing catalog",
): VirtualUnitPricingCatalog {
  const obj = parseJsonOrObject(raw, label);
  for (const key of Object.keys(obj)) {
    if (!VIRTUAL_UNIT_CATALOG_KEYS.has(key)) {
      throw new Error(`${label}: unknown key "${key}"`);
    }
  }
  if (obj.version !== undefined && obj.version !== 1) {
    throw new Error(`${label}: version must be 1`);
  }
  if (obj.currency !== undefined && obj.currency !== "USD") {
    throw new Error(`${label}: currency must be "USD"`);
  }
  if (obj.effective_at !== undefined && typeof obj.effective_at !== "string") {
    throw new Error(`${label}: effective_at must be a string`);
  }
  const rawUnits = obj.units;
  if (!isPlainRecord(rawUnits)) {
    throw new Error(`${label}: units must be an object mapping unit names to price rules`);
  }
  const units: Record<string, VirtualUnitPriceRule> = {};
  for (const [unit, rawRule] of Object.entries(rawUnits)) {
    if (unit.trim().length === 0) {
      throw new Error(`${label}: unit name must be non-empty`);
    }
    if (!isPlainRecord(rawRule)) {
      throw new Error(`${label}: price rule for "${unit}" must be an object`);
    }
    for (const key of Object.keys(rawRule)) {
      if (!VIRTUAL_UNIT_RULE_KEYS.has(key)) {
        throw new Error(`${label}: unknown key "${key}" in price rule for "${unit}"`);
      }
    }
    if (typeof rawRule.usd_per_units !== "string") {
      throw new Error(`${label}: price rule for "${unit}" requires string usd_per_units`);
    }
    parseUsdToPico(rawRule.usd_per_units);
    const unitQuantity = rawRule.unit_quantity;
    if (unitQuantity !== undefined) {
      validatePositiveUnitDenominator(unitQuantity as number, unit);
    }
    const rounding = rawRule.rounding;
    if (rounding !== undefined) {
      if (typeof rounding !== "string") {
        throw new Error(`${label}: rounding for "${unit}" must be a string`);
      }
      validateRounding(rounding, unit);
    }
    units[unit] = {
      usd_per_units: rawRule.usd_per_units,
      ...(unitQuantity !== undefined && { unit_quantity: unitQuantity as number }),
      ...(rounding !== undefined && { rounding: rounding as VirtualUnitRounding }),
    };
  }
  return {
    version: 1,
    currency: "USD",
    ...(obj.effective_at !== undefined && { effective_at: obj.effective_at }),
    units,
  };
}

// ─── White-box workspace quota policy & pure evaluation ────────────────────

export type WorkspaceQuotaWindow =
  | { type: "total" }
  | { type: "rolling_seconds"; seconds: number }
  | { type: "calendar_day_utc" }
  | { type: "calendar_month_utc" };

export interface WorkspaceQuotaLimits {
  /** Maximum combined spend (`modelListCostPico + virtualUnitsCostPico`) in picodollars. */
  maxTotalSpendPico?: bigint;
  /** Alternative decimal USD cap for combined spend (converted via `parseUsdToPico`). */
  maxTotalSpendUsd?: string;
  /** Maximum model token list cost in picodollars. */
  maxModelListCostPico?: bigint;
  /** Alternative decimal USD cap for model token list cost. */
  maxModelListCostUsd?: string;
  /** Maximum virtual-unit spend in picodollars. */
  maxVirtualUnitsSpendPico?: bigint;
  /** Alternative decimal USD cap for virtual-unit spend. */
  maxVirtualUnitsSpendUsd?: string;
  /** Per-unit hard caps on accumulated virtual-unit counts (independent of spend). */
  maxVirtualUnits?: Readonly<Record<string, bigint>>;
}

export interface NormalizedWorkspaceQuotaLimits {
  maxTotalSpendPico?: bigint;
  maxModelListCostPico?: bigint;
  maxVirtualUnitsSpendPico?: bigint;
  maxVirtualUnits: Readonly<Record<string, bigint>>;
}

export interface WorkspaceQuotaDenyResponseConfig {
  /** HTTP status code (400..599). Default: 429. */
  status?: number;
  /** Error type inside the default JSON envelope. Default: "workspace_quota_exceeded". */
  errorType?: string;
  /** Machine-readable code (default: `errorType`). */
  code?: string;
  /** Human-readable deny message override. */
  message?: string;
  /** Extra top-level JSON properties merged into the deny response body. */
  extra?: Readonly<Record<string, unknown>>;
  /** Complete JSON response body override (replaces the default envelope when set). */
  body?: Readonly<Record<string, unknown>>;
}

export interface WorkspaceQuotaPolicy {
  /** Window over which workspace usage is aggregated (default `{ type: "total" }`). */
  window?: WorkspaceQuotaWindow;
  /** Default limits applied to every workspace unless overridden in `workspaces`. */
  defaultLimits?: WorkspaceQuotaLimits;
  /** Per-workspace overrides keyed by `workspaceId`; `null` explicitly exempts a workspace. */
  workspaces?: Readonly<Record<string, WorkspaceQuotaLimits | null>>;
  /** Optional virtual-unit pricing catalog used when evaluating spend caps. */
  virtualUnitPricing?: VirtualUnitPricingCatalog;
  /** Whether `isLocalRuntime` sessions are checked against workspace quotas (default `false`). */
  applyToLocalRuntime?: boolean;
  /** Optional custom HTTP deny status and JSON response body when over quota. */
  denyResponse?: WorkspaceQuotaDenyResponseConfig;
}

export type WorkspaceQuotaBreach =
  | {
      metric: "total_spend_pico" | "model_list_cost_pico" | "virtual_units_spend_pico";
      observedPico: bigint;
      limitPico: bigint;
    }
  | {
      metric: "virtual_unit";
      unit: string;
      observed: bigint;
      limit: bigint;
    };

export interface WorkspaceQuotaDenial {
  status: number;
  message: string;
  code: string;
  body: Record<string, unknown>;
}

export type WorkspaceQuotaEvaluation =
  | {
      admitted: true;
      window: WorkspaceQuotaWindow;
      spend: WhiteBoxSpendSummary;
    }
  | {
      admitted: false;
      window: WorkspaceQuotaWindow;
      spend: WhiteBoxSpendSummary;
      breaches: readonly WorkspaceQuotaBreach[];
      denial: WorkspaceQuotaDenial;
    };

function resolveSpendCap(
  pico: bigint | undefined,
  usd: string | undefined,
  label: string,
): bigint | undefined {
  if (pico !== undefined && usd !== undefined) {
    throw new Error(`ambiguous ${label}: specify either picodollars or USD, not both`);
  }
  if (pico !== undefined) return parseUnsignedBigInt(pico, label);
  if (usd !== undefined) return parseUsdToPico(usd);
  return undefined;
}

/** Normalize limits into integer picodollars and unit bigints, or null if no cap is configured. */
export function normalizeWorkspaceQuotaLimits(
  limits: WorkspaceQuotaLimits | null | undefined,
): NormalizedWorkspaceQuotaLimits | null {
  if (!limits) return null;
  const maxTotalSpendPico = resolveSpendCap(
    limits.maxTotalSpendPico,
    limits.maxTotalSpendUsd,
    "maxTotalSpend",
  );
  const maxModelListCostPico = resolveSpendCap(
    limits.maxModelListCostPico,
    limits.maxModelListCostUsd,
    "maxModelListCost",
  );
  const maxVirtualUnitsSpendPico = resolveSpendCap(
    limits.maxVirtualUnitsSpendPico,
    limits.maxVirtualUnitsSpendUsd,
    "maxVirtualUnitsSpend",
  );
  const maxVirtualUnits: Record<string, bigint> = {};
  if (limits.maxVirtualUnits) {
    for (const [unit, rawCap] of Object.entries(limits.maxVirtualUnits)) {
      if (unit.trim().length === 0) {
        throw new Error("maxVirtualUnits unit name must be non-empty");
      }
      maxVirtualUnits[unit] = parseUnsignedBigInt(rawCap, `maxVirtualUnits.${unit}`);
    }
  }
  const hasAnyLimit =
    maxTotalSpendPico !== undefined
    || maxModelListCostPico !== undefined
    || maxVirtualUnitsSpendPico !== undefined
    || Object.keys(maxVirtualUnits).length > 0;
  if (!hasAnyLimit) return null;
  return {
    ...(maxTotalSpendPico !== undefined && { maxTotalSpendPico }),
    ...(maxModelListCostPico !== undefined && { maxModelListCostPico }),
    ...(maxVirtualUnitsSpendPico !== undefined && { maxVirtualUnitsSpendPico }),
    maxVirtualUnits,
  };
}

/** Resolve the active limits for `workspaceId`, or `null` when admit-all applies. */
export function resolveEffectiveWorkspaceQuotaLimits(
  policy: WorkspaceQuotaPolicy | null | undefined,
  workspaceId: string,
): NormalizedWorkspaceQuotaLimits | null {
  if (!policy) return null;
  if (policy.workspaces && Object.prototype.hasOwnProperty.call(policy.workspaces, workspaceId)) {
    return normalizeWorkspaceQuotaLimits(policy.workspaces[workspaceId]);
  }
  return normalizeWorkspaceQuotaLimits(policy.defaultLimits);
}

/**
 * Compute inclusive `sinceMs` and exclusive `untilMs` UTC bounds for a quota window.
 *
 * - `total`: unbounded (`{}`) so every recorded usage row is included.
 * - `rolling_seconds`: `[now - seconds*1000, now + 1)` (includes same-ms writes).
 * - `calendar_day_utc`: `[00:00:00.000Z, next day 00:00:00.000Z)`.
 * - `calendar_month_utc`: `[1st 00:00:00.000Z, next month 1st 00:00:00.000Z)`.
 */
export function resolveQuotaWindowBounds(
  window: WorkspaceQuotaWindow,
  now: Date,
): { sinceMs?: number; untilMs?: number } {
  const nowMs = now.getTime();
  if (window.type === "total") return {};
  if (window.type === "rolling_seconds") {
    if (!Number.isFinite(window.seconds) || !Number.isInteger(window.seconds) || window.seconds <= 0) {
      throw new Error("rolling_seconds window requires a positive integer seconds value");
    }
    return { sinceMs: nowMs - window.seconds * 1_000, untilMs: nowMs + 1 };
  }
  if (window.type === "calendar_day_utc") {
    return {
      sinceMs: Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()),
      untilMs: Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1),
    };
  }
  return {
    sinceMs: Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1),
    untilMs: Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1),
  };
}

function describeBreach(breach: WorkspaceQuotaBreach): string {
  if (breach.metric === "virtual_unit") {
    return `${breach.unit} reached ${breach.observed.toString()} / ${breach.limit.toString()}`;
  }
  return `${breach.metric} reached ${breach.observedPico.toString()} / ${breach.limitPico.toString()} ($${formatPicoAsUsd(breach.observedPico)} / $${formatPicoAsUsd(breach.limitPico)} USD)`;
}

function serializeBreach(breach: WorkspaceQuotaBreach): Record<string, unknown> {
  if (breach.metric === "virtual_unit") {
    return {
      metric: breach.metric,
      unit: breach.unit,
      observed: breach.observed.toString(),
      limit: breach.limit.toString(),
    };
  }
  return {
    metric: breach.metric,
    observed_pico: breach.observedPico.toString(),
    limit_pico: breach.limitPico.toString(),
    observed_usd: formatPicoAsUsd(breach.observedPico),
    limit_usd: formatPicoAsUsd(breach.limitPico),
  };
}

function validateDenyStatus(status: number | undefined): number {
  if (status === undefined) return 429;
  if (!Number.isInteger(status) || status < 400 || status > 599) {
    throw new Error(`invalid deny status ${String(status)}: expected an integer HTTP error status between 400 and 599`);
  }
  return status;
}

/** Build the HTTP status and JSON body for a workspace quota refusal. */
export function buildWorkspaceQuotaDenial(input: {
  breaches: readonly WorkspaceQuotaBreach[];
  spend: WhiteBoxSpendSummary;
  window: WorkspaceQuotaWindow;
  denyResponse?: WorkspaceQuotaDenyResponseConfig;
}): WorkspaceQuotaDenial {
  const cfg = input.denyResponse;
  const status = validateDenyStatus(cfg?.status);
  const errorType = cfg?.errorType?.trim() || "workspace_quota_exceeded";
  const code = cfg?.code?.trim() || errorType;
  const message = cfg?.message?.trim()
    || `Workspace usage quota exceeded: ${input.breaches.map(describeBreach).join("; ")}`;

  if (cfg?.body !== undefined) {
    return {
      status,
      message,
      code,
      body: {
        ...cfg.body,
        ...(cfg.extra ?? {}),
      },
    };
  }

  return {
    status,
    message,
    code,
    body: {
      type: "error",
      error: {
        type: errorType,
        message,
        code,
      },
      quota: {
        window: input.window.type === "rolling_seconds"
          ? { type: input.window.type, seconds: input.window.seconds }
          : { type: input.window.type },
        model_list_cost_pico: input.spend.modelListCostPico.toString(),
        virtual_units_cost_pico: input.spend.virtualUnitsCostPico.toString(),
        total_cost_pico: input.spend.totalCostPico.toString(),
        total_cost_usd: formatPicoAsUsd(input.spend.totalCostPico),
        breaches: input.breaches.map(serializeBreach),
      },
      ...(cfg?.extra ?? {}),
    },
  };
}

/** Evaluate observed workspace usage against normalized limits with zero I/O. */
export function evaluateWorkspaceQuota(input: {
  modelListCostPico: bigint;
  virtualUnits: Readonly<Record<string, number | bigint>>;
  limits: NormalizedWorkspaceQuotaLimits;
  virtualUnitPricing?: VirtualUnitPricingCatalog | null;
  window?: WorkspaceQuotaWindow;
  denyResponse?: WorkspaceQuotaDenyResponseConfig;
}): WorkspaceQuotaEvaluation {
  const window: WorkspaceQuotaWindow = input.window ?? { type: "total" };
  const spend = calculateWhiteBoxUsageSpend({
    modelListCostPico: input.modelListCostPico,
    virtualUnits: input.virtualUnits,
    virtualUnitPricing: input.virtualUnitPricing,
  });

  const breaches: WorkspaceQuotaBreach[] = [];
  if (
    input.limits.maxTotalSpendPico !== undefined
    && spend.totalCostPico >= input.limits.maxTotalSpendPico
  ) {
    breaches.push({
      metric: "total_spend_pico",
      observedPico: spend.totalCostPico,
      limitPico: input.limits.maxTotalSpendPico,
    });
  }
  if (
    input.limits.maxModelListCostPico !== undefined
    && spend.modelListCostPico >= input.limits.maxModelListCostPico
  ) {
    breaches.push({
      metric: "model_list_cost_pico",
      observedPico: spend.modelListCostPico,
      limitPico: input.limits.maxModelListCostPico,
    });
  }
  if (
    input.limits.maxVirtualUnitsSpendPico !== undefined
    && spend.virtualUnitsCostPico >= input.limits.maxVirtualUnitsSpendPico
  ) {
    breaches.push({
      metric: "virtual_units_spend_pico",
      observedPico: spend.virtualUnitsCostPico,
      limitPico: input.limits.maxVirtualUnitsSpendPico,
    });
  }
  for (const unit of Object.keys(input.limits.maxVirtualUnits).sort()) {
    const limit = input.limits.maxVirtualUnits[unit]!;
    const rawObserved = input.virtualUnits[unit];
    const observed = rawObserved === undefined
      ? 0n
      : normalizeUnitQuantityInput(rawObserved, unit);
    if (observed >= limit) {
      breaches.push({
        metric: "virtual_unit",
        unit,
        observed,
        limit,
      });
    }
  }

  if (breaches.length === 0) {
    return { admitted: true, window, spend };
  }

  return {
    admitted: false,
    window,
    spend,
    breaches,
    denial: buildWorkspaceQuotaDenial({
      breaches,
      spend,
      window,
      denyResponse: input.denyResponse,
    }),
  };
}

// ─── Config parsing & diagnostics serialization ────────────────────────────

const WINDOW_KEYS = new Set(["type", "seconds"]);
const LIMITS_KEYS = new Set([
  "max_total_spend_pico",
  "maxTotalSpendPico",
  "max_total_spend_usd",
  "maxTotalSpendUsd",
  "max_model_list_cost_pico",
  "maxModelListCostPico",
  "max_model_list_cost_usd",
  "maxModelListCostUsd",
  "max_virtual_units_spend_pico",
  "maxVirtualUnitsSpendPico",
  "max_virtual_units_spend_usd",
  "maxVirtualUnitsSpendUsd",
  "max_virtual_units",
  "maxVirtualUnits",
]);
const DENY_RESPONSE_KEYS = new Set([
  "status",
  "error_type",
  "errorType",
  "code",
  "message",
  "extra",
  "body",
]);
const POLICY_KEYS = new Set([
  "window",
  "default_limits",
  "defaultLimits",
  "workspaces",
  "virtual_unit_pricing",
  "virtualUnitPricing",
  "apply_to_local_runtime",
  "applyToLocalRuntime",
  "deny_response",
  "denyResponse",
]);

function pickAlias<T>(
  obj: Record<string, unknown>,
  snakeKey: string,
  camelKey: string,
  label: string,
): T | undefined {
  const hasSnake = obj[snakeKey] !== undefined;
  const hasCamel = obj[camelKey] !== undefined;
  if (hasSnake && hasCamel) {
    throw new Error(`${label}: specify either "${snakeKey}" or "${camelKey}", not both`);
  }
  return (hasSnake ? obj[snakeKey] : obj[camelKey]) as T | undefined;
}

function parseWindow(raw: unknown, label: string): WorkspaceQuotaWindow {
  if (typeof raw === "string") {
    if (raw === "total" || raw === "calendar_day_utc" || raw === "calendar_month_utc") {
      return { type: raw };
    }
    throw new Error(
      `${label}.window: unsupported window "${raw}" (expected "total", "calendar_day_utc", "calendar_month_utc", or { type: "rolling_seconds", seconds })`,
    );
  }
  if (!isPlainRecord(raw)) {
    throw new Error(`${label}.window must be a string or object`);
  }
  for (const key of Object.keys(raw)) {
    if (!WINDOW_KEYS.has(key)) {
      throw new Error(`${label}.window: unknown key "${key}"`);
    }
  }
  if (raw.type === "total" || raw.type === "calendar_day_utc" || raw.type === "calendar_month_utc") {
    if (raw.seconds !== undefined) {
      throw new Error(`${label}.window: seconds is only valid for rolling_seconds`);
    }
    return { type: raw.type };
  }
  if (raw.type === "rolling_seconds") {
    if (
      typeof raw.seconds !== "number"
      || !Number.isFinite(raw.seconds)
      || !Number.isInteger(raw.seconds)
      || raw.seconds <= 0
    ) {
      throw new Error(`${label}.window.seconds must be a positive integer`);
    }
    return { type: "rolling_seconds", seconds: raw.seconds };
  }
  throw new Error(`${label}.window.type must be "total", "rolling_seconds", "calendar_day_utc", or "calendar_month_utc"`);
}

function parseLimits(raw: unknown, label: string): WorkspaceQuotaLimits {
  if (!isPlainRecord(raw)) {
    throw new Error(`${label} must be an object`);
  }
  for (const key of Object.keys(raw)) {
    if (!LIMITS_KEYS.has(key)) {
      throw new Error(`${label}: unknown key "${key}"`);
    }
  }
  const rawTotalPico = pickAlias<string | number | bigint>(raw, "max_total_spend_pico", "maxTotalSpendPico", label);
  const rawTotalUsd = pickAlias<string>(raw, "max_total_spend_usd", "maxTotalSpendUsd", label);
  const rawModelPico = pickAlias<string | number | bigint>(raw, "max_model_list_cost_pico", "maxModelListCostPico", label);
  const rawModelUsd = pickAlias<string>(raw, "max_model_list_cost_usd", "maxModelListCostUsd", label);
  const rawVirtualPico = pickAlias<string | number | bigint>(raw, "max_virtual_units_spend_pico", "maxVirtualUnitsSpendPico", label);
  const rawVirtualUsd = pickAlias<string>(raw, "max_virtual_units_spend_usd", "maxVirtualUnitsSpendUsd", label);
  const rawVirtualUnits = pickAlias<unknown>(raw, "max_virtual_units", "maxVirtualUnits", label);

  const limits: WorkspaceQuotaLimits = {
    ...(rawTotalPico !== undefined && { maxTotalSpendPico: parseUnsignedBigInt(rawTotalPico, `${label}.max_total_spend_pico`) }),
    ...(rawTotalUsd !== undefined && { maxTotalSpendUsd: rawTotalUsd }),
    ...(rawModelPico !== undefined && { maxModelListCostPico: parseUnsignedBigInt(rawModelPico, `${label}.max_model_list_cost_pico`) }),
    ...(rawModelUsd !== undefined && { maxModelListCostUsd: rawModelUsd }),
    ...(rawVirtualPico !== undefined && { maxVirtualUnitsSpendPico: parseUnsignedBigInt(rawVirtualPico, `${label}.max_virtual_units_spend_pico`) }),
    ...(rawVirtualUsd !== undefined && { maxVirtualUnitsSpendUsd: rawVirtualUsd }),
  };

  if (rawVirtualUnits !== undefined) {
    if (!isPlainRecord(rawVirtualUnits)) {
      throw new Error(`${label}.max_virtual_units must be an object`);
    }
    const parsedUnits: Record<string, bigint> = {};
    for (const [unit, value] of Object.entries(rawVirtualUnits)) {
      if (unit.trim().length === 0) {
        throw new Error(`${label}.max_virtual_units: unit name must be non-empty`);
      }
      parsedUnits[unit] = parseUnsignedBigInt(value as string | number | bigint, `${label}.max_virtual_units.${unit}`);
    }
    limits.maxVirtualUnits = parsedUnits;
  }

  // Validate mutual-exclusion and decimal USD syntax eagerly.
  normalizeWorkspaceQuotaLimits(limits);
  return limits;
}

function parseDenyResponse(raw: unknown, label: string): WorkspaceQuotaDenyResponseConfig {
  if (!isPlainRecord(raw)) {
    throw new Error(`${label}.deny_response must be an object`);
  }
  for (const key of Object.keys(raw)) {
    if (!DENY_RESPONSE_KEYS.has(key)) {
      throw new Error(`${label}.deny_response: unknown key "${key}"`);
    }
  }
  const status = raw.status;
  if (status !== undefined) {
    if (typeof status !== "number") {
      throw new Error(`${label}.deny_response.status must be an integer between 400 and 599`);
    }
    validateDenyStatus(status);
  }
  const errorType = pickAlias<string>(raw, "error_type", "errorType", `${label}.deny_response`);
  if (errorType !== undefined && typeof errorType !== "string") {
    throw new Error(`${label}.deny_response.error_type must be a string`);
  }
  if (raw.code !== undefined && typeof raw.code !== "string") {
    throw new Error(`${label}.deny_response.code must be a string`);
  }
  if (raw.message !== undefined && typeof raw.message !== "string") {
    throw new Error(`${label}.deny_response.message must be a string`);
  }
  if (raw.extra !== undefined && !isPlainRecord(raw.extra)) {
    throw new Error(`${label}.deny_response.extra must be a JSON object`);
  }
  if (raw.body !== undefined && !isPlainRecord(raw.body)) {
    throw new Error(`${label}.deny_response.body must be a JSON object`);
  }
  return {
    ...(status !== undefined && { status }),
    ...(errorType !== undefined && { errorType }),
    ...(raw.code !== undefined && { code: raw.code }),
    ...(raw.message !== undefined && { message: raw.message }),
    ...(raw.extra !== undefined && { extra: raw.extra }),
    ...(raw.body !== undefined && { body: raw.body }),
  };
}

/** Parse and strictly validate a `WorkspaceQuotaPolicy` from JSON or a plain object. */
export function parseWorkspaceQuotaPolicy(
  raw: unknown,
  label = "workspace quota policy",
): WorkspaceQuotaPolicy {
  const obj = parseJsonOrObject(raw, label);
  for (const key of Object.keys(obj)) {
    if (!POLICY_KEYS.has(key)) {
      throw new Error(`${label}: unknown key "${key}"`);
    }
  }
  const window = obj.window !== undefined ? parseWindow(obj.window, label) : undefined;
  const rawDefaultLimits = pickAlias<unknown>(obj, "default_limits", "defaultLimits", label);
  const defaultLimits = rawDefaultLimits !== undefined
    ? parseLimits(rawDefaultLimits, `${label}.default_limits`)
    : undefined;

  let workspaces: Record<string, WorkspaceQuotaLimits | null> | undefined;
  if (obj.workspaces !== undefined) {
    if (!isPlainRecord(obj.workspaces)) {
      throw new Error(`${label}.workspaces must be an object`);
    }
    workspaces = {};
    for (const [workspaceId, entry] of Object.entries(obj.workspaces)) {
      if (workspaceId.trim().length === 0) {
        throw new Error(`${label}.workspaces: workspace id must be non-empty`);
      }
      workspaces[workspaceId] = entry === null
        ? null
        : parseLimits(entry, `${label}.workspaces.${workspaceId}`);
    }
  }

  const rawPricing = pickAlias<unknown>(obj, "virtual_unit_pricing", "virtualUnitPricing", label);
  const virtualUnitPricing = rawPricing !== undefined
    ? parseVirtualUnitPricingCatalog(rawPricing, `${label}.virtual_unit_pricing`)
    : undefined;

  const applyToLocalRuntime = pickAlias<unknown>(obj, "apply_to_local_runtime", "applyToLocalRuntime", label);
  if (applyToLocalRuntime !== undefined && typeof applyToLocalRuntime !== "boolean") {
    throw new Error(`${label}.apply_to_local_runtime must be a boolean`);
  }

  const rawDenyResponse = pickAlias<unknown>(obj, "deny_response", "denyResponse", label);
  const denyResponse = rawDenyResponse !== undefined
    ? parseDenyResponse(rawDenyResponse, label)
    : undefined;

  return {
    ...(window !== undefined && { window }),
    ...(defaultLimits !== undefined && { defaultLimits }),
    ...(workspaces !== undefined && { workspaces }),
    ...(virtualUnitPricing !== undefined && { virtualUnitPricing }),
    ...(applyToLocalRuntime !== undefined && { applyToLocalRuntime }),
    ...(denyResponse !== undefined && { denyResponse }),
  };
}

function serializeLimitsForDiagnostics(
  limits: WorkspaceQuotaLimits | null,
): Record<string, unknown> | null {
  if (limits === null) return null;
  return {
    ...(limits.maxTotalSpendPico !== undefined && { maxTotalSpendPico: limits.maxTotalSpendPico.toString() }),
    ...(limits.maxTotalSpendUsd !== undefined && { maxTotalSpendUsd: limits.maxTotalSpendUsd }),
    ...(limits.maxModelListCostPico !== undefined && { maxModelListCostPico: limits.maxModelListCostPico.toString() }),
    ...(limits.maxModelListCostUsd !== undefined && { maxModelListCostUsd: limits.maxModelListCostUsd }),
    ...(limits.maxVirtualUnitsSpendPico !== undefined && { maxVirtualUnitsSpendPico: limits.maxVirtualUnitsSpendPico.toString() }),
    ...(limits.maxVirtualUnitsSpendUsd !== undefined && { maxVirtualUnitsSpendUsd: limits.maxVirtualUnitsSpendUsd }),
    ...(limits.maxVirtualUnits !== undefined && {
      maxVirtualUnits: Object.fromEntries(
        Object.entries(limits.maxVirtualUnits).map(([k, v]) => [k, v.toString()]),
      ),
    }),
  };
}

/** Convert a `WorkspaceQuotaPolicy` into a JSON-serializable diagnostics object (no BigInts). */
export function serializeWorkspaceQuotaPolicyForDiagnostics(
  policy: WorkspaceQuotaPolicy,
): Record<string, unknown> {
  return {
    ...(policy.window !== undefined && { window: policy.window }),
    ...(policy.defaultLimits !== undefined && {
      defaultLimits: serializeLimitsForDiagnostics(policy.defaultLimits),
    }),
    ...(policy.workspaces !== undefined && {
      workspaces: Object.fromEntries(
        Object.entries(policy.workspaces).map(([id, entry]) => [id, serializeLimitsForDiagnostics(entry)]),
      ),
    }),
    ...(policy.virtualUnitPricing !== undefined && { virtualUnitPricing: policy.virtualUnitPricing }),
    ...(policy.applyToLocalRuntime !== undefined && { applyToLocalRuntime: policy.applyToLocalRuntime }),
    ...(policy.denyResponse !== undefined && { denyResponse: policy.denyResponse }),
  };
}
