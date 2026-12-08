// Node scheduler wiring — registers the shared cron jobs on the Node
// `Scheduler` adapter (`croner`) backed by a portable SQL lease (`kv_entries`)
// so multi-replica deployments never double-run single-flight jobs such as
// proactive OAuth token keepalive.

import type { SqlClient } from "@open-managed-agents/sql-client";
import type { MemoryStoreService } from "@open-managed-agents/memory-store";
import { getLogger } from "@open-managed-agents/observability";
import type {
  ScheduleLeasePort,
  ScheduledJobContext,
  Scheduler,
} from "@open-managed-agents/scheduler/ports";
import { createNodeScheduler } from "@open-managed-agents/scheduler/node";
import { createSqlScheduleLease } from "@open-managed-agents/scheduler/lease/sql";
import { memoryRetentionTick } from "@open-managed-agents/scheduler/jobs/memory-retention";
import { webhookEventsRetentionTick } from "@open-managed-agents/scheduler/jobs/webhook-events-retention";
import {
  linearDispatchTick,
  type LinearDispatchSweeper,
} from "@open-managed-agents/scheduler/jobs/linear-dispatch";
import {
  oauthKeepaliveJob,
  type OAuthKeepaliveSweepSummary,
} from "@open-managed-agents/scheduler/jobs/oauth-keepalive";
import {
  tickEvalRuns,
  type EvalBenchmarkStore,
  type EvalRunnerContext,
  type EvalRunnerServices,
  type EvalSessionRuntime,
} from "@open-managed-agents/evals-runner";

const log = getLogger("node-scheduler");

export interface NodeSchedulerDeps {
  evalServices: EvalRunnerServices;
  /** Managed-Session runtime port + dataset store per workspace. */
  evalRuntime: {
    runtimeFor(tenantId: string): EvalSessionRuntime;
    benchmarksFor(tenantId: string): EvalBenchmarkStore;
  };
  memory: MemoryStoreService;
  /** Primary SQL handle used for distributed schedule leases (`kv_entries`) when
   *  `lease` is not explicitly injected. */
  sql?: SqlClient | null;
  /** Optional explicit distributed lease port (overrides `createSqlScheduleLease(sql)`). */
  lease?: ScheduleLeasePort | null;
  /** Stable owner identifier for lease diagnostics. */
  ownerId?: string;
  /** Optional integrations DB SqlClient. Pass null to skip the
   *  webhook-events retention sweep on Node. */
  integrationsSql?: SqlClient | null;
  /** Shared Session-output candidate sweeper, enabled only with shared blob storage. */
  sessionOutputGarbageCollection?: (() => Promise<number>) | null;
  /** Optional Linear dispatch sweeper. Wired by the bootstrap when an
   *  in-process LinearProvider is available. Skip when null — most
   *  self-host deployments don't run the Linear gateway side yet. */
  linearSweeper?: (() => Promise<LinearDispatchSweeper | null>) | null;
  /** Optional proactive OAuth credential keepalive sweep (`mcp_oauth` + `cap_cli`). */
  oauthKeepalive?: ((ctx?: ScheduledJobContext) => Promise<OAuthKeepaliveSweepSummary>) | null;
  /** Cron expressions; the control plane resolves them from configuration
   *  so an operator can quiet noisy crons without a code change. */
  cron?: Partial<NodeSchedulerCron>;
}

export interface NodeSchedulerCron {
  evalTick: string;
  memoryRetention: string;
  webhookEventsRetention: string;
  linearDispatch: string;
  oauthKeepalive: string;
}

export function buildNodeScheduler(deps: NodeSchedulerDeps): Scheduler {
  const cron = (key: keyof NodeSchedulerCron, fallback: string) => {
    const v = deps.cron?.[key];
    return v && v.trim() ? v : fallback;
  };

  const lease = deps.lease !== undefined
    ? (deps.lease ?? undefined)
    : (deps.sql ? createSqlScheduleLease(deps.sql) : undefined);

  const scheduler = createNodeScheduler({
    ...(lease ? { lease } : {}),
    ...(deps.ownerId ? { ownerId: deps.ownerId } : {}),
    logger: {
      info: (ctx, msg) => log.info(ctx, msg),
      warn: (ctx, msg) => log.warn(ctx, msg),
      error: (ctx, msg) => log.error(ctx, msg),
    },
  });

  // Eval-tick: advances active eval runs on managed Sessions (one shard).
  // Singleton guard is enforced by the shared ScheduleRunner.
  const evalCtx: EvalRunnerContext = {
    forEachShard: async (fn) => [await fn(deps.evalServices)],
    getServicesForTenant: async () => deps.evalServices,
    runtimeFor: (tenantId) => deps.evalRuntime.runtimeFor(tenantId),
    benchmarksFor: (tenantId) => deps.evalRuntime.benchmarksFor(tenantId),
  };
  scheduler.register({
    name: "eval-tick",
    cron: cron("evalTick", "* * * * *"),
    singleton: true,
    handler: async () => {
      await tickEvalRuns(evalCtx);
    },
  });

  // Memory retention.
  scheduler.register({
    name: "memory-retention",
    cron: cron("memoryRetention", "* * * * *"),
    handler: memoryRetentionTick({
      forEachShard: async (fn) => [await fn({ memory: deps.memory }, "default")],
    }),
  });

  if (deps.sessionOutputGarbageCollection) {
    const sweep = deps.sessionOutputGarbageCollection;
    scheduler.register({
      name: "session-output-candidates-retention",
      cron: "* * * * *",
      handler: async () => {
        await sweep();
      },
    });
  }

  // Webhook-events retention — only registered if an integrations DB
  // is wired. Otherwise the registration is skipped so it doesn't fire
  // and log "skipping" every minute.
  if (deps.integrationsSql) {
    const integrationsSql = deps.integrationsSql;
    scheduler.register({
      name: "webhook-events-retention",
      cron: cron("webhookEventsRetention", "* * * * *"),
      handler: webhookEventsRetentionTick({
        resolveIntegrationsDb: () => integrationsSql,
      }),
    });
  }

  // Linear dispatch sweep + drain. Only registered when a sweeper resolver
  // is provided.
  if (deps.linearSweeper) {
    const resolveSweeper = deps.linearSweeper;
    scheduler.register({
      name: "linear-dispatch",
      cron: cron("linearDispatch", "* * * * *"),
      handler: linearDispatchTick({ resolveSweeper }),
    });
  }

  // Proactive OAuth token keepalive for managed Vault credentials (`mcp_oauth` + `cap_cli`).
  if (deps.oauthKeepalive) {
    scheduler.register(
      oauthKeepaliveJob({
        cron: cron("oauthKeepalive", "*/5 * * * *"),
        runSweep: deps.oauthKeepalive,
        logger: {
          info: (ctx, msg) => log.info(ctx, msg),
          warn: (ctx, msg) => log.warn(ctx, msg),
          error: (ctx, msg) => log.error(ctx, msg),
        },
      }),
    );
  }

  return scheduler;
}

