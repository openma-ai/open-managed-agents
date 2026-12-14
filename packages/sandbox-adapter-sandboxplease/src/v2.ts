// Sandbox SDK v2 adapter for SandboxPlease (`SandboxAdapterPort<SandboxPleaseSandbox>`).
//
// acquire        `sandboxes.create` from the image (template) or `fromSnapshot`
// attach         `sandboxes.get`, `resume()` when paused ("gone" when killed or unknown)
// keepAlive      one exec: any call resets SandboxPlease's idle timeout
// pause/resume   `pause()` in place (kind "self"); providers without pause keep running
// checkpoint     `snapshot()` (kind "snapshot"); providers without snapshots return kind "self"
// snapshotEnvironment / deleteEnvironmentSnapshot / discard  `snapshot()` / `snapshots.delete`
// release        idempotent `kill`
// list           empty: SandboxPlease has no labels, so orphans end on the idle timeout
import { Buffer } from "node:buffer";
import {
  RetryableSandboxError,
  SandboxGoneError,
  type Acquired,
  type ResumeRef,
  type SandboxHandle,
  type SandboxLifecyclePort,
  type SandboxPlan,
} from "@open-managed-agents/sandbox";
import {
  SandboxAssemblyError,
  type SandboxAdapterPort,
  type SandboxVendorPort,
} from "@open-managed-agents/sandbox-port-kit/ports";
import type { Sandbox, SandboxPlease } from "sandboxplease";
import {
  createSandboxPleaseClient,
  errorCode,
  isGone,
  prepareSandboxPleaseRuntime,
  SANDBOXPLEASE_PROVIDER,
  SandboxPleaseSandbox,
  type SandboxPleaseConnection,
} from "./sandboxplease";
import { quote } from "./process";

/** The image SandboxPlease boots when the plan names no other. */
export const SANDBOXPLEASE_BASE_IMAGE = "sandboxplease/base";
/** SandboxPlease's default lifetime per run; a pause and resume restarts it. */
export const SANDBOXPLEASE_DEFAULT_MAX_LIFETIME_MS = 3_600_000;

export interface SandboxPleaseV2AdapterOptions {
  connection: SandboxPleaseConnection;
  /** Idle timeout set at create; every call resets it. Must exceed `plan.idleMs`. */
  leaseMs: number;
  /** Lifetime of one run, sent as the create `timeout`. */
  maxLifetimeMs?: number;
  /** Shell commands run once on each fresh sandbox. */
  setup?: string;
  /** For tests: a ready client instead of the optional SDK. */
  client?: SandboxPlease;
}

const UNSUPPORTED = new Set(["feature_not_supported", "feature_not_live"]);

function mapError(error: unknown): Error {
  if (error instanceof RetryableSandboxError || error instanceof SandboxGoneError) return error;
  const status = typeof error === "object" && error !== null && "status" in error ? Number(error.status) : 0;
  if (status === 429 || status === 502 || status === 503 || status === 504) {
    const retryAfter = typeof error === "object" && error !== null && "retryAfter" in error && typeof error.retryAfter === "number"
      ? error.retryAfter * 1000 : 1_000;
    return new RetryableSandboxError(`SandboxPlease is busy (${errorCode(error) ?? status})`, retryAfter, { cause: error });
  }
  if (isGone(error)) return new SandboxGoneError("SandboxPlease sandbox no longer exists", { cause: error });
  return error instanceof Error ? error : new Error(String(error));
}

export function createSandboxPleaseV2Adapter(options: SandboxPleaseV2AdapterOptions): SandboxAdapterPort<SandboxPleaseSandbox> {
  const { connection, leaseMs } = options;
  const maxLifetimeMs = options.maxLifetimeMs ?? SANDBOXPLEASE_DEFAULT_MAX_LIFETIME_MS;
  if (!Number.isSafeInteger(leaseMs) || leaseMs < 1_000 || leaseMs > 86_400_000) {
    throw new SandboxAssemblyError("SandboxPlease leaseMs must be between 1 s and 24 h");
  }
  if (!Number.isSafeInteger(maxLifetimeMs) || maxLifetimeMs < 1_000) {
    throw new SandboxAssemblyError("SandboxPlease maxLifetimeMs must be a positive number of milliseconds");
  }
  let clientPromise: Promise<SandboxPlease> | undefined = options.client ? Promise.resolve(options.client) : undefined;
  const client = () => (clientPromise ??= createSandboxPleaseClient(connection));

  const handleOf = (runtime: SandboxPleaseSandbox): SandboxHandle => ({
    provider: SANDBOXPLEASE_PROVIDER,
    runtimeId: runtime.id,
    metadata: { provider: runtime.provider },
  });

  const requireOwn = (value: { provider: string }) => {
    if (value.provider !== SANDBOXPLEASE_PROVIDER) throw new Error(`SandboxPlease adapter received a ${value.provider} reference`);
  };

  const checkPlan = (plan: SandboxPlan) => {
    if (plan.idleMs >= leaseMs) throw new Error(`SandboxPlease leaseMs (${leaseMs}) must exceed the plan idleMs (${plan.idleMs})`);
    if (plan.idleMs >= maxLifetimeMs) {
      throw new SandboxAssemblyError(`SandboxPlease maxLifetimeMs (${maxLifetimeMs}) must exceed the plan idleMs (${plan.idleMs})`);
    }
  };

  async function ready(
    sp: SandboxPlease,
    sandbox: Sandbox,
    started: { setup?: string } | null,
  ): Promise<Acquired<SandboxPleaseSandbox>> {
    try {
      const runtime = await prepareSandboxPleaseRuntime(sp, sandbox, started?.setup);
      return { runtime, handle: handleOf(runtime) };
    } catch (error) {
      if (started) await sandbox.kill().catch(() => undefined);
      throw mapError(error);
    }
  }

  async function create(plan: SandboxPlan, from: { image: string } | { snapshot: string }, signal: AbortSignal) {
    signal.throwIfAborted();
    checkPlan(plan);
    const template = "image" in from && from.image !== SANDBOXPLEASE_BASE_IMAGE ? from.image : undefined;
    if (template && /^e2b(?:\/|$)/u.test(connection.sandbox)) {
      throw new SandboxAssemblyError("SandboxPlease cannot use a custom OpenMA container image on E2B");
    }
    const sp = await client();
    let sandbox: Sandbox;
    try {
      sandbox = await sp.sandboxes.create({
        ...("snapshot" in from
          ? { fromSnapshot: from.snapshot }
          : { sandbox: connection.sandbox, size: connection.size, ...(template ? { template } : {}) }),
        timeout: Math.ceil(maxLifetimeMs / 1000),
        idleTimeout: Math.ceil(leaseMs / 1000),
      });
    } catch (error) {
      if ("snapshot" in from && isGone(error)) return "gone" as const;
      throw mapError(error);
    }
    const abandon = async () => {
      await sandbox.kill().catch(() => undefined);
      signal.throwIfAborted();
    };
    if (signal.aborted) await abandon();
    let acquired: Acquired<SandboxPleaseSandbox>;
    try {
      acquired = await ready(sp, sandbox, "image" in from ? { ...(options.setup ? { setup: options.setup } : {}) } : {});
    } catch (error) {
      if (signal.aborted) await abandon();
      if ("snapshot" in from && error instanceof SandboxGoneError) return "gone" as const;
      throw error;
    }
    if (signal.aborted) await abandon();
    return acquired;
  }

  async function attach(handle: SandboxHandle, signal: AbortSignal): Promise<Acquired<SandboxPleaseSandbox> | "gone"> {
    requireOwn(handle);
    signal.throwIfAborted();
    const sp = await client();
    try {
      const sandbox = await sp.sandboxes.get(handle.runtimeId);
      if (sandbox.status === "killed") return "gone";
      if (sandbox.status === "paused") await sandbox.resume();
      return await ready(sp, sandbox, null);
    } catch (error) {
      if (isGone(error)) return "gone";
      throw mapError(error);
    }
  }

  async function deleteSnapshot(id: string): Promise<void> {
    try {
      await (await client()).snapshots.delete(id);
    } catch (error) {
      if (!isGone(error)) throw mapError(error);
    }
  }

  const lifecycle: SandboxLifecyclePort<SandboxPleaseSandbox> = {
    handle: "changes",
    maxLifetimeMs,

    acquire(input) {
      if ("environmentSnapshot" in input.plan.from) {
        if (input.plan.from.environmentSnapshot.adapter !== SANDBOXPLEASE_PROVIDER) {
          throw new Error(`SandboxPlease adapter received an environment snapshot of adapter ${input.plan.from.environmentSnapshot.adapter}`);
        }
        return create(input.plan, { snapshot: input.plan.from.environmentSnapshot.ref }, input.signal);
      }
      return create(input.plan, { image: input.plan.from.image }, input.signal);
    },

    attach: (input) => attach(input.handle, input.signal),

    async keepAlive(input) {
      try {
        await input.runtime.execRaw("true", { timeoutMs: 30_000, env: {} });
        return "alive";
      } catch (error) {
        if (error instanceof SandboxGoneError || isGone(error)) return "gone";
        throw mapError(error);
      }
    },

    async checkpoint(input): Promise<ResumeRef> {
      input.signal.throwIfAborted();
      try {
        const sandbox = await (await client()).sandboxes.get(input.handle.runtimeId);
        const snapshot = await sandbox.snapshot();
        return { provider: SANDBOXPLEASE_PROVIDER, ref: snapshot.id, kind: "snapshot", metadata: { source: input.handle.runtimeId } };
      } catch (error) {
        if (UNSUPPORTED.has(errorCode(error) ?? "")) {
          return { provider: SANDBOXPLEASE_PROVIDER, ref: input.handle.runtimeId, kind: "self" };
        }
        throw mapError(error);
      }
    },

    async pause(input): Promise<ResumeRef> {
      input.signal.throwIfAborted();
      try {
        const sandbox = await (await client()).sandboxes.get(input.handle.runtimeId);
        await sandbox.pause();
      } catch (error) {
        if (!UNSUPPORTED.has(errorCode(error) ?? "")) throw mapError(error);
      }
      return { provider: SANDBOXPLEASE_PROVIDER, ref: input.handle.runtimeId, kind: "self" };
    },

    resume(input) {
      requireOwn(input.ref);
      if (input.ref.kind === "self") {
        return attach({ provider: SANDBOXPLEASE_PROVIDER, runtimeId: input.ref.ref }, input.signal);
      }
      return create(input.plan, { snapshot: input.ref.ref }, input.signal);
    },

    async release(input) {
      requireOwn(input.handle);
      try {
        const sandbox = await (await client()).sandboxes.get(input.handle.runtimeId);
        if (sandbox.status !== "killed") await sandbox.kill();
      } catch (error) {
        if (!isGone(error)) throw mapError(error);
      }
    },

    async discard(input) {
      requireOwn(input.ref);
      if (input.ref.kind === "snapshot") await deleteSnapshot(input.ref.ref);
    },

    async snapshotEnvironment(input) {
      input.signal.throwIfAborted();
      try {
        const sandbox = await (await client()).sandboxes.get(input.handle.runtimeId);
        return { adapter: SANDBOXPLEASE_PROVIDER, ref: (await sandbox.snapshot()).id };
      } catch (error) {
        throw mapError(error);
      }
    },

    async deleteEnvironmentSnapshot(input) {
      if (input.ref.adapter !== SANDBOXPLEASE_PROVIDER) {
        throw new Error(`SandboxPlease adapter received an environment snapshot of adapter ${input.ref.adapter}`);
      }
      await deleteSnapshot(input.ref.ref);
    },

    async list() {
      return [];
    },
  };

  const vendor: SandboxVendorPort<SandboxPleaseSandbox> = {
    sandboxIdentity: (runtime) => runtime.id,
    async exec(runtime, cmd, opts) {
      const command = opts?.stdin === undefined
        ? cmd
        : `printf '%s' '${Buffer.from(opts.stdin, "utf8").toString("base64")}' | base64 -d | /bin/sh -c ${quote(cmd)}`;
      return runtime.execRaw(command, {
        ...(opts?.timeoutMs === undefined ? {} : { timeoutMs: opts.timeoutMs }),
        env: runtime.commandEnv(cmd),
      });
    },
    async readFile(runtime, path) {
      try {
        return await runtime.readFileBytes(path);
      } catch (error) {
        if (error instanceof Error && error.message === "No such file in the SandboxPlease sandbox") return null;
        throw mapError(error);
      }
    },
    async writeFile(runtime, path, bytes) {
      await runtime.writeFileBytes(path, bytes);
    },
    setEnv: (runtime, env) => runtime.setEnvVars(env),
    asSandboxPort: (runtime) => runtime,
  };

  return { name: SANDBOXPLEASE_PROVIDER, lifecycle, vendor };
}
