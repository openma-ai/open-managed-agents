// Native Sandbox SDK v2 adapter for Floo (`SandboxAdapterPort<FlooSandbox>`).
//
// lifecycle      handle "changes" (provider-assigned sandbox id)
// acquire        `create` from an image (registry ref, Dockerfile or snapshot
//                id) or an environment snapshot image; tags carry the plan
//                labels so orphans can be found again
// attach         `wait` liveness + `resume` (a paused sandbox wakes; a hybrid
//                sandbox whose machine detached needs no wake)
// keepAlive      liveness only: Floo has no idle reclaim to renew, files
//                persist while the machine is detached
// pause/resume   `pause` (kind "self") / `resume` + attach
// checkpoint     `snapshot_memory` (kind "snapshot"), restored by `restore`
// snapshotEnvironment  `snapshot` filesystem image, acquired via `image_id`
// deleteEnvironmentSnapshot / discard  no delete call on the wire: no-op,
//                snapshots wait for Floo's own expiry
// release        idempotent `terminate` by serialized handle
// list           `list` by label tags, labels read back with `get_tags`
import { Buffer } from "node:buffer";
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
import type {
  SandboxAdapterPort,
  SandboxVendorPort,
} from "@open-managed-agents/sandbox-port-kit/ports";
import { FlooApiError, FlooClient, FlooSandbox, imageFields, type FlooOptions } from "./floo";

export interface FlooV2AdapterOptions {
  connection: FlooOptions;
}

export const FLOO_SANDBOX_DIRECTORIES = "mkdir -p /workspace /mnt/session/outputs /mnt/memory";

const textDecoder = new TextDecoder();

function isGone(error: unknown): boolean {
  return error instanceof FlooApiError && error.notFound;
}

function mapError(error: unknown): Error {
  if (error instanceof RetryableSandboxError || error instanceof SandboxGoneError) return error;
  if (error instanceof FlooApiError) {
    if (error.status === 429 || error.status >= 502) {
      return new RetryableSandboxError(error.message, 1_000, { cause: error });
    }
    if (error.notFound) return new SandboxGoneError(error.message, { cause: error });
  }
  return error instanceof Error ? error : new Error(String(error));
}

export function createFlooV2Adapter(options: FlooV2AdapterOptions): SandboxAdapterPort<FlooSandbox> {
  const client = new FlooClient(options.connection);

  const handleOf = (runtime: FlooSandbox): SandboxHandle => ({
    provider: "floo",
    runtimeId: runtime.id,
  });
  const requireOwn = (value: { provider: string }) => {
    if (value.provider !== "floo") {
      throw new Error(`Floo adapter received a ${value.provider} reference`);
    }
  };

  async function finalize(runtime: FlooSandbox): Promise<Acquired<FlooSandbox>> {
    try {
      const res = await runtime.execRaw("/bin/sh", ["-c", `set -eu\n${FLOO_SANDBOX_DIRECTORIES}`], { cwd: null });
      if (res.exitCode !== 0) {
        throw new Error(
          `Floo sandbox setup failed (exit ${res.exitCode}): ${textDecoder.decode(res.stderr || res.stdout).slice(0, 300)}`,
        );
      }
      return { runtime, handle: handleOf(runtime) };
    } catch (error) {
      await runtime.destroy().catch(() => undefined);
      throw mapError(error);
    }
  }

  async function acquireFromImage(
    imageRef: string,
    plan: SandboxPlan,
    signal: AbortSignal,
  ): Promise<Acquired<FlooSandbox> | "gone"> {
    signal.throwIfAborted();
    try {
      const appId = await client.app();
      // A Dockerfile image is built on first use; ask until it is built so
      // `create` does not wait on the build.
      const fields = imageFields(imageRef);
      if (fields.dockerfile) {
        while (true) {
          signal.throwIfAborted();
          const { fields: built } = await client.call(
            "image",
            { dockerfile: fields.dockerfile, seconds: 20 },
            undefined,
            signal,
          );
          if (built.built === true) break;
        }
      }
      const { fields: created } = await client.call("create", {
        app_id: appId,
        timeout: null,
        persistent: true,
        enable_snapshot: true,
        ...fields,
      }, undefined, signal);
      const runtime = new FlooSandbox(client, String(created.sandbox_id));
      await client.call("set_tags", {
        sandbox_id: runtime.id,
        tags: { workspaceId: plan.labels.workspaceId, sessionId: plan.labels.sessionId },
      });
      return finalize(runtime);
    } catch (error) {
      if (isGone(error)) return "gone";
      throw mapError(error);
    }
  }

  async function attachHandle(
    handle: SandboxHandle,
    signal: AbortSignal,
  ): Promise<Acquired<FlooSandbox> | "gone"> {
    requireOwn(handle);
    signal.throwIfAborted();
    const runtime = new FlooSandbox(client, handle.runtimeId);
    try {
      const { fields } = await client.call(
        "wait",
        { sandbox_id: handle.runtimeId, seconds: 0 },
        undefined,
        signal,
      );
      if (fields.exit_code !== null && fields.exit_code !== undefined) return "gone";
      // Wake a paused sandbox; a running or detached one resumes as a no-op
      // only if Floo accepts it, so a refusal here is not fatal: the setup
      // exec below is the real liveness proof.
      await client.call("resume", { sandbox_id: handle.runtimeId }).catch(() => undefined);
    } catch (error) {
      if (isGone(error)) return "gone";
      throw mapError(error);
    }
    try {
      return await finalize(runtime);
    } catch (error) {
      if (error instanceof SandboxGoneError) return "gone";
      throw error;
    }
  }

  const lifecycle: SandboxLifecyclePort<FlooSandbox> = {
    handle: "changes",
    maxLifetimeMs: null,

    async acquire(input) {
      if ("environmentSnapshot" in input.plan.from) {
        const ref = input.plan.from.environmentSnapshot;
        if (ref.adapter !== "floo") {
          throw new Error(`Floo adapter received an environment snapshot of adapter ${ref.adapter}`);
        }
        return acquireFromImage(ref.ref, input.plan, input.signal);
      }
      return acquireFromImage(input.plan.from.image, input.plan, input.signal);
    },

    attach(input) {
      return attachHandle(input.handle, input.signal);
    },

    async keepAlive(input) {
      try {
        await input.runtime.renewLease({ ttlMs: input.ttlMs ?? 0 });
        return "alive";
      } catch (error) {
        if (isGone(error) || /is gone/u.test(error instanceof Error ? error.message : "")) return "gone";
        throw mapError(error);
      }
    },

    async checkpoint(input): Promise<ResumeRef> {
      input.signal.throwIfAborted();
      try {
        const cp = await input.runtime.checkpoint({ kind: "memory" });
        return {
          provider: "floo",
          ref: cp.checkpointId,
          kind: "snapshot",
          metadata: { source: input.handle.runtimeId },
        };
      } catch (error) {
        throw mapError(error);
      }
    },

    async pause(input): Promise<ResumeRef> {
      input.signal.throwIfAborted();
      try {
        await input.runtime.suspend({ kind: "memory" });
        return { provider: "floo", ref: input.handle.runtimeId, kind: "self" };
      } catch (error) {
        throw mapError(error);
      }
    },

    async resume(input) {
      requireOwn(input.ref);
      if (input.ref.kind === "self") {
        return attachHandle({ provider: "floo", runtimeId: input.ref.ref }, input.signal);
      }
      input.signal.throwIfAborted();
      try {
        const { fields } = await client.call(
          "restore",
          { snapshot_id: input.ref.ref },
          undefined,
          input.signal,
        );
        const runtime = new FlooSandbox(client, String(fields.sandbox_id));
        await client.call("set_tags", {
          sandbox_id: runtime.id,
          tags: { workspaceId: input.plan.labels.workspaceId, sessionId: input.plan.labels.sessionId },
        });
        return finalize(runtime);
      } catch (error) {
        if (isGone(error)) return "gone";
        throw mapError(error);
      }
    },

    async release(input) {
      requireOwn(input.handle);
      await new FlooSandbox(client, input.handle.runtimeId).destroy().catch((error: unknown) => {
        if (!isGone(error)) throw mapError(error);
      });
    },

    async discard(input) {
      requireOwn(input.ref);
      // The wire has no snapshot delete; refs wait for Floo's own expiry.
    },

    async snapshotEnvironment(input): Promise<EnvironmentSnapshotRef> {
      input.signal.throwIfAborted();
      try {
        const cp = await input.runtime.checkpoint({ kind: "filesystem" });
        return { adapter: "floo", ref: cp.checkpointId };
      } catch (error) {
        throw mapError(error);
      }
    },

    async deleteEnvironmentSnapshot(input) {
      if (input.ref.adapter !== "floo") {
        throw new Error(`Floo adapter received an environment snapshot of adapter ${input.ref.adapter}`);
      }
      // No delete call on the wire; the image waits for Floo's own expiry.
    },

    async list(input) {
      const tags = Object.fromEntries(
        Object.entries(input.labels).filter((entry): entry is [string, string] => typeof entry[1] === "string"),
      );
      let ids: string[];
      try {
        const appId = await client.app();
        const { fields } = await client.call("list", { tags, app_id: appId }, undefined, input.signal);
        ids = Array.isArray(fields.sandboxes) ? fields.sandboxes.map(String) : [];
      } catch (error) {
        throw mapError(error);
      }
      const found: Awaited<ReturnType<SandboxLifecyclePort<FlooSandbox>["list"]>> = [];
      for (const id of ids) {
        input.signal.throwIfAborted();
        const { fields } = await client.call("get_tags", { sandbox_id: id }).catch(() => ({ fields: {} }));
        const labels = (fields.tags ?? {}) as Record<string, string>;
        if (!labels.workspaceId || !labels.sessionId) continue;
        if (tags.workspaceId && labels.workspaceId !== tags.workspaceId) continue;
        if (tags.sessionId && labels.sessionId !== tags.sessionId) continue;
        found.push({
          handle: { provider: "floo", runtimeId: id },
          labels: { workspaceId: labels.workspaceId, sessionId: labels.sessionId },
          // The wire reports no creation time; reaping treats these as old.
          createdAt: new Date(0).toISOString(),
        });
      }
      return found;
    },
  };

  const vendor: SandboxVendorPort<FlooSandbox> = {
    sandboxIdentity: (runtime) => runtime.id,
    async exec(runtime, cmd, opts) {
      const stdin = opts?.stdin;
      const res = stdin === undefined
        ? await runtime.execRaw("/bin/sh", ["-c", cmd], {
            env: runtime.commandEnv(cmd),
            timeoutMs: opts?.timeoutMs,
          })
        : await (async () => {
            const proc = await runtime.runProcess(["/bin/sh", "-c", cmd], {
              env: runtime.commandEnv(cmd),
              timeoutMs: opts?.timeoutMs,
            });
            await proc.writeStdin(Buffer.from(stdin, "utf8"), true);
            return proc.collect();
          })();
      return {
        exitCode: res.exitCode,
        stdout: textDecoder.decode(res.stdout),
        stderr: textDecoder.decode(res.stderr),
      };
    },
    async readFile(runtime, path) {
      try {
        return await runtime.readFileBytes(path);
      } catch (error) {
        if (error instanceof FlooApiError && error.notFound) return null;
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

  return { name: "floo", lifecycle, vendor };
}
