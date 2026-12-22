import { randomUUID } from "node:crypto";
import type {
  NodeSessionSandboxAdapter,
  SandboxAdapterPort,
  SandboxVendorPort,
} from "@open-managed-agents/control-plane-node";
import {
  parseExecResult,
  type Acquired,
  type ResumeRef,
  type SandboxHandle,
  type SandboxLifecyclePort,
  type SandboxPort,
} from "@open-managed-agents/sandbox";

export interface FakeV2AdapterOptions<R extends SandboxPort = SandboxPort> {
  name?: string;
  create: (input: Parameters<SandboxLifecyclePort<R>["acquire"]>[0]) => Promise<R>;
  /** Override handle stability mode (default: "changes", or "fixed" when fixedHandle is set). */
  handle?: SandboxLifecyclePort<R>["handle"];
  /** Pin a fixed handle for every acquire/attach (used by fixed-handle tests). */
  fixedHandle?: SandboxHandle;
  keepAlive?: SandboxLifecyclePort<R>["keepAlive"];
  checkpoint?: SandboxLifecyclePort<R>["checkpoint"];
  pause?: SandboxLifecyclePort<R>["pause"];
  release?: SandboxLifecyclePort<R>["release"];
}

export function createFakeV2Adapter<R extends SandboxPort = SandboxPort>(
  options: FakeV2AdapterOptions<R>,
): SandboxAdapterPort<R> {
  const name = options.name ?? "test";
  const held = new Map<string, R>();

  const requireOwn = (value: { provider: string }, what: string) => {
    if (value.provider !== name) {
      throw new Error(`${name}: ${what} belongs to provider ${value.provider}`);
    }
  };
  const selfRef = (handle: SandboxHandle): ResumeRef => ({
    provider: name,
    ref: handle.runtimeId,
    kind: "self",
  });

  const lifecycle: SandboxLifecyclePort<R> = {
    handle: options.handle ?? (options.fixedHandle ? "fixed" : "changes"),
    maxLifetimeMs: null,

    async acquire(input) {
      input.signal.throwIfAborted();
      const runtime = await options.create(input);
      const handle: SandboxHandle = options.fixedHandle ?? {
        provider: name,
        runtimeId: randomUUID(),
      };
      held.set(handle.runtimeId, runtime);
      return { runtime, handle };
    },

    async attach(input) {
      input.signal.throwIfAborted();
      requireOwn(input.handle, "handle");
      if (options.fixedHandle) {
        const runtime = await options.create({
          scope: input.scope,
          plan: {
            from: { image: name },
            egress: null,
            stores: [],
            outputs: { bindingId: "", mountPath: "" },
            idleMs: 60_000,
            labels: {},
          },
          signal: input.signal,
        });
        return { runtime, handle: options.fixedHandle };
      }
      const runtime = held.get(input.handle.runtimeId);
      return runtime === undefined ? "gone" : { runtime, handle: input.handle };
    },

    async keepAlive(input) {
      if (options.keepAlive) return options.keepAlive(input);
      requireOwn(input.handle, "handle");
      return held.has(input.handle.runtimeId) ? "alive" : "gone";
    },

    async checkpoint(input) {
      if (options.checkpoint) return options.checkpoint(input);
      input.signal.throwIfAborted();
      return selfRef(input.handle);
    },

    async pause(input) {
      if (options.pause) return options.pause(input);
      input.signal.throwIfAborted();
      return selfRef(input.handle);
    },

    async resume(input) {
      input.signal.throwIfAborted();
      requireOwn(input.ref, "ref");
      if (input.ref.kind !== "self") return "gone";
      const runtime = held.get(input.ref.ref);
      return runtime === undefined
        ? "gone"
        : { runtime, handle: { provider: name, runtimeId: input.ref.ref } };
    },

    async release(input) {
      if (options.release) return options.release(input);
      requireOwn(input.handle, "handle");
      const runtime = held.get(input.handle.runtimeId);
      if (runtime === undefined) return;
      // Preserve retry semantics: evict only after destroy() succeeds.
      await runtime.destroy?.();
      held.delete(input.handle.runtimeId);
    },

    async discard() {},
    async list() { return []; },
  };

  const vendor: SandboxVendorPort<R> = {
    sandboxIdentity: (runtime) => {
      for (const [id, r] of held) {
        if (r === runtime) return `${name}:${id}`;
      }
      return `${name}:runtime`;
    },
    async exec(runtime, cmd, opts) {
      return parseExecResult(await runtime.exec(cmd, opts?.timeoutMs));
    },
    async readFile(runtime, path) {
      if (runtime.readFileBytes) {
        try { return await runtime.readFileBytes(path); } catch { return null; }
      }
      const text = await runtime.readFile(path);
      return text === "" ? null : new TextEncoder().encode(text);
    },
    async writeFile(runtime, path, bytes) {
      if (runtime.writeFileBytes) await runtime.writeFileBytes(path, bytes);
      else await runtime.writeFile(path, new TextDecoder().decode(bytes));
    },
    async setEnv(runtime, env) {
      await runtime.setEnvVars?.(env);
    },
    asSandboxPort: (runtime) => runtime,
  };

  return { name, lifecycle, vendor };
}

export function createFakeNodeSessionSandboxAdapter<R extends SandboxPort = SandboxPort>(
  options: FakeV2AdapterOptions<R> & { image?: NodeSessionSandboxAdapter["image"]; keepAliveMs?: number },
): NodeSessionSandboxAdapter {
  const name = options.name ?? "test";
  return {
    adapter: createFakeV2Adapter(options),
    image: options.image ?? ((catalog) => catalog?.reference ?? name),
    keepAliveMs: options.keepAliveMs ?? 60_000,
  };
}

export function wrapSessionSandboxAdapter(
  sessionAdapter: NodeSessionSandboxAdapter,
  wrap: (runtime: SandboxPort) => SandboxPort,
): NodeSessionSandboxAdapter {
  const lifecycle = sessionAdapter.adapter.lifecycle;
  const wrapAcquired = <T extends SandboxPort>(
    result: Acquired<T> | "gone",
  ): Acquired<T> | "gone" => (result === "gone" ? "gone" : { ...result, runtime: wrap(result.runtime) as T });

  return {
    ...sessionAdapter,
    adapter: {
      ...sessionAdapter.adapter,
      lifecycle: {
        ...lifecycle,
        acquire: async (input) => wrapAcquired(await lifecycle.acquire(input)),
        attach: async (input) => wrapAcquired(await lifecycle.attach(input)),
        resume: async (input) => wrapAcquired(await lifecycle.resume(input)),
      },
    },
  };
}
