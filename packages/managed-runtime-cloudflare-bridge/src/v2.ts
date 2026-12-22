// Sandbox SDK v2 adapter for Cloudflare Sandbox Bridge (`SandboxAdapterPort<CloudflareBridgeRuntime>`).
//
// lifecycle      handle "changes" (Bridge-assigned runtime id); no
//                continuous-run cap (maxLifetimeMs null)
// acquire        POST /v1/sandbox + persist allocation handle + optional /claim;
//                rejects environment snapshots ("gone") and rejects any image
//                different from the operator's fixedImage when configured.
// attach         reopen handle + GET /running; stopped or 404 → "gone"
// keepAlive      GET /running; running → "alive", stopped or 404 → "gone"
// checkpoint     POST /persist → tar stored in checkpointStore (kind "snapshot")
// pause          no native suspend: checkpoint (kind "snapshot") then destroy
// resume         kind "self" → attach; kind "snapshot" → restore tar into fresh
//                sandbox (missing archive → "gone")
// release        tombstone + DELETE /v1/sandbox/:id (idempotent)
// discard        delete checkpoint blob from checkpointStore (no-op for "self")
// snapshotEnvironment / deleteEnvironmentSnapshot  omitted (fixed bridge image)
// list           empty (Cloudflare Bridge exposes no label listing API)

import {
  RetryableSandboxError,
  type Acquired,
  type ResumeRef,
  type SandboxCheckpointHandle,
  type SandboxHandle,
  type SandboxLifecyclePort,
} from "@open-managed-agents/sandbox";
import type { SandboxAdapterPort, SandboxVendorPort } from "@open-managed-agents/sandbox-port-kit/ports";
import {
  CLOUDFLARE_BRIDGE_PROVIDER,
  CloudflareBridgeRuntime,
  createCloudflareBridgeProvider,
  type CloudflareBridgeProviderOptions,
} from "./cloudflare-bridge";

export interface CloudflareBridgeV2AdapterOptions extends CloudflareBridgeProviderOptions {
  /** Operator-configured fixed deployment image. When set, acquire rejects any other image. */
  fixedImage?: string;
}

function bridgeHttpStatus(error: unknown): number | undefined {
  if (!(error instanceof Error)) return undefined;
  const match = /Cloudflare Sandbox Bridge (\d{3})\b/u.exec(error.message);
  return match ? Number(match[1]) : undefined;
}

function mapError(error: unknown): Error {
  if (error instanceof RetryableSandboxError) return error;
  const status = bridgeHttpStatus(error);
  if (status === 429 || status === 502 || status === 503 || status === 504) {
    return new RetryableSandboxError((error as Error).message, 1_000, { cause: error });
  }
  return error instanceof Error ? error : new Error(String(error));
}

function checkpointRef(checkpoint: SandboxCheckpointHandle): ResumeRef {
  return {
    provider: CLOUDFLARE_BRIDGE_PROVIDER,
    ref: checkpoint.checkpointId,
    kind: "snapshot",
    metadata: {
      ...checkpoint.metadata,
      sourceRuntimeId: checkpoint.sourceRuntimeId,
    },
  };
}

export function createCloudflareBridgeV2Adapter(
  options: CloudflareBridgeV2AdapterOptions,
): SandboxAdapterPort<CloudflareBridgeRuntime> {
  const provider = createCloudflareBridgeProvider(options);

  const requireOwn = (value: { provider: string }) => {
    if (value.provider !== CLOUDFLARE_BRIDGE_PROVIDER) {
      throw new Error(`Cloudflare Bridge adapter received a ${value.provider} reference`);
    }
  };

  const handleOf = (runtime: CloudflareBridgeRuntime): SandboxHandle => ({
    provider: CLOUDFLARE_BRIDGE_PROVIDER,
    runtimeId: runtime.runtimeHandle().runtimeId,
  });

  async function attachHandle(
    scope: { sessionId: string },
    handle: SandboxHandle,
    signal: AbortSignal,
  ): Promise<Acquired<CloudflareBridgeRuntime> | "gone"> {
    requireOwn(handle);
    signal.throwIfAborted();
    const runtime = await provider.resume(
      { provider: CLOUDFLARE_BRIDGE_PROVIDER, runtimeId: handle.runtimeId },
      { sessionId: scope.sessionId, workdir: "/workspace" },
      {},
    );
    try {
      if (await runtime.status() === "stopped") return "gone";
      await runtime.probeWorkspaceRoot();
    } catch (error) {
      if (bridgeHttpStatus(error) === 404) return "gone";
      throw mapError(error);
    }
    return { runtime, handle: handleOf(runtime) };
  }

  const lifecycle: SandboxLifecyclePort<CloudflareBridgeRuntime> = {
    handle: "changes",
    maxLifetimeMs: null,

    async acquire(input) {
      input.signal.throwIfAborted();
      if (!("image" in input.plan.from)) return "gone";
      if (options.fixedImage !== undefined && input.plan.from.image !== options.fixedImage) {
        throw new TypeError("Cloudflare Bridge cannot override its fixed deployment image");
      }
      let runtime: CloudflareBridgeRuntime;
      try {
        runtime = await (provider.create as (
          ctx: { sessionId: string; workdir: string },
          env: Record<string, string>,
          acquisition?: { signal?: AbortSignal },
        ) => Promise<CloudflareBridgeRuntime>)(
          { sessionId: input.scope.sessionId, workdir: "/workspace" },
          {},
          { signal: input.signal },
        );
      } catch (error) {
        if (input.signal.aborted) input.signal.throwIfAborted();
        throw mapError(error);
      }
      if (input.signal.aborted) {
        await runtime.destroy().catch(() => undefined);
        input.signal.throwIfAborted();
      }
      return { runtime, handle: handleOf(runtime) };
    },

    attach: (input) => attachHandle(input.scope, input.handle, input.signal),

    async keepAlive(input) {
      try {
        return (await input.runtime.status()) === "running" ? "alive" : "gone";
      } catch (error) {
        if (bridgeHttpStatus(error) === 404) return "gone";
        throw mapError(error);
      }
    },

    async checkpoint(input): Promise<ResumeRef> {
      input.signal.throwIfAborted();
      try {
        return checkpointRef(await input.runtime.checkpoint({ kind: "filesystem" }));
      } catch (error) {
        throw mapError(error);
      }
    },

    async pause(input): Promise<ResumeRef> {
      input.signal.throwIfAborted();
      let ref: ResumeRef;
      try {
        ref = checkpointRef(await input.runtime.checkpoint({ kind: "filesystem" }));
      } catch (error) {
        throw mapError(error);
      }
      try {
        await input.runtime.destroy();
      } catch (error) {
        throw mapError(error);
      }
      return ref;
    },

    async resume(input) {
      requireOwn(input.ref);
      input.signal.throwIfAborted();
      if (input.ref.kind === "self") {
        return attachHandle(
          input.scope,
          { provider: CLOUDFLARE_BRIDGE_PROVIDER, runtimeId: input.ref.ref },
          input.signal,
        );
      }
      const metadata = input.ref.metadata;
      const blobKey = metadata?.blobKey;
      const contentHash = metadata?.contentHash;
      const size = metadata?.size;
      const sourceRuntimeId = typeof metadata?.sourceRuntimeId === "string" ? metadata.sourceRuntimeId : input.ref.ref;
      if (
        typeof blobKey !== "string"
        || typeof contentHash !== "string"
        || typeof size !== "number"
      ) {
        return "gone";
      }
      if (await options.checkpointStore.head(blobKey) === null) return "gone";
      const checkpoint: SandboxCheckpointHandle = {
        provider: CLOUDFLARE_BRIDGE_PROVIDER,
        checkpointId: input.ref.ref,
        sourceRuntimeId,
        kind: "filesystem",
        scope: "portable",
        metadata: { blobKey, contentHash, size },
      };
      try {
        const runtime = await provider.restore(
          checkpoint,
          { sessionId: input.scope.sessionId, workdir: "/workspace" },
          {},
        );
        return { runtime, handle: handleOf(runtime) };
      } catch (error) {
        throw mapError(error);
      }
    },

    async release(input) {
      requireOwn(input.handle);
      const runtime = await provider.resume(
        { provider: CLOUDFLARE_BRIDGE_PROVIDER, runtimeId: input.handle.runtimeId },
        { sessionId: input.scope.sessionId, workdir: "/workspace" },
        {},
      );
      try {
        await runtime.destroy();
      } catch (error) {
        throw mapError(error);
      }
    },

    async discard(input) {
      requireOwn(input.ref);
      if (input.ref.kind !== "snapshot") return;
      const blobKey = input.ref.metadata?.blobKey;
      if (typeof blobKey === "string" && blobKey.length > 0) {
        await options.checkpointStore.delete(blobKey);
      }
    },

    async list() {
      return [];
    },
  };

  const vendor: SandboxVendorPort<CloudflareBridgeRuntime> = {
    sandboxIdentity: (runtime) => runtime.runtimeHandle().runtimeId,
    exec(runtime, cmd, opts) {
      return runtime.execRaw(cmd, opts);
    },
    async readFile(runtime, path) {
      try {
        return await runtime.readFileBytes(path);
      } catch (error) {
        if (bridgeHttpStatus(error) === 404) return null;
        throw mapError(error);
      }
    },
    async writeFile(runtime, path, bytes) {
      await runtime.writeFileBytes(path, bytes);
    },
    setEnv(runtime, env) {
      return runtime.setEnvVars(env);
    },
    asSandboxPort: (runtime) => runtime,
  };

  return { name: CLOUDFLARE_BRIDGE_PROVIDER, lifecycle, vendor };
}
