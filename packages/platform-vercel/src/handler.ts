import type { ManagedEnvironmentWorker } from "@open-managed-agents/managed-runtime-host";
import type { VercelProjectionDrainer } from "./runtime-host.js";
import { createVercelBrainHandler } from "./planes/brain-handler.js";
import { createVercelApiHandler } from "./planes/control-plane-handler.js";
import { createVercelEnvironmentHandler } from "./planes/environment-handler.js";
import { createVercelToolHandler } from "./planes/tool-handler.js";
import {
  assertValidPollTimeoutMs,
  composeVercelHandlers,
  type VercelPlaneHandler,
  type VercelToolDrainer,
  type VercelWakeupDrainer,
  type WebFetchApplication,
} from "./planes/types.js";

export type {
  VercelPlaneHandler,
  VercelToolDrainer,
  VercelWakeupDrainer,
  WebFetchApplication,
} from "./planes/types.js";
export { composeVercelHandlers } from "./planes/types.js";
export {
  createVercelBrainHandler,
  type VercelBrainHandlerOptions,
} from "./planes/brain-handler.js";
export {
  createVercelToolHandler,
  type VercelToolHandlerOptions,
} from "./planes/tool-handler.js";
export {
  createVercelEnvironmentHandler,
  type VercelEnvironmentHandlerOptions,
} from "./planes/environment-handler.js";
export {
  createVercelApiHandler,
  type VercelApiHandlerOptions,
} from "./planes/control-plane-handler.js";

export interface VercelRunnerHandlerOptions {
  loadEnvironmentWorker?(): Promise<ManagedEnvironmentWorker>;
  /** Optional ADR 0018 serverless projection drainer (for bounded drain + held-tool resume). */
  loadProjectionDrainer?(): Promise<VercelProjectionDrainer>;
  /** Optional Vercel cron wakeup drainer (for scheduled/cron wakeups). */
  loadWakeupDrainer?(): Promise<VercelWakeupDrainer>;
  /** Optional bounded `host_io` tool queue drainer (`/api/openma/tools/drain`). */
  loadToolDrainer?(): Promise<VercelToolDrainer>;
  waitUntil(promise: Promise<unknown>): void;
  cronSecret?: string;
  /** Optional dedicated Bearer secret for held-tool completion callbacks (defaults to `cronSecret`). */
  heldToolSecret?: string;
  /** Optional dedicated Bearer secret for `/api/openma/tools/drain` (defaults to `heldToolSecret ?? cronSecret`). */
  toolDrainSecret?: string;
  /** Optional dedicated Bearer secret for `/api/openma/brain/step` (defaults to `cronSecret`). */
  brainSecret?: string;
  pollTimeoutMs?: number;
  onBrainHasMore?(result: { claimed: number; hasMoreHint: boolean; timedOut?: boolean }): Promise<void> | void;
  onError?(error: unknown): void;
}

export interface VercelRunnerHandler extends VercelPlaneHandler {}

export interface VercelControlPlaneHandlerOptions {
  loadApi(): Promise<WebFetchApplication>;
  /** Omit all runner hooks (or set `runnerEnabled: false`) for a Control-Plane-only function. */
  loadEnvironmentWorker?(): Promise<ManagedEnvironmentWorker>;
  loadProjectionDrainer?(): Promise<VercelProjectionDrainer>;
  loadWakeupDrainer?(): Promise<VercelWakeupDrainer>;
  loadToolDrainer?(): Promise<VercelToolDrainer>;
  /** Explicitly toggle mounted runner triggers on the control-plane handler (default: auto when any runner option is supplied). */
  runnerEnabled?: boolean;
  /** Optional best-effort wake hint triggered after accepted `POST .../events` commits. */
  onEventAccepted?(request: Request, response: Response): Promise<void> | void;
  waitUntil(promise: Promise<unknown>): void;
  cronSecret?: string;
  /** Optional dedicated Bearer secret for held-tool completion callbacks (defaults to `cronSecret`). */
  heldToolSecret?: string;
  toolDrainSecret?: string;
  brainSecret?: string;
  pollTimeoutMs?: number;
  onBrainHasMore?(result: { claimed: number; hasMoreHint: boolean; timedOut?: boolean }): Promise<void> | void;
  onError?(error: unknown): void;
}

export interface VercelControlPlaneHandler extends WebFetchApplication {}

/**
 * Composable Vercel Runner boundary chaining the Environment Work/Cron plane,
 * Tool drain/held-resume plane, and (when `loadProjectionDrainer` is supplied) the
 * Stateless Brain step plane. Completely independent of Control-Plane APIs.
 */
export function createVercelRunnerHandler(
  options: VercelRunnerHandlerOptions,
): VercelRunnerHandler {
  const pollTimeoutMs = assertValidPollTimeoutMs(options.pollTimeoutMs);
  const planes: VercelPlaneHandler[] = [
    createVercelEnvironmentHandler({
      loadEnvironmentWorker: options.loadEnvironmentWorker,
      loadProjectionDrainer: options.loadProjectionDrainer,
      loadWakeupDrainer: options.loadWakeupDrainer,
      waitUntil: options.waitUntil,
      cronSecret: options.cronSecret,
      pollTimeoutMs,
      onError: options.onError,
    }),
    createVercelToolHandler({
      loadProjectionDrainer: options.loadProjectionDrainer,
      loadToolDrainer: options.loadToolDrainer,
      waitUntil: options.waitUntil,
      cronSecret: options.cronSecret,
      heldToolSecret: options.heldToolSecret,
      drainSecret: options.toolDrainSecret,
      pollTimeoutMs,
      onError: options.onError,
    }),
  ];
  if (options.loadProjectionDrainer) {
    planes.push(
      createVercelBrainHandler({
        loadProjectionDrainer: options.loadProjectionDrainer,
        waitUntil: options.waitUntil,
        secret: options.brainSecret ?? options.cronSecret,
        pollTimeoutMs,
        onHasMore: options.onBrainHasMore,
        onError: options.onError,
      }),
    );
  }
  return composeVercelHandlers(...planes);
}

/**
 * Composable Vercel Control-Plane boundary supporting both:
 * - **Co-located** Control Plane + Runner (mounts `createVercelRunnerHandler` before `createVercelApiHandler`)
 * - **Separated** Control-Plane-only function (forwards straight to `createVercelApiHandler`)
 */
export function createVercelControlPlaneHandler(
  options: VercelControlPlaneHandlerOptions,
): VercelControlPlaneHandler {
  const hasRunnerHooks = Boolean(
    options.loadEnvironmentWorker
    || options.loadProjectionDrainer
    || options.loadWakeupDrainer
    || options.loadToolDrainer
    || options.cronSecret
    || options.heldToolSecret
    || options.toolDrainSecret
    || options.brainSecret
    || options.pollTimeoutMs !== undefined,
  );
  const apiHandler = createVercelApiHandler({
    loadApi: options.loadApi,
    waitUntil: options.waitUntil,
    onEventAccepted: options.onEventAccepted,
    onError: options.onError,
  });

  if (options.runnerEnabled !== false && hasRunnerHooks) {
    const runnerHandler = createVercelRunnerHandler({
      loadEnvironmentWorker: options.loadEnvironmentWorker,
      loadProjectionDrainer: options.loadProjectionDrainer,
      loadWakeupDrainer: options.loadWakeupDrainer,
      loadToolDrainer: options.loadToolDrainer,
      waitUntil: options.waitUntil,
      cronSecret: options.cronSecret,
      heldToolSecret: options.heldToolSecret,
      toolDrainSecret: options.toolDrainSecret,
      brainSecret: options.brainSecret,
      pollTimeoutMs: options.pollTimeoutMs,
      onBrainHasMore: options.onBrainHasMore,
      onError: options.onError,
    });
    return composeVercelHandlers(runnerHandler, apiHandler);
  }

  return {
    fetch: (request) => apiHandler.fetch(request),
  };
}
