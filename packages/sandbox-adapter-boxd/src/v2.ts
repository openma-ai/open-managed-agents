// Sandbox SDK v2 adapter for boxd (`SandboxAdapterPort<BoxdSandbox>`): one
// isolated boxd machine per Session sandbox, over the BoxdSandbox runtime in
// ./boxd.
//
// lifecycle      handle "changes" (boxd assigns machine ids); no
//                continuous-run cap (maxLifetimeMs null)
// acquire        machines.create (isolated, SSH off, no auto-suspend) from
//                the plan's image: BOXD_DEFAULT_IMAGE or a snapshot name, with
//                oma-workspace-id / oma-session-id labels and oma-machine = its
//                own name; then readiness and /workspace preparation. An
//                environment snapshot → "gone". When the signal aborts while
//                the machine is being made, it is deleted once creation
//                finishes (within BOXD_READY_TIMEOUT_MS) and acquire throws.
// attach         machines.get, then wake / resume / start a machine that
//                hibernated, is in standby or was stopped ("gone" when not
//                found, failed or destroyed)
// keepAlive      machines.get: "alive" while the machine exists and is not
//                stopped; a machine has no lease to set, so ttlMs is ignored
// pause          machines.hibernate (disk and memory kept), kind "self";
//                attach / resume wakes it. A machine already in standby or
//                hibernated is left as it is.
// checkpoint     boxd snapshots are not mapped: kind "self"
// resume         kind "self" = attach; kind "snapshot" is never issued → "gone"
// release        machines.delete by the handle's id; not found = done
// readFile       null when the file is missing and the machine is not
// discard        no-op (every ref is the sandbox itself)
// list           machines.list by the oma-managed label, BOXD_LABELS and
//                Session labels; only machines whose oma-machine label is
//                their own name and whose name has BOXD_NAME_PREFIX (never a
//                fork or a restore of a sandbox)
// snapshotEnvironment / deleteEnvironmentSnapshot: omitted (no environment
//                cache is built for boxd)
// storage, egress: no native ports, so createSandboxPorts composes the
//                port-kit defaults (copy sync, gateway egress relay)
// rate limited or a conflicting state → RetryableSandboxError; machine gone
// mid-call → SandboxGoneError

import {
  RetryableSandboxError,
  SandboxGoneError,
  type Acquired,
  type ResumeRef,
  type SandboxHandle,
  type SandboxLifecyclePort,
  type SandboxPlan,
} from "@open-managed-agents/sandbox";
import { DEFAULT_WORKSPACE_ROOT } from "@open-managed-agents/sandbox";
import type { SandboxAdapterPort, SandboxVendorPort } from "@open-managed-agents/sandbox-port-kit/ports";
import {
  BOXD_MACHINE_LABEL,
  BOXD_PROVIDER,
  BoxdSandbox,
  GONE_STATUSES,
  createMachine,
  labelValue,
  loadSdk,
  newClient,
  wakeMachine,
  type BoxdClient,
  type BoxdMachineInfo,
  type BoxdSandboxOptions,
  type BoxdSdkModule,
} from "./boxd";

/** `plan.from.image` for boxd's default Ubuntu image. Any other image is the
 * name of a boxd snapshot to boot from. */
export const BOXD_DEFAULT_IMAGE = "boxd-default";

/** Labels on every machine this adapter creates. */
export const BOXD_MANAGED_LABEL = "oma-managed";
export const BOXD_WORKSPACE_LABEL = "oma-workspace-id";
export const BOXD_SESSION_LABEL = "oma-session-id";

/** How long a rate-limited call waits before the core retries it. */
const RETRY_AFTER_MS = 1_000;

export interface BoxdV2AdapterOptions {
  connection: BoxdSandboxOptions;
  /** Loads `@boxd-sh/sdk` (tests pass a fake module). Default: a lazy import. */
  load?: () => Promise<BoxdSdkModule>;
}

interface Connected {
  client: BoxdClient;
  sdk: BoxdSdkModule;
  isNotFound(error: unknown): boolean;
}

function causes(error: unknown): unknown[] {
  const chain: unknown[] = [];
  for (let current = error; current !== undefined && chain.length < 5; current = (current as { cause?: unknown } | null)?.cause) {
    chain.push(current);
  }
  return chain;
}

function hasCause(error: unknown, type: BoxdSdkModule["NotFoundError"] | undefined): boolean {
  return type !== undefined && causes(error).some((item) => item instanceof type);
}

export function createBoxdV2Adapter(options: BoxdV2AdapterOptions): SandboxAdapterPort<BoxdSandbox> {
  const connection = options.connection;
  const load = options.load ?? loadSdk;
  let connecting: Promise<Connected> | undefined;

  /** One client for every sandbox of this adapter, made on first use. */
  const connect = (): Promise<Connected> => {
    connecting ??= load().then((sdk) => ({
      sdk,
      client: newClient(sdk, connection),
      isNotFound: (error: unknown) => hasCause(error, sdk.NotFoundError),
    }));
    // A failed load is not cached: the next call tries again.
    connecting.catch(() => { connecting = undefined; });
    return connecting;
  };

  const mapError = (sdk: BoxdSdkModule, error: unknown, notFound: "gone" | "error" = "gone"): Error => {
    if (error instanceof RetryableSandboxError || error instanceof SandboxGoneError) return error;
    const message = error instanceof Error ? error.message : String(error);
    if (hasCause(error, sdk.RateLimitError) || hasCause(error, sdk.ConflictError)) {
      return new RetryableSandboxError(message, RETRY_AFTER_MS, { cause: error });
    }
    if (notFound === "gone" && hasCause(error, sdk.NotFoundError)) return new SandboxGoneError(message, { cause: error });
    return error instanceof Error ? error : new Error(message);
  };

  const requireOwn = (value: { provider: string }) => {
    if (value.provider !== BOXD_PROVIDER) throw new Error(`boxd adapter received a ${value.provider} reference`);
  };

  const handleOf = (runtime: BoxdSandbox): SandboxHandle => ({
    provider: BOXD_PROVIDER,
    runtimeId: runtime.id,
    metadata: { name: runtime.name },
  });

  const sandboxOf = (connected: Connected, machine: BoxdMachineInfo) =>
    new BoxdSandbox(connected.client, machine.id, machine.name, connection, connected.isNotFound, DEFAULT_WORKSPACE_ROOT);

  async function attachHandle(handle: SandboxHandle, signal: AbortSignal): Promise<Acquired<BoxdSandbox> | "gone"> {
    requireOwn(handle);
    signal.throwIfAborted();
    const connected = await connect();
    let machine: BoxdMachineInfo;
    try {
      machine = await connected.client.machines.get(handle.runtimeId);
    } catch (error) {
      if (connected.isNotFound(error)) return "gone";
      throw mapError(connected.sdk, error);
    }
    if (GONE_STATUSES.has(machine.status)) return "gone";
    try {
      await wakeMachine(connected.client, machine, connection.readyTimeoutMs);
    } catch (error) {
      if (connected.isNotFound(error)) return "gone";
      throw mapError(connected.sdk, error);
    }
    const runtime = sandboxOf(connected, machine);
    return { runtime, handle: handleOf(runtime) };
  }

  const selfRef = (handle: SandboxHandle): ResumeRef => ({
    provider: BOXD_PROVIDER,
    ref: handle.runtimeId,
    kind: "self",
  });

  const lifecycle: SandboxLifecyclePort<BoxdSandbox> = {
    handle: "changes",
    maxLifetimeMs: null,

    async acquire(input) {
      input.signal.throwIfAborted();
      // snapshotEnvironment is omitted, so the core never issues one.
      if (!("image" in input.plan.from)) return "gone";
      const image = input.plan.from.image;
      const connected = await connect();
      input.signal.throwIfAborted();
      let runtime: BoxdSandbox;
      try {
        runtime = await createMachine(connected.client, connected.isNotFound, connection, {
          snapshot: image === BOXD_DEFAULT_IMAGE ? undefined : image,
          labels: planLabels(input.plan),
        });
      } catch (error) {
        // Not found here is a missing snapshot: configuration, not a lost sandbox.
        throw mapError(connected.sdk, error, "error");
      }
      if (input.signal.aborted) {
        // The caller gave up while the machine was being made, so nobody
        // will release it: delete it here, by the id create returned.
        // destroy() only rejects with an Error ("boxd delete failed: ...").
        await runtime.destroy().catch((deleteError: Error) => {
          throw new Error(
            `boxd acquire was aborted; deleting machine ${runtime.id} failed (${deleteError.message}), delete it by hand`,
            { cause: input.signal.reason },
          );
        });
        input.signal.throwIfAborted();
      }
      return { runtime, handle: handleOf(runtime) };
    },

    attach(input) {
      return attachHandle(input.handle, input.signal);
    },

    async keepAlive(input) {
      const connected = await connect();
      try {
        const machine = await connected.client.machines.get(input.runtime.id);
        // A stopped machine runs no commands; attach starts it again.
        return GONE_STATUSES.has(machine.status) || machine.status === "stopped" ? "gone" : "alive";
      } catch (error) {
        if (connected.isNotFound(error)) return "gone";
        throw mapError(connected.sdk, error);
      }
    },

    async checkpoint(input) {
      input.signal.throwIfAborted();
      return selfRef(input.handle);
    },

    async pause(input) {
      input.signal.throwIfAborted();
      const connected = await connect();
      try {
        const machine = await connected.client.machines.get(input.runtime.id);
        // Standby already stops compute, and hibernation reads as standby
        // until it completes: either way there is nothing left to do.
        if (machine.status !== "hibernated" && machine.status !== "suspended") {
          await connected.client.machines.hibernate(input.runtime.id);
        }
      } catch (error) {
        throw mapError(connected.sdk, error);
      }
      return selfRef(input.handle);
    },

    async resume(input) {
      requireOwn(input.ref);
      if (input.ref.kind !== "self") return "gone";
      return attachHandle({ provider: BOXD_PROVIDER, runtimeId: input.ref.ref }, input.signal);
    },

    async release(input) {
      requireOwn(input.handle);
      const connected = await connect();
      try {
        await connected.client.machines.delete(input.handle.runtimeId);
      } catch (error) {
        if (!connected.isNotFound(error)) throw mapError(connected.sdk, error);
      }
    },

    async discard(input) {
      requireOwn(input.ref);
    },

    async list(input) {
      input.signal.throwIfAborted();
      const connected = await connect();
      // BOXD_LABELS scope the listing to this deployment's machines.
      const filter: Record<string, string> = { ...connection.labels, [BOXD_MANAGED_LABEL]: "true" };
      if (input.labels.workspaceId !== undefined) filter[BOXD_WORKSPACE_LABEL] = labelValue(input.labels.workspaceId);
      if (input.labels.sessionId !== undefined) filter[BOXD_SESSION_LABEL] = labelValue(input.labels.sessionId);
      let machines: BoxdMachineInfo[];
      try {
        machines = await connected.client.machines.list({
          ...(connection.org ? { org: connection.org } : {}),
          labels: filter,
        });
      } catch (error) {
        throw mapError(connected.sdk, error);
      }
      const found: Awaited<ReturnType<SandboxLifecyclePort<BoxdSandbox>["list"]>> = [];
      for (const machine of machines) {
        // A failed machine is still listed, so orphan reaping can delete it.
        if (machine.status === "destroyed") continue;
        // The server filters by label; check again so a looser match never
        // reaches orphan reaping.
        if (Object.entries(filter).some(([key, value]) => machine.labels[key] !== value)) continue;
        // A fork or a restore copies the labels under a new name: never ours.
        if (machine.labels[BOXD_MACHINE_LABEL] !== machine.name || !machine.name.startsWith(connection.namePrefix)) continue;
        const workspaceId = machine.labels[BOXD_WORKSPACE_LABEL];
        const sessionId = machine.labels[BOXD_SESSION_LABEL];
        if (!workspaceId || !sessionId) continue;
        found.push({
          handle: { provider: BOXD_PROVIDER, runtimeId: machine.id, metadata: { name: machine.name } },
          labels: { workspaceId, sessionId },
          // Unknown age counts as new, so it is never reaped on a guess.
          createdAt: (machine.createdAt ?? new Date()).toISOString(),
        });
      }
      return found;
    },
  };

  const vendor: SandboxVendorPort<BoxdSandbox> = {
    sandboxIdentity: (runtime) => runtime.id,
    async exec(runtime, cmd, opts) {
      try {
        return await runtime.execRaw(cmd, {
          ...(opts?.stdin !== undefined ? { stdin: opts.stdin } : {}),
          ...(opts?.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
        });
      } catch (error) {
        throw mapError((await connect()).sdk, error);
      }
    },
    async readFile(runtime, path) {
      try {
        return await runtime.readFileBytes(path);
      } catch (error) {
        const connected = await connect();
        if (!connected.isNotFound(error)) throw mapError(connected.sdk, error);
        // A missing file and a missing machine raise the same error: the
        // file is missing only while the machine is still there.
        try {
          const machine = await connected.client.machines.get(runtime.id);
          if (!GONE_STATUSES.has(machine.status)) return null;
        } catch (lookupError) {
          if (!connected.isNotFound(lookupError)) throw mapError(connected.sdk, lookupError);
        }
        throw new SandboxGoneError(`boxd machine ${runtime.id} is gone`, { cause: error });
      }
    },
    async writeFile(runtime, path, bytes) {
      try {
        await runtime.writeFileBytes(path, bytes);
      } catch (error) {
        throw mapError((await connect()).sdk, error);
      }
    },
    setEnv(runtime, env) {
      return runtime.setEnvVars(env);
    },
    asSandboxPort: (runtime) => runtime,
  };

  return { name: BOXD_PROVIDER, lifecycle, vendor };
}

/** The machine labels for a plan: the marker plus the Session's labels. */
export function planLabels(plan: Pick<SandboxPlan, "labels">): Record<string, string> {
  return {
    [BOXD_MANAGED_LABEL]: "true",
    [BOXD_WORKSPACE_LABEL]: labelValue(plan.labels.workspaceId),
    [BOXD_SESSION_LABEL]: labelValue(plan.labels.sessionId),
  };
}
