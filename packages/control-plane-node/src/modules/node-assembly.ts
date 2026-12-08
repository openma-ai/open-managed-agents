/** Ownership and lifecycle of a composed Node control plane. */
import { Hono } from "hono";
import type { ApiKeyResolution } from "@open-managed-agents/auth";
import type { Logger } from "@open-managed-agents/observability";
import type { NodeComponents } from "../components.js";
import type { NodeProcessMode, NodeRole, NodeRoleCapabilities } from "../config.js";
import { createNodeRoleSupervisor } from "../lib/node-role-layers.js";
import { setDbBoundaryLogger } from "@open-managed-agents/sql-client";
import { Disposables } from "../lifecycle.js";
import { installDbUnhandledRejectionNet } from "../lib/db-unhandled-rejection.js";
import type { Scheduler } from "@open-managed-agents/scheduler/ports";
import { createSqlScheduleLease } from "@open-managed-agents/scheduler/lease/sql";
import { createSqlOAuthKeepaliveStateStore } from "@open-managed-agents/scheduler/jobs/oauth-keepalive";
import { buildNodeScheduler } from "../lib/node-scheduler-jobs.js";
import { nodeEvalDeps } from "../lib/node-eval-runtime.js";
import { createNodeRuntime } from "./node-runtime.js";
import { mountNodeHttp } from "./node-http.js";

export type { NodeEnvironment } from "../config.js";

/** A fully assembled Node control plane. Nothing listens or polls until start(). */
export type NodeControlPlaneApp = Hono<{
  Variables: {
    tenant_id: string;
    user_id?: string;
    auth_credential?: ApiKeyResolution["credential"];
  };
}>;

export interface NodeControlPlane {
  /** Hono application: mount it, or serve it with @hono/node-server. */
  readonly app: NodeControlPlaneApp;
  readonly processMode: NodeProcessMode;
  readonly role: NodeRole;
  readonly capabilities: NodeRoleCapabilities;
  /** Human-readable database backend, e.g. "mysql host:3306/oma". */
  readonly backendDescription: string;
  /** What this control plane was assembled from. */
  readonly components: NodeComponents;
  readonly logger: Logger;
  /** Runtime scheduler owning background cron jobs (evals, retention, OAuth keepalive). */
  readonly scheduler: Scheduler;
  fetch(request: Request): Response | Promise<Response>;
  /** Start background work owned by a standalone process (execution poller, scheduler). */
  start(): Promise<void>;
  /** Stop everything this control plane created. Idempotent. */
  stop(signal?: string): Promise<void>;
}

/**
 * Assemble the Node control plane from explicit components. Every store,
 * worker and route is created here and owned by the returned handle — the
 * components too, which are stopped with it — so two control planes can
 * coexist in one process (tests, embedding) and the entrypoint decides when
 * to listen and how to handle signals.
 */
export async function assembleNodeControlPlane(
  components: NodeComponents,
): Promise<NodeControlPlane> {
  const log: { current: Logger | null } = { current: null };
  const disposables = new Disposables({
    onError: (name, err) => {
      const message = `${name} stop failed`;
      if (log.current) log.current.warn({ err, op: `main-node.shutdown.${name}_stop_failed` }, message);
      else console.warn(`[main-node] ${message}`, err);
    },
  });
  return disposables.guard(() => buildNodeControlPlane(components, disposables, log));
}

async function buildNodeControlPlane(
  components: NodeComponents,
  disposables: Disposables,
  log: { current: Logger | null },
): Promise<NodeControlPlane> {
  const build = () => buildNodeControlPlaneUnlocked(components, disposables, log);
  return components.database.withMigrationLock
    ? components.database.withMigrationLock(build)
    : build();
}

async function buildNodeControlPlaneUnlocked(
  components: NodeComponents,
  disposables: Disposables,
  log: { current: Logger | null },
): Promise<NodeControlPlane> {
  const runtime = await createNodeRuntime(components, disposables, log);
  const {
    config, processMode, logger, metrics, backendDescription, platformRootSecret, sql,
    evalsService, kv,
    memoryService, managedSessionExecutionWorker, managedToolWorker, managedEnvironmentWorkWorker, sharedSessionOutputs,
    managedCredentialResolver,
  } = runtime;
  setDbBoundaryLogger((record) => {
    const level = record.outcome === "error" ? "error" : record.retryCount > 0 ? "warn" : "info";
    logger[level]({ ...record, op: record.op }, "db boundary");
  });

  const app = await mountNodeHttp(runtime, disposables, runtime.workFinalizationHost);

  // Cron — eval-tick + memory retention sweep + OAuth keepalive + (when
  // integrations schema is applied) webhook-events retention. Linear dispatch
  // is left un-wired here because main-node doesn't construct a LinearProvider;
  // pass `linearSweeper` when an in-process gateway lands.
  const scheduleLease = createSqlScheduleLease(sql);
  const oauthKeepaliveStateStore = createSqlOAuthKeepaliveStateStore(sql);
  const scheduler = buildNodeScheduler({
    evalServices: { evals: evalsService, kv },
    evalRuntime: nodeEvalDeps(runtime),
    memory: memoryService,
    sql,
    lease: scheduleLease,
    ownerId: config.execution.ownerId,
    integrationsSql: platformRootSecret ? sql : null,
    sessionOutputGarbageCollection: sharedSessionOutputs
      ? () => sharedSessionOutputs.collectGarbage() : null,
    oauthKeepalive: platformRootSecret
      ? (ctx) =>
          managedCredentialResolver.runKeepaliveSweep({
            lease: scheduleLease,
            stateStore: oauthKeepaliveStateStore,
            ownerId: config.execution.ownerId,
            ...(ctx?.signal ? { signal: ctx.signal } : {}),
          })
      : null,
    cron: config.cron,
  });
  const role: NodeRole = config.role ?? "all";
  const roleSupervisor = createNodeRoleSupervisor(role, {
    tool: {
      name: "managed_tool_worker",
      start: () => managedToolWorker.start(),
      stop: () => managedToolWorker.stop(),
    },
    brain: [
      {
        name: "managed_session_execution_worker",
        start: () => managedSessionExecutionWorker.start(),
        stop: () => managedSessionExecutionWorker.stop(),
      },
      {
        name: "managed_environment_work_worker",
        start: () => managedEnvironmentWorkWorker.start(),
        stop: () => managedEnvironmentWorkWorker.stop(),
      },
    ],
    scheduler: {
      name: "scheduler",
      start: () => scheduler.start(),
      stop: () => scheduler.stop(),
    },
    onStopError: (name, err) => {
      logger.warn({ err, op: `main-node.shutdown.${name}_stop_failed` }, `${name} stop failed`);
    },
  });
  disposables.add("role_supervisor", () => roleSupervisor.stop());

  const shutdownNodeApp = async (signal = "dispose") => {
    logger.info({ op: "main-node.shutdown", signal, role }, `received ${signal}, shutting down`);
    await disposables.dispose();
  };

  let started = false;
  let removeRejectionNet: (() => void) | null = null;
  return {
    app,
    processMode,
    role: roleSupervisor.role,
    capabilities: roleSupervisor.capabilities,
    backendDescription,
    logger,
    scheduler,
    fetch: (request) => app.fetch(request),
    async start() {
      if (started) return;
      started = true;
      // Vitest sets NODE_ENV=test. Installing the handler there would mark
      // every later rejection handled. Production standalone still installs it.
      if (processMode === "standalone" && process.env.NODE_ENV !== "test") {
        removeRejectionNet = installDbUnhandledRejectionNet({ logger, metrics });
      }
      // Start only the Effect Layers enabled for this OMA_ROLE (`all`, `control-plane`, `brain`, `tool`).
      await roleSupervisor.start();
      logger.info(
        { op: "main-node.role.started", role: roleSupervisor.role, capabilities: roleSupervisor.capabilities },
        `node role started (${roleSupervisor.role})`,
      );
    },
    components,
    stop: async (signal) => {
      removeRejectionNet?.();
      removeRejectionNet = null;
      await shutdownNodeApp(signal);
    },
  };
}
