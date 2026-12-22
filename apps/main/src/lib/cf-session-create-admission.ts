// CF adapters for the shared session-create admission policy
// (`SessionCreateAdmissionService` + optional `WorkspaceQuotaAdmission` in
// @open-managed-agents/managed-agents-application).
// Only bindings/storage live here; ordering, local-runtime skip, fail-open and
// rejection shapes are shared with Node.

import type { Env } from "@open-managed-agents/shared";
import { classifyExternalError, logError, logWarn } from "@open-managed-agents/shared";
import type { KvStore } from "@open-managed-agents/kv-store";
import {
  composeSessionCreateAdmissions,
  parseVirtualUnitPricingCatalog,
  parseWorkspaceQuotaPolicy,
  SandboxCredentialAdmission,
  SessionCreateAdmissionService,
  WorkspaceQuotaAdmission,
  type SessionCreateAdmissionPort,
  type SessionUsageMeterPort,
  type VirtualUnitPricingCatalog,
  type WorkspaceQuotaPolicy,
  type WorkspaceQuotaSourceErrorMode,
  type WorkspaceUsageSourcePort,
} from "@open-managed-agents/managed-agents-application";
import { SqlWorkspaceUsageSource } from "@open-managed-agents/managed-agents-adapters-sql";
import type { SqlClient } from "@open-managed-agents/sql-client";
import { exceeded } from "../rate-limit";

type UsageMeterRpc = {
  canStartSandbox(o: { tenantId: string; agentId?: string }): Promise<{
    ok: boolean;
    reason?: string;
    balance_cents?: number;
  }>;
};

/** Whether this Cloudflare deployment can substitute Vault `environment_variable`
 * / `cap_cli` placeholders at sandbox egress. Fails closed when placeholders
 * cannot be derived or E2B has no real HTTPS egress relay origin. */
export function cfSandboxCredentialSubstitutes(
  env: Pick<Env, "PLATFORM_ROOT_SECRET" | "SANDBOX_ADAPTER" | "PUBLIC_BASE_URL">,
): boolean {
  if (!env.PLATFORM_ROOT_SECRET) return false;
  const adapter = env.SANDBOX_ADAPTER ?? "cloudflare";
  if (adapter === "cloudflare") return true;
  if (adapter === "e2b") {
    try {
      const endpoint = new URL(env.PUBLIC_BASE_URL ?? "");
      return endpoint.protocol === "https:"
        && endpoint.hostname !== "invalid"
        && !endpoint.hostname.endsWith(".invalid");
    } catch {
      return false;
    }
  }
  return false;
}

export interface CfSandboxCredentialAdmissionPorts {
  credentialIds(input: { workspaceId: string; vaultIds: readonly string[] }): Promise<readonly string[]>;
  envNames(input: { workspaceId: string; vaultIds: readonly string[] }): Promise<readonly string[]>;
}

export interface CfSessionCreateAdmissionOptions {
  /** Tenant SQL client backing `SqlWorkspaceUsageSource` when `OMA_WORKSPACE_QUOTA` is configured. */
  sql?: SqlClient;
  /** Explicit workspace usage source override (takes precedence over `sql`). */
  workspaceUsageSource?: WorkspaceUsageSourcePort;
  /** Explicit workspace quota policy override (takes precedence over `env.OMA_WORKSPACE_QUOTA`). */
  workspaceQuota?: WorkspaceQuotaPolicy;
  /** Explicit virtual-unit pricing catalog override (takes precedence over `env.OMA_VIRTUAL_UNIT_PRICES`). */
  virtualUnitPricing?: VirtualUnitPricingCatalog;
  /** Optional custom admission hook composed after OSS checks (e.g. hosted policy override). */
  customAdmission?: SessionCreateAdmissionPort;
  /** Clock override for deterministic tests. */
  clock?: { now(): Date };
}

function parseCfWhiteBoxConfig(
  env: Pick<Env, "OMA_VIRTUAL_UNIT_PRICES" | "OMA_WORKSPACE_QUOTA" | "OMA_WORKSPACE_QUOTA_ON_ERROR">,
  options?: CfSessionCreateAdmissionOptions,
):
  | {
      ok: true;
      virtualUnitPricing?: VirtualUnitPricingCatalog;
      workspaceQuota?: WorkspaceQuotaPolicy;
      onSourceError?: WorkspaceQuotaSourceErrorMode;
    }
  | { ok: false; error: string } {
  try {
    const virtualUnitPricing = options?.virtualUnitPricing
      ?? (env.OMA_VIRTUAL_UNIT_PRICES?.trim()
        ? parseVirtualUnitPricingCatalog(env.OMA_VIRTUAL_UNIT_PRICES, "OMA_VIRTUAL_UNIT_PRICES")
        : undefined);
    const workspaceQuota = options?.workspaceQuota
      ?? (env.OMA_WORKSPACE_QUOTA?.trim()
        ? parseWorkspaceQuotaPolicy(env.OMA_WORKSPACE_QUOTA, "OMA_WORKSPACE_QUOTA")
        : undefined);
    const rawOnError = env.OMA_WORKSPACE_QUOTA_ON_ERROR?.trim();
    let onSourceError: WorkspaceQuotaSourceErrorMode | undefined;
    if (rawOnError !== undefined && rawOnError !== "") {
      if (rawOnError !== "fail_open" && rawOnError !== "fail_closed") {
        throw new Error(
          `OMA_WORKSPACE_QUOTA_ON_ERROR must be "fail_open" or "fail_closed"; received ${JSON.stringify(rawOnError)}`,
        );
      }
      onSourceError = rawOnError;
    }
    return {
      ok: true,
      ...(virtualUnitPricing !== undefined && { virtualUnitPricing }),
      ...(workspaceQuota !== undefined && { workspaceQuota }),
      ...(onSourceError !== undefined && { onSourceError }),
    };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export function cfSessionCreateAdmission(
  env: Env,
  kv: KvStore,
  sandboxCredentials?: CfSandboxCredentialAdmissionPorts,
  options?: CfSessionCreateAdmissionOptions,
): SessionCreateAdmissionPort {
  const clock = options?.clock ?? { now: () => new Date() };
  const logger = {
    warn: (message: string, fields: Record<string, unknown>) => logWarn(fields as never, message),
    error: (message: string, fields: Record<string, unknown>) => logError(fields as never, message),
  };
  const meter = (env as unknown as { USAGE_METER?: UsageMeterRpc }).USAGE_METER;
  const usageMeter: SessionUsageMeterPort | undefined = meter
    ? {
        canStartSandbox: async ({ workspaceId, agentId }) => {
          try {
            const gate = await meter.canStartSandbox({ tenantId: workspaceId, agentId });
            return {
              ok: gate.ok,
              ...(gate.reason !== undefined && { reason: gate.reason }),
              ...(gate.balance_cents !== undefined && { balanceCents: gate.balance_cents }),
            };
          } catch (err) {
            throw classifyExternalError(err);
          }
        },
      }
    : undefined;
  const service = new SessionCreateAdmissionService({
    rateLimiter: {
      exceeded: ({ workspaceId }) =>
        exceeded(env.RL_SESSIONS_TENANT, `tenant:${workspaceId}`),
    },
    dailyCounter: {
      cap: () => Number(env.SESSION_DAILY_CAP_PER_TENANT ?? 0) || 0,
      get: async ({ workspaceId, day }) => {
        const raw = await kv.get(`quota:sessions:${workspaceId}:${day}`);
        return raw ? Number(raw) : 0;
      },
      increment: async ({ workspaceId, day, next }) => {
        // 25h expiration covers the midnight rollover without a cleanup job.
        await kv.put(`quota:sessions:${workspaceId}:${day}`, String(next), {
          expirationTtl: 25 * 3600,
        });
      },
    },
    ...(usageMeter && { usageMeter }),
    clock,
    logger,
  });

  const base: SessionCreateAdmissionPort = options?.customAdmission
    ? composeSessionCreateAdmissions(service, options.customAdmission)
    : service;

  let afterQuota: SessionCreateAdmissionPort = base;
  const whiteBox = parseCfWhiteBoxConfig(env, options);
  if (!whiteBox.ok) {
    logger.error("invalid Cloudflare workspace quota configuration; failing closed", {
      op: "quota.cf_config_invalid",
      error: whiteBox.error,
    });
    afterQuota = {
      admit: async () => ({
        type: "admission_denied",
        status: 500,
        message: "Invalid workspace quota configuration",
        code: "invalid_workspace_quota_config",
        body: {
          type: "error",
          error: {
            type: "api_error",
            message: "Invalid workspace quota configuration",
            code: "invalid_workspace_quota_config",
          },
        },
      }),
      admitVaultUpdate: (input) =>
        base.admitVaultUpdate ? base.admitVaultUpdate(input) : Promise.resolve({ type: "admitted" }),
    };
  } else if (whiteBox.workspaceQuota !== undefined) {
    const usageSource = options?.workspaceUsageSource
      ?? (options?.sql !== undefined ? new SqlWorkspaceUsageSource(options.sql) : undefined);
    if (usageSource === undefined) {
      logger.error("workspace quota configured without a SQL or custom usage source; failing closed", {
        op: "quota.cf_usage_source_missing",
      });
      afterQuota = {
        admit: async () => ({
          type: "admission_denied",
          status: 503,
          message: "Workspace usage quota source is unavailable",
          code: "workspace_quota_unavailable",
          body: {
            type: "error",
            error: {
              type: "api_error",
              message: "Workspace usage quota source is unavailable",
              code: "workspace_quota_unavailable",
            },
          },
        }),
        admitVaultUpdate: (input) =>
          base.admitVaultUpdate ? base.admitVaultUpdate(input) : Promise.resolve({ type: "admitted" }),
      };
    } else {
      const virtualUnitPricing =
        whiteBox.workspaceQuota.virtualUnitPricing ?? whiteBox.virtualUnitPricing;
      afterQuota = new WorkspaceQuotaAdmission(base, {
        policy: whiteBox.workspaceQuota,
        usageSource,
        ...(virtualUnitPricing !== undefined && { virtualUnitPricing }),
        clock,
        logger,
        ...(whiteBox.onSourceError !== undefined && { onSourceError: whiteBox.onSourceError }),
      });
    }
  }

  if (sandboxCredentials === undefined) return afterQuota;
  return new SandboxCredentialAdmission(afterQuota, {
    substitutes: () => cfSandboxCredentialSubstitutes(env),
    credentialIds: sandboxCredentials.credentialIds,
    envNames: sandboxCredentials.envNames,
  });
}
