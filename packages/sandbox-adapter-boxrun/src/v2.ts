// Sandbox SDK v2 adapter for BoxRun (`boxlite serve`, `SandboxAdapterPort<BoxRunSandbox>`).
//
// lifecycle      handle "changes" (server-assigned box_id); no continuous-run cap (maxLifetimeMs null)
// acquire        POST /boxes from plan.from.image (environment snapshots → "gone"),
//                prepares /workspace, /mnt/session/outputs, /mnt/memory; deletes box on abort/failure.
// attach         GET /boxes/:id (404 → "gone"), POST /boxes/:id/start when stopped/exited
// keepAlive      GET /boxes/:id: running → "alive", else → "gone"
// checkpoint     explicit degradation: live non-stopping snapshots unavailable → kind "self"
// pause          POST /boxes/:id/stop (disk retained in place) → kind "self"
// resume         kind "self" → attach; kind "snapshot" → "gone"
// release        DELETE /boxes/:id (idempotent; 404 = done)
// discard        no-op (every ref is kind "self")
// snapshotEnvironment / deleteEnvironmentSnapshot  omitted
// list           empty (BoxRun boxes carry no arbitrary key-value labels)

import { createHash, randomBytes } from "node:crypto";
import {
  RetryableSandboxError,
  type Acquired,
  type ResumeRef,
  type SandboxHandle,
  type SandboxLifecyclePort,
} from "@open-managed-agents/sandbox";
import { compileFirewall } from "@open-managed-agents/sandbox-port-kit/firewall";
import type { SandboxAdapterPort, SandboxVendorPort } from "@open-managed-agents/sandbox-port-kit/ports";
import {
  BOXRUN_DEFAULT_IMAGE,
  BOXRUN_PROVIDER,
  BoxRunSandbox,
  type BoxRunSandboxOptions,
} from "./boxrun";

export { BOXRUN_DEFAULT_IMAGE };

export interface BoxRunV2AdapterOptions {
  connection: BoxRunSandboxOptions;
  /** Platform channels allowed under limited egress firewall compilation. */
  channels?: string[];
}

function boxName(workspaceId: string, sessionId: string): string {
  const digest = createHash("sha256")
    .update(JSON.stringify([workspaceId, sessionId]))
    .digest("hex")
    .slice(0, 16);
  return `oma-${digest}-${randomBytes(4).toString("hex")}`;
}

function isRetryableStatus(status: number): boolean {
  return status === 429 || status === 502 || status === 503 || status === 504;
}

export function createBoxRunV2Adapter(
  options: BoxRunV2AdapterOptions,
): SandboxAdapterPort<BoxRunSandbox> {
  const connection = options.connection;
  const baseUrl = connection.baseUrl.replace(/\/+$/u, "");
  const channels = options.channels ?? [];

  const apiFetch = (path: string, init: RequestInit = {}): Promise<Response> => {
    const headers = new Headers(init.headers);
    if (connection.bearerToken) headers.set("Authorization", `Bearer ${connection.bearerToken}`);
    return globalThis.fetch(`${baseUrl}${path}`, { ...init, headers });
  };

  const requireOwn = (value: { provider: string }) => {
    if (value.provider !== BOXRUN_PROVIDER) {
      throw new Error(`BoxRun adapter received a ${value.provider} reference`);
    }
  };

  const handleOf = (boxId: string, name?: string): SandboxHandle => ({
    provider: BOXRUN_PROVIDER,
    runtimeId: boxId,
    ...(name ? { metadata: { name } } : {}),
  });

  const sandboxOf = (boxId: string, name?: string) =>
    new BoxRunSandbox({
      ...connection,
      existingBoxId: boxId,
      ...(name ? { name } : {}),
    });

  async function attachHandle(
    handle: SandboxHandle,
    signal: AbortSignal,
  ): Promise<Acquired<BoxRunSandbox> | "gone"> {
    requireOwn(handle);
    signal.throwIfAborted();
    const res = await apiFetch(`/boxes/${encodeURIComponent(handle.runtimeId)}`, { signal });
    if (res.status === 404) return "gone";
    if (isRetryableStatus(res.status)) {
      throw new RetryableSandboxError(`boxrun attach busy (${res.status})`, 1_000);
    }
    if (!res.ok) throw new Error(`boxrun attach failed: ${res.status} ${await res.text()}`);
    const body = (await res.json()) as { box_id?: string; name?: string; status?: string };
    const state = (body.status ?? "").toLowerCase();
    if (state === "stopped" || state === "exited") {
      const started = await apiFetch(`/boxes/${encodeURIComponent(handle.runtimeId)}/start`, {
        method: "POST",
        signal,
      });
      if (started.status === 404) return "gone";
      if (!started.ok) throw new Error(`boxrun start failed: ${started.status} ${await started.text()}`);
    }
    const runtime = sandboxOf(handle.runtimeId, body.name);
    return { runtime, handle: handleOf(handle.runtimeId, body.name) };
  }

  const lifecycle: SandboxLifecyclePort<BoxRunSandbox> = {
    handle: "changes",
    maxLifetimeMs: null,

    async acquire(input) {
      input.signal.throwIfAborted();
      if (!("image" in input.plan.from)) return "gone";

      const name = boxName(input.plan.labels.workspaceId, input.plan.labels.sessionId);
      const body: Record<string, unknown> = {
        image: input.plan.from.image,
        name,
        ...(connection.cpus === undefined ? {} : { cpus: connection.cpus }),
        ...(connection.memoryMib === undefined ? {} : { memory_mib: connection.memoryMib }),
      };
      if (input.plan.egress !== null) {
        const rules = compileFirewall(input.plan.egress, { gateway: { hosts: [] }, channels });
        if (rules.mode === "allowlist") {
          body.network = { outbound: { mode: "enabled", allow_net: [...rules.allowHosts] } };
        }
      }
      const res = await apiFetch("/boxes", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
        signal: input.signal,
      });
      if (isRetryableStatus(res.status)) {
        throw new RetryableSandboxError(`boxrun create busy (${res.status})`, 1_000);
      }
      if (!res.ok) throw new Error(`boxrun create failed: ${res.status} ${await res.text()}`);
      const created = (await res.json()) as { box_id: string };
      const boxId = created.box_id;

      const abandon = async () => {
        await apiFetch(`/boxes/${encodeURIComponent(boxId)}`, { method: "DELETE" }).catch(() => undefined);
      };

      try {
        if (input.signal.aborted) {
          await abandon();
          input.signal.throwIfAborted();
        }
        const runtime = sandboxOf(boxId, name);
        const prep = await runtime.execRaw("mkdir -p /workspace /mnt/session/outputs /mnt/memory", { timeoutMs: 30_000 });
        if (prep.exitCode !== 0) {
          throw new Error(`BoxRun could not prepare directories (exit ${prep.exitCode}): ${prep.stderr}`);
        }
        if (input.signal.aborted) {
          await abandon();
          input.signal.throwIfAborted();
        }
        return { runtime, handle: handleOf(boxId, name) };
      } catch (error) {
        await abandon();
        throw error;
      }
    },

    attach: (input) => attachHandle(input.handle, input.signal),

    async keepAlive(input) {
      return (await input.runtime.status()) === "running" ? "alive" : "gone";
    },

    async checkpoint(input): Promise<ResumeRef> {
      input.signal.throwIfAborted();
      return { provider: BOXRUN_PROVIDER, ref: input.handle.runtimeId, kind: "self" };
    },

    async pause(input): Promise<ResumeRef> {
      input.signal.throwIfAborted();
      await input.runtime.suspend({ kind: "filesystem" });
      return { provider: BOXRUN_PROVIDER, ref: input.handle.runtimeId, kind: "self" };
    },

    async resume(input) {
      requireOwn(input.ref);
      if (input.ref.kind !== "self") return "gone";
      return attachHandle({ provider: BOXRUN_PROVIDER, runtimeId: input.ref.ref }, input.signal);
    },

    async release(input) {
      requireOwn(input.handle);
      const res = await apiFetch(`/boxes/${encodeURIComponent(input.handle.runtimeId)}`, { method: "DELETE" });
      if (res.status === 404) return;
      if (isRetryableStatus(res.status)) {
        throw new RetryableSandboxError(`boxrun release busy (${res.status})`, 1_000);
      }
      if (!res.ok) throw new Error(`boxrun release failed: ${res.status} ${await res.text()}`);
    },

    async discard(input) {
      requireOwn(input.ref);
    },

    async list() {
      return [];
    },
  };

  const vendor: SandboxVendorPort<BoxRunSandbox> = {
    sandboxIdentity: (runtime) => runtime.runtimeHandle().runtimeId,
    exec(runtime, cmd, opts) {
      return runtime.execRaw(cmd, opts);
    },
    async readFile(runtime, path) {
      try {
        return await runtime.readFileBytes(path);
      } catch (error) {
        if (error instanceof Error && /failed: 404\b/u.test(error.message)) return null;
        throw error;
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

  return { name: BOXRUN_PROVIDER, lifecycle, vendor };
}
