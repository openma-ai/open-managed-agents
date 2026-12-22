// Sandbox SDK v2 adapter for Daytona (`SandboxAdapterPort<DaytonaSandbox>`).
//
// Explicit capability degradation:
// - lifecycle.handle = "changes"; maxLifetimeMs = null (activity lease renewed via refreshActivity)
// - acquire creates a Daytona sandbox from `plan.from.image` with oma-managed /
//   oma-workspace-id / oma-session-id labels and ensures standard directories.
//   An environment snapshot source returns "gone" (snapshotEnvironment is omitted).
// - attach looks up the sandbox via client.get(), wakes stopped/paused/archived
//   sandboxes via sandbox.start(), and returns "gone" for 404/destroyed.
// - keepAlive calls refreshActivity() ("gone" on 404/stopped).
// - pause stops the sandbox in place (kind: "self"); checkpoint returns kind: "self".
// - resume attaches kind: "self" and returns "gone" for kind: "snapshot".
// - list queries client.list(labels) when supported by the installed SDK and
//   verifies exact label ownership before returning orphan candidates.
// - storage & egress omit native ports so `createSandboxPorts` composes the
//   port-kit defaults (copy sync and gateway egress relay).

import {
  RetryableSandboxError,
  SandboxGoneError,
  type Acquired,
  type ResumeRef,
  type SandboxHandle,
  type SandboxLifecyclePort,
} from "@open-managed-agents/sandbox";
import type { SandboxAdapterPort, SandboxVendorPort } from "@open-managed-agents/sandbox-port-kit/ports";

import {
  DAYTONA_PROVIDER,
  DaytonaSandbox,
  daytonaErrorStatus,
  isDaytonaNotFound,
  loadDaytonaClient,
  prepareDaytonaWorkspace,
  probeDaytonaWorkspaceRoot,
  type DaytonaClient,
  type DaytonaConnectionOptions,
  type DaytonaSandboxInstance,
} from "./daytona";

export const DAYTONA_MANAGED_LABEL = "oma-managed";
export const DAYTONA_WORKSPACE_LABEL = "oma-workspace-id";
export const DAYTONA_SESSION_LABEL = "oma-session-id";

const RETRY_AFTER_MS = 1_000;
const GONE_STATES = new Set(["destroyed", "destroying"]);
const STOPPED_STATES = new Set(["stopped", "paused", "archived"]);

export interface DaytonaV2AdapterOptions {
  connection: DaytonaConnectionOptions;
  /** Optional pre-built client (or tests injecting a mock SDK client). */
  client?: DaytonaClient;
}

function isRetryableStatus(status: number | undefined): boolean {
  return status === 429 || status === 502 || status === 503 || status === 504;
}

function mapError(error: unknown, notFound: "gone" | "error" = "gone"): Error {
  if (error instanceof RetryableSandboxError || error instanceof SandboxGoneError) return error;
  const status = daytonaErrorStatus(error);
  const message = error instanceof Error ? error.message : String(error);
  if (isRetryableStatus(status)) {
    return new RetryableSandboxError(message, RETRY_AFTER_MS, { cause: error });
  }
  if (notFound === "gone" && isDaytonaNotFound(error)) {
    return new SandboxGoneError(message, { cause: error });
  }
  return error instanceof Error ? error : new Error(message);
}

function toIsoTimestamp(value: string | Date | undefined): string {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "string" && !Number.isNaN(Date.parse(value))) {
    return new Date(value).toISOString();
  }
  return new Date().toISOString();
}

export function createDaytonaV2Adapter(
  options: DaytonaV2AdapterOptions,
): SandboxAdapterPort<DaytonaSandbox> {
  const { connection } = options;
  let clientPromise: Promise<DaytonaClient> | undefined;

  const getClient = (): Promise<DaytonaClient> => {
    if (options.client) return Promise.resolve(options.client);
    clientPromise ??= loadDaytonaClient(connection);
    clientPromise.catch(() => { clientPromise = undefined; });
    return clientPromise;
  };

  const requireOwn = (value: { provider: string }) => {
    if (value.provider !== DAYTONA_PROVIDER) {
      throw new Error(`daytona adapter received a ${value.provider} reference`);
    }
  };

  const handleOf = (sandbox: DaytonaSandboxInstance): SandboxHandle => ({
    provider: DAYTONA_PROVIDER,
    runtimeId: sandbox.id,
    ...(sandbox.name ? { metadata: { name: sandbox.name } } : {}),
  });

  const sandboxOf = (
    client: DaytonaClient,
    sandbox: DaytonaSandboxInstance,
    sessionId: string,
    workspaceRoot: string,
  ): DaytonaSandbox => new DaytonaSandbox({
    ...connection,
    sessionId,
    client,
    existingHandle: { client, sandbox },
    workspaceRoot,
  });

  const selfRef = (handle: SandboxHandle): ResumeRef => ({
    provider: DAYTONA_PROVIDER,
    ref: handle.runtimeId,
    kind: "self",
  });

  async function attachHandle(
    handle: SandboxHandle,
    sessionId: string,
    signal: AbortSignal,
  ): Promise<Acquired<DaytonaSandbox> | "gone"> {
    requireOwn(handle);
    signal.throwIfAborted();
    const client = await getClient();
    if (!client.get) {
      throw new Error("Daytona SDK client does not expose get() for sandbox attachment");
    }
    let sandbox: DaytonaSandboxInstance;
    try {
      sandbox = await client.get(handle.runtimeId);
    } catch (error) {
      if (isDaytonaNotFound(error)) return "gone";
      throw mapError(error);
    }
    if (sandbox.refreshData) {
      try {
        await sandbox.refreshData();
      } catch (error) {
        if (isDaytonaNotFound(error)) return "gone";
        throw mapError(error);
      }
    }
    const state = sandbox.state ?? "";
    if (GONE_STATES.has(state)) return "gone";
    if (STOPPED_STATES.has(state) && sandbox.start) {
      try {
        await sandbox.start(300);
      } catch (error) {
        if (isDaytonaNotFound(error)) return "gone";
        throw mapError(error);
      }
    }
    let workspaceRoot: string;
    try {
      workspaceRoot = await probeDaytonaWorkspaceRoot(sandbox);
    } catch (error) {
      if (isDaytonaNotFound(error)) return "gone";
      throw mapError(error);
    }
    return {
      runtime: sandboxOf(client, sandbox, sessionId, workspaceRoot),
      handle: handleOf(sandbox),
    };
  }

  const lifecycle: SandboxLifecyclePort<DaytonaSandbox> = {
    handle: "changes",
    maxLifetimeMs: null,

    async acquire(input) {
      input.signal.throwIfAborted();
      if (!("image" in input.plan.from)) return "gone";
      const client = await getClient();
      input.signal.throwIfAborted();

      const labels = {
        [DAYTONA_MANAGED_LABEL]: "true",
        [DAYTONA_WORKSPACE_LABEL]: input.plan.labels.workspaceId,
        [DAYTONA_SESSION_LABEL]: input.plan.labels.sessionId,
      };
      let sandbox: DaytonaSandboxInstance;
      try {
        sandbox = await client.create({
          image: input.plan.from.image,
          labels,
        });
      } catch (error) {
        throw mapError(error, "error");
      }

      const cleanupOnFailure = async () => {
        await client.delete(sandbox).catch(() => undefined);
      };

      if (input.signal.aborted) {
        await cleanupOnFailure();
        input.signal.throwIfAborted();
      }

      let workspaceRoot: string;
      try {
        workspaceRoot = await prepareDaytonaWorkspace(sandbox);
      } catch (error) {
        await cleanupOnFailure();
        throw error;
      }
      if (input.signal.aborted) {
        await cleanupOnFailure();
        input.signal.throwIfAborted();
      }

      return { runtime: sandboxOf(client, sandbox, input.scope.sessionId, workspaceRoot), handle: handleOf(sandbox) };
    },

    attach(input) {
      return attachHandle(input.handle, input.scope.sessionId, input.signal);
    },

    async keepAlive(input) {
      try {
        await input.runtime.renewLease();
        return "alive";
      } catch (error) {
        if (error instanceof SandboxGoneError) return "gone";
        throw mapError(error);
      }
    },

    async checkpoint(input) {
      requireOwn(input.handle);
      input.signal.throwIfAborted();
      return selfRef(input.handle);
    },

    async pause(input) {
      requireOwn(input.handle);
      input.signal.throwIfAborted();
      try {
        await input.runtime.suspend({ kind: "filesystem" });
      } catch (error) {
        throw mapError(error);
      }
      return selfRef(input.handle);
    },

    async resume(input) {
      requireOwn(input.ref);
      if (input.ref.kind !== "self") return "gone";
      return attachHandle(
        { provider: DAYTONA_PROVIDER, runtimeId: input.ref.ref },
        input.scope.sessionId,
        input.signal,
      );
    },

    async release(input) {
      requireOwn(input.handle);
      const client = await getClient();
      if (!client.get) {
        throw new Error("Daytona SDK client does not expose get() for sandbox release");
      }
      let sandbox: DaytonaSandboxInstance;
      try {
        sandbox = await client.get(input.handle.runtimeId);
      } catch (error) {
        if (isDaytonaNotFound(error)) return;
        throw mapError(error);
      }
      try {
        await client.delete(sandbox);
      } catch (error) {
        if (!isDaytonaNotFound(error)) throw mapError(error);
      }
    },

    async discard(input) {
      requireOwn(input.ref);
    },

    async list(input) {
      input.signal.throwIfAborted();
      const client = await getClient();
      if (!client.list) return [];
      const filter: Record<string, string> = {
        [DAYTONA_MANAGED_LABEL]: "true",
      };
      if (input.labels.workspaceId !== undefined) filter[DAYTONA_WORKSPACE_LABEL] = input.labels.workspaceId;
      if (input.labels.sessionId !== undefined) filter[DAYTONA_SESSION_LABEL] = input.labels.sessionId;
      let listed: DaytonaSandboxInstance[] | { items: DaytonaSandboxInstance[] };
      try {
        listed = await client.list(filter);
      } catch (error) {
        throw mapError(error);
      }
      const items = Array.isArray(listed) ? listed : listed.items;
      const found: Awaited<ReturnType<SandboxLifecyclePort<DaytonaSandbox>["list"]>> = [];
      for (const sandbox of items) {
        if (GONE_STATES.has(sandbox.state ?? "")) continue;
        const labels = sandbox.labels ?? {};
        if (Object.entries(filter).some(([key, value]) => labels[key] !== value)) continue;
        const workspaceId = labels[DAYTONA_WORKSPACE_LABEL];
        const sessionId = labels[DAYTONA_SESSION_LABEL];
        if (!workspaceId || !sessionId) continue;
        found.push({
          handle: handleOf(sandbox),
          labels: { workspaceId, sessionId },
          createdAt: toIsoTimestamp(sandbox.createdAt),
        });
      }
      return found;
    },
  };

  const vendor: SandboxVendorPort<DaytonaSandbox> = {
    sandboxIdentity: (runtime) => runtime.id,
    async exec(runtime, cmd, opts) {
      try {
        return await runtime.execRaw(cmd, {
          ...(opts?.stdin !== undefined ? { stdin: opts.stdin } : {}),
          ...(opts?.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
        });
      } catch (error) {
        throw mapError(error);
      }
    },
    async readFile(runtime, path) {
      try {
        return await runtime.readFileBytes(path);
      } catch (error) {
        if (!isDaytonaNotFound(error)) throw mapError(error);
        if ((await runtime.status()) === "stopped") {
          throw new SandboxGoneError(`Daytona sandbox ${runtime.id} is gone`, { cause: error });
        }
        return null;
      }
    },
    async writeFile(runtime, path, bytes) {
      try {
        await runtime.writeFileBytes(path, bytes);
      } catch (error) {
        throw mapError(error);
      }
    },
    setEnv(runtime, env) {
      return runtime.setEnvVars(env);
    },
    asSandboxPort: (runtime) => runtime,
  };

  return { name: DAYTONA_PROVIDER, lifecycle, vendor };
}
