// Sandbox SDK v2 adapter for embedded BoxLite / LiteBox (`SandboxAdapterPort<LiteBoxSandbox>`).
//
// lifecycle      handle "changes" (BoxLite ULID per created box); no
//                continuous-run cap (maxLifetimeMs null)
// acquire        JsBoxlite.create with autoRemove=false, detach=true, unique
//                name, image from plan.from.image, optional creation-time
//                outbound allowNet when egress is limited; prepares /workspace,
//                /mnt/session/outputs, /mnt/memory. Environment snapshots → "gone".
// attach         client.get(runtimeId); missing → "gone"; stopped → box.start()
// keepAlive      box.info(): running → "alive", else → "gone"
// checkpoint     explicit degradation: embedded BoxLite has no portable
//                cross-host snapshots → kind "self"
// pause          box.stop() (disk retained in place) → kind "self"
// resume         kind "self" → attach; kind "snapshot" → "gone"
// release        client.remove(runtimeId, true) (idempotent; not-found = done)
// discard        no-op (every ref is kind "self")
// snapshotEnvironment / deleteEnvironmentSnapshot  omitted
// list           empty (BoxLite boxes carry no arbitrary key-value labels)

import { createHash, randomBytes } from "node:crypto";
import {
  type Acquired,
  type ResumeRef,
  type SandboxHandle,
  type SandboxLifecyclePort,
} from "@open-managed-agents/sandbox";
import { compileFirewall } from "@open-managed-agents/sandbox-port-kit/firewall";
import type { SandboxAdapterPort, SandboxVendorPort } from "@open-managed-agents/sandbox-port-kit/ports";
import {
  LITEBOX_DEFAULT_IMAGE,
  LITEBOX_PROVIDER,
  LiteBoxSandbox,
  type LiteBoxNativeBox,
  type LiteBoxRuntimeClient,
} from "./litebox";

export { LITEBOX_DEFAULT_IMAGE };

export interface LiteBoxNativeModule {
  JsBoxlite: {
    new (options?: { homeDir?: string }): LiteBoxRuntimeClient;
    withDefaultConfig(): LiteBoxRuntimeClient;
  };
}

export interface LiteBoxV2AdapterOptions {
  homeDir?: string;
  cpus?: number;
  memoryMib?: number;
  /** Default: enabled unless LITEBOX_JAILER=0/false. */
  jailerEnabled?: boolean;
  scratchRoot?: string;
  /** Platform channels allowed under limited egress firewall compilation. */
  channels?: string[];
  /** Test seam: pre-built BoxLite client. */
  client?: LiteBoxRuntimeClient;
  /** Test seam: custom module loader. */
  load?: () => Promise<LiteBoxNativeModule>;
}

function isNotFound(error: unknown): boolean {
  return error instanceof Error && /not[ _-]?found|no such box|does not exist/iu.test(error.message);
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function boxName(workspaceId: string, sessionId: string): string {
  const digest = createHash("sha256")
    .update(JSON.stringify([workspaceId, sessionId]))
    .digest("hex")
    .slice(0, 16);
  return `oma-${digest}-${randomBytes(4).toString("hex")}`;
}

// Computed at runtime so bundlers (esbuild for the Vercel Function) cannot
// resolve it and pull the optional SDK into their output.
const BOXLITE_SDK_PACKAGE = ["@boxlite-ai", "boxlite"].join("/");

async function defaultLoad(): Promise<LiteBoxNativeModule> {
  return (await import(/* @vite-ignore */ BOXLITE_SDK_PACKAGE).catch((err) => {
    throw new Error(
      `LiteBoxSandbox: failed to load '@boxlite-ai/boxlite' — pnpm add @boxlite-ai/boxlite (cause: ${String(err)})`,
    );
  })) as LiteBoxNativeModule;
}

export function createLiteBoxV2Adapter(
  options: LiteBoxV2AdapterOptions = {},
): SandboxAdapterPort<LiteBoxSandbox> {
  const load = options.load ?? defaultLoad;
  const channels = options.channels ?? [];
  let clientPromise: Promise<LiteBoxRuntimeClient> | undefined = options.client
    ? Promise.resolve(options.client)
    : undefined;

  const getClient = (): Promise<LiteBoxRuntimeClient> => {
    clientPromise ??= load().then((mod) =>
      options.homeDir === undefined
        ? mod.JsBoxlite.withDefaultConfig()
        : new mod.JsBoxlite({ homeDir: options.homeDir }),
    );
    clientPromise.catch(() => { clientPromise = undefined; });
    return clientPromise;
  };

  const requireOwn = (value: { provider: string }) => {
    if (value.provider !== LITEBOX_PROVIDER) {
      throw new Error(`LiteBox adapter received a ${value.provider} reference`);
    }
  };

  const handleOf = (box: LiteBoxNativeBox): SandboxHandle => ({
    provider: LITEBOX_PROVIDER,
    runtimeId: box.id,
    ...(box.name ? { metadata: { name: box.name } } : {}),
  });

  const sandboxOf = (client: LiteBoxRuntimeClient, box: LiteBoxNativeBox) =>
    new LiteBoxSandbox({
      native: { box, client },
      ...(box.name ? { name: box.name } : {}),
      ...(options.scratchRoot ? { scratchRoot: options.scratchRoot } : {}),
    });

  async function attachHandle(
    handle: SandboxHandle,
    signal: AbortSignal,
  ): Promise<Acquired<LiteBoxSandbox> | "gone"> {
    requireOwn(handle);
    signal.throwIfAborted();
    const client = await getClient();
    const box = await client.get(handle.runtimeId);
    if (box === null) return "gone";
    const info = await box.info();
    if (!info.state.running) await box.start();
    const runtime = sandboxOf(client, box);
    return { runtime, handle: handleOf(box) };
  }

  const lifecycle: SandboxLifecyclePort<LiteBoxSandbox> = {
    handle: "changes",
    maxLifetimeMs: null,

    async acquire(input) {
      input.signal.throwIfAborted();
      if (!("image" in input.plan.from)) return "gone";
      const client = await getClient();
      input.signal.throwIfAborted();

      const name = boxName(input.plan.labels.workspaceId, input.plan.labels.sessionId);
      const jailerEnabled = options.jailerEnabled
        ?? !("0" === process.env.LITEBOX_JAILER || "false" === String(process.env.LITEBOX_JAILER).toLowerCase());
      let network: Record<string, unknown> = { mode: "enabled" };
      if (input.plan.egress !== null) {
        const rules = compileFirewall(input.plan.egress, { gateway: { hosts: [] }, channels });
        if (rules.mode === "allowlist") {
          network = { outbound: { mode: "enabled", allowNet: [...rules.allowHosts] } };
        }
      }
      const box = await client.create(
        {
          image: input.plan.from.image,
          ...(options.cpus === undefined ? {} : { cpus: options.cpus }),
          ...(options.memoryMib === undefined ? {} : { memoryMib: options.memoryMib }),
          autoRemove: false,
          detach: true,
          network,
          ...(jailerEnabled ? {} : { security: { jailerEnabled: false } }),
        },
        name,
      );

      const abandon = async () => {
        await client.remove(box.id, true).catch(() => undefined);
      };

      try {
        if (input.signal.aborted) {
          await abandon();
          input.signal.throwIfAborted();
        }
        const runtime = sandboxOf(client, box);
        // Fresh OCI images (e.g. node:22-bookworm) do not have /workspace yet;
        // run the bootstrap mkdir from / so BoxLite does not chdir into /workspace before it exists.
        const prep = await runtime.execRaw("mkdir -p /workspace /mnt/session/outputs /mnt/memory", {
          timeoutMs: 30_000,
          cwd: "/",
        });
        if (prep.exitCode !== 0) {
          throw new Error(`LiteBoxSandbox could not prepare directories: ${prep.stderr || prep.stdout}`);
        }
        if (input.signal.aborted) {
          await abandon();
          input.signal.throwIfAborted();
        }
        return { runtime, handle: handleOf(box) };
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
      return { provider: LITEBOX_PROVIDER, ref: input.handle.runtimeId, kind: "self" };
    },

    async pause(input): Promise<ResumeRef> {
      input.signal.throwIfAborted();
      await input.runtime.suspend({ kind: "filesystem" });
      return { provider: LITEBOX_PROVIDER, ref: input.handle.runtimeId, kind: "self" };
    },

    async resume(input) {
      requireOwn(input.ref);
      if (input.ref.kind !== "self") return "gone";
      return attachHandle({ provider: LITEBOX_PROVIDER, runtimeId: input.ref.ref }, input.signal);
    },

    async release(input) {
      requireOwn(input.handle);
      const client = await getClient();
      try {
        await client.remove(input.handle.runtimeId, true);
      } catch (error) {
        if (!isNotFound(error)) throw error;
      }
    },

    async discard(input) {
      requireOwn(input.ref);
    },

    async list() {
      return [];
    },
  };

  const vendor: SandboxVendorPort<LiteBoxSandbox> = {
    sandboxIdentity: (runtime) => runtime.runtimeHandle().runtimeId,
    exec(runtime, cmd, opts) {
      return runtime.execRaw(cmd, opts);
    },
    async readFile(runtime, path) {
      const probe = await runtime.execRaw(`test -e ${shellQuote(path)}`, { timeoutMs: 10_000 });
      if (probe.exitCode !== 0) return null;
      return runtime.readFileBytes(path);
    },
    async writeFile(runtime, path, bytes) {
      await runtime.writeFileBytes(path, bytes);
    },
    setEnv(runtime, env) {
      return runtime.setEnvVars(env);
    },
    asSandboxPort: (runtime) => runtime,
  };

  return { name: LITEBOX_PROVIDER, lifecycle, vendor };
}
