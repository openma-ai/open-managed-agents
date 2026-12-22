/**
 * Node white-box usage pricing, optional workspace quota admission, and custom
 * admission hook composition (#451).
 *
 * Kept out of `packages/control-plane-node/src/modules/node-managed.ts` to
 * respect the strict line ratchet in `scripts/check-session-ratchets.mjs`.
 */

import {
  admitAllSessionCreates,
  WorkspaceQuotaAdmission,
  type SessionCreateAdmissionLogger,
  type SessionCreateAdmissionPort,
  type WorkspaceUsageSourcePort,
} from "@open-managed-agents/managed-agents-application";
import { SqlWorkspaceUsageSource } from "@open-managed-agents/managed-agents-adapters-sql";
import type { Logger } from "@open-managed-agents/observability";
import type { SqlClient } from "@open-managed-agents/sql-client";

import type { NodeUsageConfig } from "../config.js";

export interface NodeWhiteBoxAdmissionDeps {
  sql?: SqlClient;
  usage?: NodeUsageConfig;
  workspaceUsageSource?: WorkspaceUsageSourcePort;
  customAdmission?: SessionCreateAdmissionPort;
  clock?: { now(): Date };
  logger?: Logger | SessionCreateAdmissionLogger;
}

function isObservabilityLogger(
  logger: Logger | SessionCreateAdmissionLogger,
): logger is Logger {
  return "child" in logger && typeof logger.child === "function";
}

function adaptAdmissionLogger(
  logger: Logger | SessionCreateAdmissionLogger | undefined,
): SessionCreateAdmissionLogger | undefined {
  if (logger === undefined) return undefined;
  if (isObservabilityLogger(logger)) {
    return {
      warn: (message, fields) => logger.warn(fields, message),
      error: (message, fields) => logger.error(fields, message),
    };
  }
  return logger;
}

/**
 * Builds the inner white-box Session-create admission layer for Node:
 *   1. Default: `customAdmission ?? admitAllSessionCreates` (admit-all with zero overhead).
 *   2. When `usage.workspaceQuota` is configured, wraps the inner layer with
 *      `WorkspaceQuotaAdmission` backed by `workspaceUsageSource` (or
 *      `SqlWorkspaceUsageSource(sql)`), combining model list prices with
 *      `usage.virtualUnitPricing`.
 *
 * Always preserves `admitVaultUpdate` delegation.
 */
export function createNodeWhiteBoxAdmission(
  deps: NodeWhiteBoxAdmissionDeps,
): SessionCreateAdmissionPort {
  const inner = deps.customAdmission ?? admitAllSessionCreates;
  const policy = deps.usage?.workspaceQuota;
  if (policy === undefined) return inner;

  const usageSource = deps.workspaceUsageSource
    ?? (deps.sql !== undefined ? new SqlWorkspaceUsageSource(deps.sql) : undefined);
  if (usageSource === undefined) {
    throw new Error(
      "Node workspace quota admission requires either sql or workspaceUsageSource",
    );
  }

  const virtualUnitPricing = policy.virtualUnitPricing ?? deps.usage?.virtualUnitPricing;
  const adaptedLogger = adaptAdmissionLogger(deps.logger);
  return new WorkspaceQuotaAdmission(inner, {
    policy,
    usageSource,
    ...(virtualUnitPricing !== undefined && { virtualUnitPricing }),
    clock: deps.clock ?? { now: () => new Date() },
    ...(adaptedLogger !== undefined && { logger: adaptedLogger }),
    ...(deps.usage?.quotaOnError !== undefined && { onSourceError: deps.usage.quotaOnError }),
  });
}
