import {
  parseExecResult,
  type Acquired,
  type ResumeRef,
  type SandboxCheckpointHandle,
  type SandboxFactoryContext,
  type SandboxFactoryEnv,
  type SandboxHandle,
  type SandboxLifecyclePort,
} from "@open-managed-agents/sandbox";
import {
  SandboxAssemblyError,
  type SandboxAdapterPort,
  type SandboxVendorPort,
} from "@open-managed-agents/sandbox-port-kit/ports";
import type { RuntimeResourceScope } from "@open-managed-agents/runtime-resource-contract";
import {
  createBoxLiteProvider,
  type BoxLiteManagedRuntime,
  type BoxLiteProviderOptions,
  type BoxLiteProviderPort,
} from "./boxlite";

export interface BoxLiteV2AdapterOptions extends BoxLiteProviderOptions {
  leaseTtlMs: number;
  /** Runtime context used for BoxLite's provider-neutral lifecycle calls. */
  context?(scope: RuntimeResourceScope, plan: unknown): SandboxFactoryContext;
  environment?(scope: RuntimeResourceScope): SandboxFactoryEnv;
}

export interface BoxLiteV2Adapter extends SandboxAdapterPort<BoxLiteManagedRuntime> {
  /** Complete BoxLite provider inventory and native resource surface. */
  readonly boxlite: BoxLiteProviderPort;
}

const CHECKPOINT_KEY = "boxliteCheckpoint";

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

/**
 * Compose the managed BoxLite provider as a native Sandbox SDK v2 adapter.
 * Provider-native BoxLite APIs remain available on `boxlite` while the session
 * core receives the standard lifecycle and vendor Ports.
 */
export function createBoxLiteV2Adapter(
  options: BoxLiteV2AdapterOptions,
): BoxLiteV2Adapter {
  if (!Number.isSafeInteger(options.leaseTtlMs) || options.leaseTtlMs <= 0) {
    throw new SandboxAssemblyError(`${options.providerId}: leaseTtlMs must be a positive integer`);
  }
  const provider = createBoxLiteProvider(options);
  const name = options.providerId;
  const contextOf = (scope: RuntimeResourceScope, plan: unknown): SandboxFactoryContext =>
    options.context?.(scope, plan) ?? { sessionId: scope.sessionId, workdir: "/workspace" };
  const envOf = (scope: RuntimeResourceScope): SandboxFactoryEnv =>
    options.environment?.(scope) ?? {};

  const handleOf = (runtime: BoxLiteManagedRuntime): SandboxHandle => {
    const handle = runtime.runtimeHandle();
    if (handle.provider !== name) throw new Error(`${name}: runtime belongs to provider ${handle.provider}`);
    return { provider: handle.provider, runtimeId: handle.runtimeId };
  };
  const requireOwn = (value: { provider: string }, what: string) => {
    if (value.provider !== name) throw new Error(`${name}: ${what} belongs to provider ${value.provider}`);
  };
  const selfRef = (handle: SandboxHandle): ResumeRef => ({ provider: name, ref: handle.runtimeId, kind: "self" });
  const checkpointRef = (checkpoint: SandboxCheckpointHandle): ResumeRef => ({
    provider: name,
    ref: checkpoint.checkpointId,
    kind: checkpoint.scope === "portable" ? "snapshot" : "self",
    metadata: { [CHECKPOINT_KEY]: JSON.stringify(checkpoint) },
  });
  const checkpointOf = (ref: ResumeRef): SandboxCheckpointHandle | null => {
    const raw = ref.metadata?.[CHECKPOINT_KEY];
    return typeof raw === "string" ? JSON.parse(raw) as SandboxCheckpointHandle : null;
  };
  const preferred = (kinds: readonly ("filesystem" | "memory")[]) =>
    kinds.includes("filesystem") ? "filesystem" as const : kinds[0];

  async function ready(runtime: BoxLiteManagedRuntime, signal: AbortSignal): Promise<boolean> {
    const started = Date.now();
    for (;;) {
      signal.throwIfAborted();
      const state = await runtime.status();
      if (state === "running") return true;
      if (state === "stopped") return false;
      if (Date.now() - started >= 120_000) throw new Error(`${name}: runtime readiness timed out`);
      await new Promise((resolve) => setTimeout(resolve, 1_000));
    }
  }

  async function settle(
    open: () => Promise<BoxLiteManagedRuntime>,
    signal: AbortSignal,
  ): Promise<Acquired<BoxLiteManagedRuntime> | "gone"> {
    let runtime: BoxLiteManagedRuntime;
    try {
      runtime = await open();
    } catch {
      return "gone";
    }
    if (!await ready(runtime, signal)) return "gone";
    return { runtime, handle: handleOf(runtime) };
  }

  const lifecycle: SandboxLifecyclePort<BoxLiteManagedRuntime> = {
    handle: "changes",
    maxLifetimeMs: null,

    async acquire(input) {
      input.signal.throwIfAborted();
      const runtime = await provider.create(contextOf(input.scope, input.plan), envOf(input.scope));
      try {
        if (!await ready(runtime, input.signal)) throw new Error(`${name}: runtime stopped before it became ready`);
        return { runtime, handle: handleOf(runtime) };
      } catch (error) {
        await runtime.destroy().catch(() => undefined);
        throw error;
      }
    },

    async attach(input) {
      requireOwn(input.handle, "handle");
      return settle(
        () => provider.resume(
          { provider: name, runtimeId: input.handle.runtimeId },
          contextOf(input.scope, null),
          envOf(input.scope),
        ),
        input.signal,
      );
    },

    async keepAlive(input) {
      if (await input.runtime.status() === "stopped") return "gone";
      if (input.runtime.runtimeCapabilities().lease) {
        await input.runtime.renewLease();
      }
      return "alive";
    },

    async checkpoint(input) {
      input.signal.throwIfAborted();
      const kind = preferred(input.runtime.runtimeCapabilities().checkpoint);
      if (kind === undefined) return selfRef(input.handle);
      return checkpointRef(await input.runtime.checkpoint());
    },

    async pause(input) {
      input.signal.throwIfAborted();
      const kind = preferred(input.runtime.runtimeCapabilities().suspend);
      if (kind === undefined) return selfRef(input.handle);
      return checkpointRef(await input.runtime.suspend({ kind }));
    },

    async resume(input) {
      requireOwn(input.ref, "ref");
      const checkpoint = checkpointOf(input.ref);
      const context = contextOf(input.scope, input.plan);
      const env = envOf(input.scope);
      if (checkpoint === null) {
        return settle(() => provider.resume({ provider: name, runtimeId: input.ref.ref }, context, env), input.signal);
      }
      if (checkpoint.scope === "portable") {
        return settle(() => provider.restore(checkpoint, context, env), input.signal);
      }
      return settle(async () => {
        const runtime = await provider.resume({ provider: name, runtimeId: checkpoint.sourceRuntimeId }, context, env);
        if (await runtime.status() === "suspended") await runtime.resume(checkpoint);
        return runtime;
      }, input.signal);
    },

    async release(input) {
      requireOwn(input.handle, "handle");
      let runtime: BoxLiteManagedRuntime;
      try {
        runtime = await provider.resume(
          { provider: name, runtimeId: input.handle.runtimeId },
          contextOf(input.scope, null),
          envOf(input.scope),
        );
      } catch {
        return;
      }
      await runtime.destroy();
    },

    async discard(input) {
      if (!("kind" in input.ref) || input.ref.kind !== "snapshot") return;
      const checkpoint = checkpointOf(input.ref);
      if (checkpoint !== null) await provider.discard?.(checkpoint, envOf(input.scope));
    },

    // BoxLite exposes an inventory API, but its REST resource currently has no
    // workspace/session ownership labels. Keep v2 orphan reaping fail-closed
    // until the deployment supplies that binding instead of guessing labels.
    async list() {
      return [];
    },
  };

  const vendor: SandboxVendorPort<BoxLiteManagedRuntime> = {
    sandboxIdentity: (runtime) => `${name}:${runtime.runtimeHandle().runtimeId}`,
    async exec(runtime, cmd, opts) {
      let command = cmd;
      if (opts?.stdin !== undefined) {
        const stdinPath = `/tmp/.oma-stdin-${crypto.randomUUID()}`;
        await runtime.writeFile(stdinPath, opts.stdin);
        command = `(${cmd}) < ${stdinPath}; s=$?; rm -f ${stdinPath}; exit $s`;
      }
      return parseExecResult(await runtime.exec(command, opts?.timeoutMs));
    },
    async readFile(runtime, path) {
      const probe = parseExecResult(await runtime.exec(`test -e ${shellQuote(path)}`, 10_000));
      if (probe.exitCode !== 0) return null;
      return runtime.readFileBytes(path);
    },
    async writeFile(runtime, path, bytes) {
      await runtime.writeFileBytes(path, bytes);
    },
    async setEnv(runtime, env) {
      await runtime.setEnvVars(env);
    },
    asSandboxPort: (runtime) => runtime,
  };

  return { name, lifecycle, vendor, boxlite: provider };
}
