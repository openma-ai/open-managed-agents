// oauth-keepalive — proactive OAuth token keepalive job for Vault credentials
// (`mcp_oauth` and refreshable `cap_cli`).
//
// Runtime-agnostic: defines the narrow structural sweep port + portable SQL
// state store (`kv_entries`) so Node (`buildNodeScheduler`), Cloudflare Workers
// (`buildCfScheduler`), and HTTP cron dispatchers all register the exact same
// job definition with distributed lease protection.

import type { SqlClient } from "@open-managed-agents/sql-client";
import type { RegisteredJob, ScheduleLogger, ScheduledJobContext } from "../ports";

export const DEFAULT_OAUTH_KEEPALIVE_STATE_TENANT = "__oma_oauth_keepalive__";
const STATE_KEY_PREFIX = "oauth_keepalive_state:";

/** Structural mirror of `OAuthKeepaliveRecordState` from managed-credential-resolver. */
export interface OAuthKeepaliveStateRecord {
  readonly revision: number;
  readonly consecutiveFailures: number;
  readonly nextRetryAtMs: number | null;
  readonly terminalError: string | null;
  readonly lastAttemptAtMs: number;
  readonly lastRefreshedAtMs: number | null;
}

export interface OAuthKeepaliveStateStorePort {
  get(key: string): Promise<OAuthKeepaliveStateRecord | null>;
  put(key: string, state: OAuthKeepaliveStateRecord): Promise<void>;
  delete(key: string): Promise<void>;
}

/**
 * Portable SQL keepalive state store over `kv_entries`.
 * Works across SQLite, Cloudflare D1, PostgreSQL, and MySQL via SqlClient.
 * Stores only non-secret scheduling/backoff metadata (never tokens or secrets).
 */
export function createSqlOAuthKeepaliveStateStore(
  sql: SqlClient,
  opts?: { tenantId?: string },
): OAuthKeepaliveStateStorePort {
  const tenantId = opts?.tenantId ?? DEFAULT_OAUTH_KEEPALIVE_STATE_TENANT;

  return {
    async get(key) {
      const row = await sql
        .prepare(`SELECT value FROM kv_entries WHERE tenant_id = ? AND "key" = ?`)
        .bind(tenantId, `${STATE_KEY_PREFIX}${key}`)
        .first<{ value: string }>();
      if (!row?.value) return null;
      try {
        return JSON.parse(row.value) as OAuthKeepaliveStateRecord;
      } catch {
        return null;
      }
    },
    async put(key, state) {
      const serialized = JSON.stringify(state);
      await sql
        .prepare(
          `INSERT INTO kv_entries (tenant_id, "key", value, expires_at)
           VALUES (?, ?, ?, NULL)
           ON CONFLICT (tenant_id, "key") DO UPDATE SET value = excluded.value`,
        )
        .bind(tenantId, `${STATE_KEY_PREFIX}${key}`, serialized)
        .run();
    },
    async delete(key) {
      await sql
        .prepare(`DELETE FROM kv_entries WHERE tenant_id = ? AND "key" = ?`)
        .bind(tenantId, `${STATE_KEY_PREFIX}${key}`)
        .run();
    },
  };
}

export interface OAuthKeepaliveSweepSummary {
  readonly scanned: number;
  readonly eligible: number;
  readonly refreshed: number;
  readonly alreadyRotated: number;
  readonly skippedInactive: number;
  readonly skippedLeaseHeld: number;
  readonly skippedBackoff: number;
  readonly skippedTerminal: number;
  readonly transientFailures: number;
  readonly terminalFailures: number;
  readonly truncated: boolean;
}

export interface OAuthKeepaliveJobDeps {
  /** Cron expression (e.g. every-5-minutes on Node, every-minute on CF). */
  cron: string;
  /** Execute one keepalive sweep (single DB on Node, or per-shard fan-out on CF). */
  runSweep: (ctx?: ScheduledJobContext) => Promise<OAuthKeepaliveSweepSummary>;
  /** Minimum interval between sweeps in ms (useful on CF where wrangler ticks every minute). */
  minIntervalMs?: number;
  /** Distributed lease TTL in ms while a sweep runs. Default: 120_000 (2 min). */
  leaseTtlMs?: number;
  /** Optional custom job name. Default: `"oauth-keepalive"`. */
  name?: string;
  logger?: ScheduleLogger;
}

export function oauthKeepaliveTick(
  deps: Pick<OAuthKeepaliveJobDeps, "runSweep" | "logger">,
): (ctx?: ScheduledJobContext) => Promise<void> {
  const logger = deps.logger ?? {
    info: (ctx, msg) => console.log(msg, ctx),
    warn: (ctx, msg) => console.warn(msg, ctx),
    error: (ctx, msg) => console.error(msg, ctx),
  };

  return async (ctx?: ScheduledJobContext) => {
    const startedAt = Date.now();
    const summary = await deps.runSweep(ctx);
    const fields = {
      op: "cron.oauth_keepalive",
      scanned: summary.scanned,
      eligible: summary.eligible,
      refreshed: summary.refreshed,
      already_rotated: summary.alreadyRotated,
      skipped_inactive: summary.skippedInactive,
      skipped_lease_held: summary.skippedLeaseHeld,
      skipped_backoff: summary.skippedBackoff,
      skipped_terminal: summary.skippedTerminal,
      transient_failures: summary.transientFailures,
      terminal_failures: summary.terminalFailures,
      truncated: summary.truncated,
      dur_ms: Date.now() - startedAt,
    };
    if (summary.terminalFailures > 0 || summary.transientFailures > 0) {
      logger.warn(fields, "oauth keepalive sweep completed with refresh failures");
    } else if (summary.refreshed > 0 || summary.eligible > 0) {
      logger.info?.(fields, `oauth keepalive refreshed ${summary.refreshed}/${summary.eligible} eligible credentials`);
    }
  };
}

/** Build a declarative `RegisteredJob` for proactive OAuth credential keepalive. */
export function oauthKeepaliveJob(deps: OAuthKeepaliveJobDeps): RegisteredJob {
  const name = deps.name ?? "oauth-keepalive";
  return {
    name,
    cron: deps.cron,
    singleton: true,
    lease: {
      key: `job:${name}`,
      ttlMs: deps.leaseTtlMs ?? 120_000,
    },
    ...(deps.minIntervalMs !== undefined ? { minIntervalMs: deps.minIntervalMs } : {}),
    handler: oauthKeepaliveTick({
      runSweep: deps.runSweep,
      ...(deps.logger ? { logger: deps.logger } : {}),
    }),
  };
}
