// Sandbox SDK v2 adapter for Groundbox (`SandboxAdapterPort<GroundboxSandbox>`).
//
// lifecycle      handle "changes" (provider-assigned sandbox id); no
//                continuous-run cap (maxLifetimeMs null)
// acquire        create_sandbox from image, account default/template, or
//                environment snapshot; writes oma-managed / workspace /
//                session metadata and creation-time allow_hosts when egress
//                is limited; waits for running and prepares workspace +
//                /mnt/session/outputs + /mnt/memory. Aborted acquire deletes
//                the created sandbox before rejecting.
// attach         get_sandbox + wake (pausing/paused/shut_down); 404 or
//                stopped/failed/stopping → "gone"
// keepAlive      renewLease (update_sandbox timeout_minutes); 404 → "gone"
// checkpoint     keep_snapshot (portable memory+disk snapshot, kind "snapshot")
// pause          pause_sandbox (memory+disk kept in place, kind "self")
// resume         kind "self" → attach; kind "snapshot" → create_sandbox from
//                snapshot_id (404 → "gone")
// release        delete_sandbox (idempotent; 404 = done)
// discard        delete_snapshot for kind "snapshot"; no-op for kind "self"
// snapshotEnvironment / deleteEnvironmentSnapshot  keep_snapshot / delete_snapshot
// list           list_sandboxes (live: true, metadata filter) paginated
// vendor         execRaw, readFileBytes (missing file → null), writeFileBytes,
//                setEnvVars, applyFirewall (set_egress), asSandboxPort

import {
  RetryableSandboxError,
  SandboxGoneError,
  type Acquired,
  type EnvironmentSnapshotRef,
  type ResumeRef,
  type SandboxHandle,
  type SandboxLifecyclePort,
  type SandboxPlan,
} from "@open-managed-agents/sandbox";
import { compileFirewall } from "@open-managed-agents/sandbox-port-kit/firewall";
import {
  SandboxAssemblyError,
  type SandboxAdapterPort,
  type SandboxVendorPort,
} from "@open-managed-agents/sandbox-port-kit/ports";
import {
  GROUNDBOX_PROVIDER,
  GroundboxSandbox,
  apiError,
  clientFor,
  createSandbox,
  groundboxError,
  prepareWorkspace,
  retryAfterMs,
  trialMinutes,
  wake,
  withRetry,
  type GroundboxClient,
  type GroundboxSandboxOptions,
  type SdkSandbox,
} from "./groundbox";

/** `plan.from.image` when no custom OCI image is selected (uses GROUNDBOX_TEMPLATE or account default). */
export const GROUNDBOX_DEFAULT_IMAGE = "groundbox-default";

export const GROUNDBOX_MANAGED_LABEL = "oma-managed";
export const GROUNDBOX_WORKSPACE_LABEL = "oma-workspace-id";
export const GROUNDBOX_SESSION_LABEL = "oma-session-id";

export interface GroundboxV2AdapterOptions {
  connection: GroundboxSandboxOptions;
  /** Provider idle timeout renewed by keepAlive. Must exceed `plan.idleMs`. */
  leaseMs?: number;
  /** Platform channels allowed under limited egress firewall compilation. */
  channels?: string[];
  /** Optional pre-built client for tests. */
  client?: GroundboxClient;
}

function mapError(operation: string, error: unknown, notFound: "gone" | "error" = "gone"): Error {
  if (error instanceof RetryableSandboxError || error instanceof SandboxGoneError) return error;
  const wait = retryAfterMs(error);
  if (wait !== undefined) return new RetryableSandboxError(groundboxError(operation, error).message, wait, { cause: error });
  if (notFound === "gone" && apiError(error)?.status === 404) {
    return new SandboxGoneError(`Groundbox sandbox no longer exists (${operation})`, { cause: error });
  }
  return error instanceof Error && /^(Groundbox|Sandbox reported)/u.test(error.message)
    ? error
    : groundboxError(operation, error);
}

export function createGroundboxV2Adapter(
  options: GroundboxV2AdapterOptions,
): SandboxAdapterPort<GroundboxSandbox> {
  const connection = options.connection;
  const leaseMs = options.leaseMs ?? connection.timeoutMinutes * 60_000;
  if (!Number.isSafeInteger(leaseMs) || leaseMs < 60_000) {
    throw new SandboxAssemblyError("Groundbox leaseMs must be an integer of at least 60000 ms");
  }
  const timeoutMinutes = Math.max(1, Math.ceil(leaseMs / 60_000));
  const effectiveConnection: GroundboxSandboxOptions = { ...connection, timeoutMinutes };
  const channels = options.channels ?? [];

  let clientPromise: Promise<GroundboxClient> | undefined = options.client ? Promise.resolve(options.client) : undefined;
  const getClient = (): Promise<GroundboxClient> => {
    clientPromise ??= clientFor(effectiveConnection);
    clientPromise.catch(() => { clientPromise = undefined; });
    return clientPromise;
  };

  const requireOwn = (value: { provider: string }) => {
    if (value.provider !== GROUNDBOX_PROVIDER) {
      throw new Error(`Groundbox adapter received a ${value.provider} reference`);
    }
  };

  const requireOwnSnapshot = (value: EnvironmentSnapshotRef) => {
    if (value.adapter !== GROUNDBOX_PROVIDER) {
      throw new Error(`Groundbox adapter received an environment snapshot of adapter ${value.adapter}`);
    }
  };

  const handleOf = (id: string): SandboxHandle => ({
    provider: GROUNDBOX_PROVIDER,
    runtimeId: id,
  });

  async function createFrom(
    source: { image: string } | { snapshotId: string },
    plan: SandboxPlan,
    signal: AbortSignal,
  ): Promise<Acquired<GroundboxSandbox> | "gone"> {
    signal.throwIfAborted();
    if (plan.idleMs >= leaseMs) {
      throw new Error(`Groundbox leaseMs (${leaseMs}) must exceed plan idleMs (${plan.idleMs})`);
    }
    const client = await getClient();
    signal.throwIfAborted();

    const spec: Record<string, unknown> = {
      metadata: {
        [GROUNDBOX_MANAGED_LABEL]: "true",
        [GROUNDBOX_WORKSPACE_LABEL]: plan.labels.workspaceId,
        [GROUNDBOX_SESSION_LABEL]: plan.labels.sessionId,
      },
      timeout_minutes: timeoutMinutes,
      on_timeout: "pause",
      wake_on_request: true,
      ...(effectiveConnection.cpus === undefined ? {} : { cpus: effectiveConnection.cpus }),
      ...(effectiveConnection.memoryGb === undefined ? {} : { memory_gb: effectiveConnection.memoryGb }),
    };

    if ("snapshotId" in source) {
      spec.snapshot_id = source.snapshotId;
    } else if (source.image !== GROUNDBOX_DEFAULT_IMAGE) {
      spec.image = source.image;
    } else {
      spec.user = "root";
      if (effectiveConnection.template !== undefined) spec.template = effectiveConnection.template;
    }

    if (plan.egress !== null) {
      const rules = compileFirewall(plan.egress, { gateway: { hosts: [] }, channels });
      if (rules.mode === "allowlist") spec.allow_hosts = [...rules.allowHosts];
    }

    let sandbox: SdkSandbox;
    try {
      sandbox = await createSandbox(client, spec).catch(async (error: unknown) => {
        const api = apiError(error);
        const minutes = api?.code === "trial_limit" && api.details?.limit === "sandbox_lifetime"
          ? trialMinutes(api)
          : undefined;
        if (minutes === undefined) throw error;
        return createSandbox(client, { ...spec, timeout_minutes: Math.min(minutes, timeoutMinutes) });
      });
    } catch (error) {
      if ("snapshotId" in source && apiError(error)?.status === 404) return "gone";
      throw mapError("snapshotId" in source ? "restore" : "create", error, "error");
    }

    const abandon = async () => {
      await client.delete_sandbox(sandbox.id).catch(() => undefined);
    };

    try {
      if (signal.aborted) {
        await abandon();
        signal.throwIfAborted();
      }
      if (sandbox.status !== "running") {
        sandbox = await withRetry(() => client.wait_for_sandbox(sandbox.id, { timeout_s: effectiveConnection.readyTimeoutSeconds }));
      }
      if (sandbox.status !== "running") {
        throw new Error(`Groundbox sandbox did not start (${sandbox.status})`);
      }
      const workspaceRoot = await prepareWorkspace(client, sandbox.id);
      const dirs = await withRetry(() => client.run_command(sandbox.id, ["mkdir", "-p", "/mnt/session/outputs", "/mnt/memory"], { timeout_s: 30 }));
      if (dirs.exit_code !== 0) throw new Error("Groundbox could not prepare platform directories");
      if (signal.aborted) {
        await abandon();
        signal.throwIfAborted();
      }
      const runtime = new GroundboxSandbox(client, sandbox.id, effectiveConnection, workspaceRoot);
      return { runtime, handle: handleOf(sandbox.id) };
    } catch (error) {
      await abandon();
      if (signal.aborted) throw error;
      throw mapError("create", error, "error");
    }
  }

  async function attachHandle(
    handle: SandboxHandle,
    signal: AbortSignal,
  ): Promise<Acquired<GroundboxSandbox> | "gone"> {
    requireOwn(handle);
    signal.throwIfAborted();
    const client = await getClient();
    let sandbox: SdkSandbox;
    try {
      sandbox = await withRetry(() => client.get_sandbox(handle.runtimeId));
    } catch (error) {
      if (apiError(error)?.status === 404) return "gone";
      throw mapError("attach", error);
    }
    try {
      await wake(client, sandbox, effectiveConnection);
      const workspaceRoot = await prepareWorkspace(client, handle.runtimeId);
      const runtime = new GroundboxSandbox(client, handle.runtimeId, effectiveConnection, workspaceRoot);
      return { runtime, handle: handleOf(handle.runtimeId) };
    } catch (error) {
      if (error instanceof SandboxGoneError || apiError(error)?.status === 404) return "gone";
      throw mapError("attach", error);
    }
  }

  const lifecycle: SandboxLifecyclePort<GroundboxSandbox> = {
    handle: "changes",
    maxLifetimeMs: null,

    async acquire(input) {
      if ("environmentSnapshot" in input.plan.from) {
        requireOwnSnapshot(input.plan.from.environmentSnapshot);
        return createFrom({ snapshotId: input.plan.from.environmentSnapshot.ref }, input.plan, input.signal);
      }
      return createFrom({ image: input.plan.from.image }, input.plan, input.signal);
    },

    attach: (input) => attachHandle(input.handle, input.signal),

    async keepAlive(input) {
      try {
        await input.runtime.renewLease({ ttlMs: input.ttlMs ?? leaseMs });
        return "alive";
      } catch (error) {
        if (error instanceof SandboxGoneError) return "gone";
        throw mapError("keepAlive", error);
      }
    },

    async checkpoint(input): Promise<ResumeRef> {
      input.signal.throwIfAborted();
      const client = await getClient();
      try {
        const snapshot = await withRetry(() => client.keep_snapshot({ sandbox_id: input.handle.runtimeId }));
        return {
          provider: GROUNDBOX_PROVIDER,
          ref: snapshot.id,
          kind: "snapshot",
          metadata: { source: input.handle.runtimeId },
        };
      } catch (error) {
        throw mapError("checkpoint", error);
      }
    },

    async pause(input): Promise<ResumeRef> {
      input.signal.throwIfAborted();
      const client = await getClient();
      try {
        await withRetry(() => client.pause_sandbox(input.handle.runtimeId, { wake_on_request: true }));
      } catch (error) {
        throw mapError("pause", error);
      }
      return { provider: GROUNDBOX_PROVIDER, ref: input.handle.runtimeId, kind: "self" };
    },

    async resume(input) {
      requireOwn(input.ref);
      if (input.ref.kind === "self") {
        return attachHandle({ provider: GROUNDBOX_PROVIDER, runtimeId: input.ref.ref }, input.signal);
      }
      return createFrom({ snapshotId: input.ref.ref }, input.plan, input.signal);
    },

    async release(input) {
      requireOwn(input.handle);
      const client = await getClient();
      try {
        await withRetry(() => client.delete_sandbox(input.handle.runtimeId));
      } catch (error) {
        if (apiError(error)?.status !== 404) throw mapError("release", error);
      }
    },

    async discard(input) {
      requireOwn(input.ref);
      if (input.ref.kind !== "snapshot") return;
      const client = await getClient();
      try {
        await withRetry(() => client.delete_snapshot(input.ref.ref));
      } catch (error) {
        if (apiError(error)?.status !== 404) throw mapError("discard", error, "error");
      }
    },

    async snapshotEnvironment(input): Promise<EnvironmentSnapshotRef> {
      input.signal.throwIfAborted();
      const client = await getClient();
      try {
        const snapshot = await withRetry(() => client.keep_snapshot({
          sandbox_id: input.handle.runtimeId,
          label: `oma-env-${input.handle.runtimeId}`.slice(0, 200),
        }));
        return { adapter: GROUNDBOX_PROVIDER, ref: snapshot.id };
      } catch (error) {
        throw mapError("snapshotEnvironment", error);
      }
    },

    async deleteEnvironmentSnapshot(input) {
      requireOwnSnapshot(input.ref);
      const client = await getClient();
      try {
        await withRetry(() => client.delete_snapshot(input.ref.ref));
      } catch (error) {
        if (apiError(error)?.status !== 404) throw mapError("deleteEnvironmentSnapshot", error, "error");
      }
    },

    async list(input) {
      const client = await getClient();
      const metadata: Record<string, string> = { [GROUNDBOX_MANAGED_LABEL]: "true" };
      if (input.labels.workspaceId !== undefined) metadata[GROUNDBOX_WORKSPACE_LABEL] = input.labels.workspaceId;
      if (input.labels.sessionId !== undefined) metadata[GROUNDBOX_SESSION_LABEL] = input.labels.sessionId;
      const found: Awaited<ReturnType<SandboxLifecyclePort<GroundboxSandbox>["list"]>> = [];
      let cursor: string | undefined;
      for (;;) {
        input.signal.throwIfAborted();
        let page: { data: SdkSandbox[]; next_cursor: string | null };
        try {
          page = await withRetry(() => client.list_sandboxes({
            live: true,
            metadata,
            ...(cursor === undefined ? {} : { cursor }),
          }));
        } catch (error) {
          throw mapError("list", error, "error");
        }
        for (const item of page.data) {
          const itemMeta = item.metadata ?? {};
          if (Object.entries(metadata).some(([k, v]) => itemMeta[k] !== v)) continue;
          const workspaceId = itemMeta[GROUNDBOX_WORKSPACE_LABEL];
          const sessionId = itemMeta[GROUNDBOX_SESSION_LABEL];
          if (!workspaceId || !sessionId) continue;
          found.push({
            handle: handleOf(item.id),
            labels: { workspaceId, sessionId },
            createdAt: item.created_at ?? new Date().toISOString(),
          });
        }
        if (!page.next_cursor) break;
        cursor = page.next_cursor;
      }
      return found;
    },
  };

  const vendor: SandboxVendorPort<GroundboxSandbox> = {
    sandboxIdentity: (runtime) => runtime.id,
    exec(runtime, cmd, opts) {
      return runtime.execRaw(cmd, opts);
    },
    async readFile(runtime, path) {
      try {
        return await runtime.readFileBytes(path);
      } catch (error) {
        if (error instanceof Error && error.message.startsWith("No such file in the Groundbox sandbox")) {
          return null;
        }
        throw error;
      }
    },
    async writeFile(runtime, path, bytes) {
      await runtime.writeFileBytes(path, bytes);
    },
    setEnv(runtime, env) {
      return runtime.setEnvVars(env);
    },
    async applyFirewall(runtime, rules) {
      const client = await getClient();
      try {
        await withRetry(() => client.set_egress(
          runtime.id,
          rules.mode === "open" ? { allow_hosts: null } : { allow_hosts: [...rules.allowHosts] },
        ));
      } catch (error) {
        throw mapError("applyFirewall", error);
      }
    },
    asSandboxPort: (runtime) => runtime,
  };

  return { name: GROUNDBOX_PROVIDER, lifecycle, vendor };
}
