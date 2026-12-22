// OPENMA_TEST_SANDBOX_PROVIDER=local-subprocess: composes LocalSubprocessSandbox
// as a pure Sandbox SDK v2 adapter (`SandboxAdapterPort`) for Node control-plane
// tests. Keeps LocalSubprocessSandbox itself provider-neutral in packages/sandbox
// while eliminating legacy v1 factory/provider bridges from apps/main-node.
import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { promises as fs } from "node:fs";
import { join, resolve } from "node:path";
import type {
  NodeConfig,
  NodeSessionSandboxAdapter,
  SandboxAdapterPort,
  SandboxVendorPort,
} from "@open-managed-agents/control-plane-node";
import {
  parseExecResult,
  rejectSandboxImageSelection,
  type SandboxLifecyclePort,
} from "@open-managed-agents/sandbox";
import {
  LOCAL_SUBPROCESS_PROVIDER,
  LocalSubprocessSandbox,
  resolveLocalSnapshotPath,
} from "@open-managed-agents/sandbox/adapters/local-subprocess";

export type LocalSubprocessScope = Parameters<
  NodeSessionSandboxAdapter["adapter"]["lifecycle"]["acquire"]
>[0]["scope"];

export interface LocalSubprocessV2AdapterOptions {
  /** Base directory for per-session workdirs. */
  sandboxWorkdir: string;
  /** Optional custom workdir resolver (used by tests pinning a fixed workspace dir). */
  workdir?: (scope: LocalSubprocessScope) => string;
  /** Logical workspace root exposed by the sandbox (defaults to `/workspace`). */
  workspaceRoot?: string;
  memoryRoot?: string;
  outputsRoot?: string;
  defaultTimeoutMs?: number;
}

/** keepAlive cadence at exec boundaries; local-subprocess has no provider lease. */
export const LOCAL_SUBPROCESS_KEEP_ALIVE_MS = 5 * 60_000;

export function createLocalSubprocessV2Adapter(
  options: LocalSubprocessV2AdapterOptions,
): SandboxAdapterPort<LocalSubprocessSandbox> {
  const live = new Map<string, LocalSubprocessSandbox>();

  const workdirOf = (scope: LocalSubprocessScope): string => {
    if (options.workdir !== undefined) return resolve(options.workdir(scope));
    if (scope.workId.startsWith("allocation:")) {
      const allocationId = scope.workId.slice("allocation:".length);
      const token = createHash("sha256")
        .update(JSON.stringify([scope.workspaceId, scope.environmentId, scope.sessionId, allocationId]))
        .digest("hex")
        .slice(0, 24);
      return resolve(join(options.sandboxWorkdir, scope.sessionId, "allocations", token));
    }
    return resolve(join(options.sandboxWorkdir, scope.sessionId));
  };

  const openRuntime = (workdir: string): LocalSubprocessSandbox => {
    const resolved = resolve(workdir);
    const runtime = new LocalSubprocessSandbox({
      workdir: resolved,
      ...(options.workspaceRoot === undefined ? {} : { workspaceRoot: options.workspaceRoot }),
      ...(options.memoryRoot === undefined ? {} : { memoryRoot: options.memoryRoot }),
      ...(options.outputsRoot === undefined ? {} : { outputsRoot: options.outputsRoot }),
      ...(options.defaultTimeoutMs === undefined ? {} : { defaultTimeoutMs: options.defaultTimeoutMs }),
    });
    live.set(resolved, runtime);
    return runtime;
  };

  const requireOwn = (value: { provider: string }, what: string) => {
    if (value.provider !== LOCAL_SUBPROCESS_PROVIDER) {
      throw new Error(`${LOCAL_SUBPROCESS_PROVIDER}: ${what} belongs to provider ${value.provider}`);
    }
  };

  const lifecycle: SandboxLifecyclePort<LocalSubprocessSandbox> = {
    handle: "changes",
    maxLifetimeMs: null,

    async acquire(input) {
      input.signal.throwIfAborted();
      const workdir = workdirOf(input.scope);
      const runtime = openRuntime(workdir);
      return { runtime, handle: runtime.runtimeHandle() };
    },

    async attach(input) {
      input.signal.throwIfAborted();
      requireOwn(input.handle, "handle");
      const expected = workdirOf(input.scope);
      const resolvedId = resolve(input.handle.runtimeId);
      if (resolvedId !== expected || !existsSync(resolvedId)) return "gone";
      const runtime = live.get(resolvedId) ?? openRuntime(resolvedId);
      return { runtime, handle: runtime.runtimeHandle() };
    },

    async keepAlive(input) {
      requireOwn(input.handle, "handle");
      if (!existsSync(input.handle.runtimeId) || await input.runtime.status() === "stopped") {
        return "gone";
      }
      return "alive";
    },

    async checkpoint(input) {
      input.signal.throwIfAborted();
      const cp = await input.runtime.checkpoint();
      return {
        provider: LOCAL_SUBPROCESS_PROVIDER,
        ref: cp.checkpointId,
        kind: "snapshot",
        metadata: {
          path: String(cp.metadata?.path ?? ""),
          sourceRuntimeId: cp.sourceRuntimeId,
        },
      };
    },

    async pause(input) {
      input.signal.throwIfAborted();
      requireOwn(input.handle, "handle");
      return {
        provider: LOCAL_SUBPROCESS_PROVIDER,
        ref: input.handle.runtimeId,
        kind: "self",
      };
    },

    async resume(input) {
      input.signal.throwIfAborted();
      requireOwn(input.ref, "ref");
      if (input.ref.kind === "self") {
        const expected = workdirOf(input.scope);
        const resolvedId = resolve(input.ref.ref);
        if (resolvedId !== expected || !existsSync(resolvedId)) return "gone";
        const runtime = live.get(resolvedId) ?? openRuntime(resolvedId);
        return { runtime, handle: runtime.runtimeHandle() };
      }
      const sourceRuntimeId = typeof input.ref.metadata?.sourceRuntimeId === "string"
        ? input.ref.metadata.sourceRuntimeId
        : "";
      const snapshotPath = resolveLocalSnapshotPath(
        sourceRuntimeId,
        input.ref.ref,
        input.ref.metadata?.path,
      );
      if (!existsSync(snapshotPath)) return "gone";
      const targetWorkdir = workdirOf(input.scope);
      const existing = live.get(targetWorkdir);
      if (existing !== undefined) {
        await existing.destroy();
        live.delete(targetWorkdir);
      }
      await fs.rm(targetWorkdir, { recursive: true, force: true });
      await fs.cp(snapshotPath, targetWorkdir, { recursive: true, verbatimSymlinks: true });
      const runtime = openRuntime(targetWorkdir);
      return { runtime, handle: runtime.runtimeHandle() };
    },

    async release(input) {
      requireOwn(input.handle, "handle");
      const key = resolve(input.handle.runtimeId);
      const existing = live.get(key);
      if (existing !== undefined) {
        await existing.destroy();
        live.delete(key);
        return;
      }
      if (existsSync(key)) {
        await fs.rm(key, { recursive: true, force: true });
      }
    },

    async discard(input) {
      if (!("kind" in input.ref) || input.ref.kind !== "snapshot") return;
      requireOwn(input.ref, "ref");
      const sourceRuntimeId = typeof input.ref.metadata?.sourceRuntimeId === "string"
        ? input.ref.metadata.sourceRuntimeId
        : "";
      const path = resolveLocalSnapshotPath(
        sourceRuntimeId,
        input.ref.ref,
        input.ref.metadata?.path,
      );
      await fs.rm(path, { recursive: true, force: true });
    },

    async list() {
      return [];
    },
  };

  const vendor: SandboxVendorPort<LocalSubprocessSandbox> = {
    sandboxIdentity: (runtime) => `${LOCAL_SUBPROCESS_PROVIDER}:${runtime.runtimeHandle().runtimeId}`,
    async exec(runtime, cmd, opts) {
      let command = cmd;
      if (opts?.stdin !== undefined) {
        const stdinPath = `${await runtime.resolveWorkspaceRoot()}/.oma-stdin-${randomUUID()}`;
        await runtime.writeFile(stdinPath, opts.stdin);
        command = `(${cmd}) < ${stdinPath}; s=$?; rm -f ${stdinPath}; exit $s`;
      }
      return parseExecResult(await runtime.exec(command, opts?.timeoutMs));
    },
    async readFile(runtime, path) {
      try {
        return await runtime.readFileBytes(path);
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return null;
        throw error;
      }
    },
    async writeFile(runtime, path, bytes) {
      await runtime.writeFileBytes(path, bytes);
    },
    async setEnv(runtime, env) {
      await runtime.setEnvVars(env);
    },
    asSandboxPort: (runtime) => runtime,
  };

  return { name: LOCAL_SUBPROCESS_PROVIDER, lifecycle, vendor };
}

export function createNodeLocalSubprocessSessionAdapter(
  config: NodeConfig,
): NodeSessionSandboxAdapter {
  const memoryRoot = config.blobs.memory.kind === "localfs" ? config.blobs.memory.dir : undefined;
  const adapter = createLocalSubprocessV2Adapter({
    sandboxWorkdir: config.paths.sandboxWorkdir,
    ...(memoryRoot === undefined ? {} : { memoryRoot }),
    outputsRoot: config.paths.sessionOutputs,
  });
  return {
    adapter,
    image: (catalogImage) => {
      rejectSandboxImageSelection(LOCAL_SUBPROCESS_PROVIDER, catalogImage);
      return LOCAL_SUBPROCESS_PROVIDER;
    },
    keepAliveMs: LOCAL_SUBPROCESS_KEEP_ALIVE_MS,
  };
}
