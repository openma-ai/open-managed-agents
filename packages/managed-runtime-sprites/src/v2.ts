// Sandbox SDK v2 adapter for Fly.io Sprites (`SandboxAdapterPort<SpritesRuntime>`).
//
// lifecycle      handle "changes" (unique Sprite name per allocation); no
//                continuous-run cap (maxLifetimeMs null)
// acquire        createSprite with ownership labels (rejects custom OCI images
//                and environment snapshots), applies creation-time network
//                policy when egress is limited, prepares /workspace + platform
//                dirs. Aborted acquire deletes the created Sprite.
// attach         getSprite + check() + ensureReady; 404 or terminal status → "gone"
// keepAlive      status + renewLease (PUT /v1/tasks/openma-runtime); 404 → "gone"
// checkpoint     explicit degradation: Sprites checkpoints are provider-local
//                and not promoted to portable snapshots → kind "self"
// pause          suspend (releases keep-alive, syncs ext4, closes control conn) → kind "self"
// resume         kind "self" → attach; kind "snapshot" → "gone"
// release        deleteSprite (idempotent; 404 = done)
// discard        no-op (every ref is kind "self")
// snapshotEnvironment / deleteEnvironmentSnapshot  omitted (fixed preinstalled runtime)
// list           listAllSprites("oma-") filtered by openma-managed + workspace/session labels

import { createHash, randomBytes } from "node:crypto";
import {
  RetryableSandboxError,
  SandboxGoneError,
  type Acquired,
  type ResumeRef,
  type SandboxHandle,
  type SandboxLifecyclePort,
} from "@open-managed-agents/sandbox";
import { compileFirewall, type FirewallRules } from "@open-managed-agents/sandbox-port-kit/firewall";
import {
  SandboxAssemblyError,
  type SandboxAdapterPort,
  type SandboxVendorPort,
} from "@open-managed-agents/sandbox-port-kit/ports";
import {
  SPRITES_PROVIDER,
  SpritesRuntime,
  ensureReady,
  isNotFound,
  isTransientProviderError,
  loadClient,
  retryLifecycle,
  type SpriteSdkPort,
  type SpritesClientPort,
  type SpritesCreateOptions,
  type SpritesNetworkPolicy,
  type SpritesProviderOptions,
} from "./sprites";

/** Fixed preinstalled image identifier for Sprites. */
export const SPRITES_DEFAULT_IMAGE = "sprites:preinstalled";

export const SPRITES_MANAGED_LABEL = "openma-managed";
export const SPRITES_WORKSPACE_LABEL_PREFIX = "openma-workspace-id:";
export const SPRITES_SESSION_LABEL_PREFIX = "openma-session-id:";

const TERMINAL_STATUSES = new Set(["destroyed", "deleted", "failed", "stopped"]);
const DEFAULT_LEASE_MS = 30 * 60_000;

export interface SpritesV2AdapterOptions {
  client?: SpritesClientPort;
  token?: string;
  baseURL?: string;
  timeoutMs?: number;
  /** Provider keep-alive lease TTL. Must exceed `plan.idleMs`. */
  leaseMs?: number;
  /** Platform channels allowed under limited egress firewall compilation. */
  channels?: string[];
  lifecycleRetry?: SpritesProviderOptions["lifecycleRetry"];
  createOptions?(): Promise<Omit<SpritesCreateOptions, "labels">> | Omit<SpritesCreateOptions, "labels">;
}

function mapError(error: unknown): Error {
  if (error instanceof RetryableSandboxError || error instanceof SandboxGoneError) return error;
  const message = error instanceof Error ? error.message : String(error);
  if (isTransientProviderError(error)) return new RetryableSandboxError(message, 1_000, { cause: error });
  if (isNotFound(error)) return new SandboxGoneError(message, { cause: error });
  return error instanceof Error ? error : new Error(message);
}

function isMissingFileError(error: unknown): boolean {
  if (typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT") return true;
  return error instanceof Error && /no such file|enoent|not found/iu.test(error.message);
}

export function firewallToSpritesNetworkPolicy(rules: FirewallRules): SpritesNetworkPolicy {
  if (rules.mode === "open") {
    return { rules: [{ domain: "*", action: "allow" }] };
  }
  return {
    rules: [
      ...rules.allowHosts.map((domain) => ({ domain, action: "allow" as const })),
      { domain: "*", action: "deny" as const },
    ],
  };
}

function spriteName(workspaceId: string, sessionId: string): string {
  const hash = createHash("sha256")
    .update(JSON.stringify([workspaceId, sessionId]))
    .digest("hex")
    .slice(0, 16);
  return `oma-${hash}-${randomBytes(4).toString("hex")}`;
}

export function createSpritesV2Adapter(
  options: SpritesV2AdapterOptions = {},
): SandboxAdapterPort<SpritesRuntime> {
  const leaseMs = options.leaseMs ?? DEFAULT_LEASE_MS;
  if (!Number.isSafeInteger(leaseMs) || leaseMs <= 0) {
    throw new SandboxAssemblyError("Sprites leaseMs must be a positive integer");
  }
  const channels = options.channels ?? [];

  let clientPromise: Promise<SpritesClientPort> | undefined = options.client
    ? Promise.resolve(options.client)
    : undefined;
  const getClient = (): Promise<SpritesClientPort> => {
    clientPromise ??= loadClient(options);
    clientPromise.catch(() => { clientPromise = undefined; });
    return clientPromise;
  };

  const requireOwn = (value: { provider: string }) => {
    if (value.provider !== SPRITES_PROVIDER) {
      throw new Error(`Sprites adapter received a ${value.provider} reference`);
    }
  };

  const handleOf = (name: string): SandboxHandle => ({
    provider: SPRITES_PROVIDER,
    runtimeId: name,
  });

  async function attachHandle(
    handle: SandboxHandle,
    signal: AbortSignal,
  ): Promise<Acquired<SpritesRuntime> | "gone"> {
    requireOwn(handle);
    signal.throwIfAborted();
    const client = await getClient();
    let sprite: SpriteSdkPort;
    try {
      sprite = await retryLifecycle(
        () => client.getSprite(handle.runtimeId),
        signal,
        options.lifecycleRetry,
      );
    } catch (error) {
      if (isNotFound(error)) return "gone";
      throw mapError(error);
    }
    try {
      const check = await sprite.check();
      if (TERMINAL_STATUSES.has(check.status.toLowerCase())) return "gone";
      await ensureReady(sprite, signal);
    } catch (error) {
      if (isNotFound(error)) return "gone";
      throw mapError(error);
    }
    return { runtime: new SpritesRuntime({ client, sprite }), handle: handleOf(sprite.name) };
  }

  const lifecycle: SandboxLifecyclePort<SpritesRuntime> = {
    handle: "changes",
    maxLifetimeMs: null,

    async acquire(input) {
      input.signal.throwIfAborted();
      if (!("image" in input.plan.from)) return "gone";
      if (input.plan.from.image !== SPRITES_DEFAULT_IMAGE) {
        throw new Error(`Sprites does not support custom container image ${JSON.stringify(input.plan.from.image)}`);
      }
      if (input.plan.idleMs >= leaseMs) {
        throw new Error(`Sprites leaseMs (${leaseMs}) must exceed plan idleMs (${input.plan.idleMs})`);
      }
      const client = await getClient();
      const name = spriteName(input.plan.labels.workspaceId, input.plan.labels.sessionId);
      const labels = [
        SPRITES_MANAGED_LABEL,
        `${SPRITES_WORKSPACE_LABEL_PREFIX}${input.plan.labels.workspaceId}`,
        `${SPRITES_SESSION_LABEL_PREFIX}${input.plan.labels.sessionId}`,
      ];
      const extra = (await options.createOptions?.()) ?? {};
      let sprite: SpriteSdkPort;
      try {
        sprite = await retryLifecycle(
          () => client.createSprite(name, { ...extra, labels }),
          input.signal,
          options.lifecycleRetry,
        );
      } catch (error) {
        throw mapError(error);
      }

      const abandon = async () => {
        sprite.closeControlConnection();
        await client.deleteSprite(sprite.name).catch(() => undefined);
      };

      try {
        if (input.signal.aborted) {
          await abandon();
          input.signal.throwIfAborted();
        }
        if (input.plan.egress !== null) {
          const rules = compileFirewall(input.plan.egress, { gateway: { hosts: [] }, channels });
          await sprite.updateNetworkPolicy(firewallToSpritesNetworkPolicy(rules));
        }
        await ensureReady(sprite, input.signal);
        const dirs = await sprite.execFileHTTP("/bin/mkdir", ["-p", "/mnt/session/outputs", "/mnt/memory"], {
          cwd: "/",
          signal: input.signal,
          timeout: 60_000,
        });
        if (dirs.exitCode !== 0) {
          throw new Error(`Sprites platform directory setup failed: ${String(dirs.stderr)}`);
        }
        if (input.signal.aborted) {
          await abandon();
          input.signal.throwIfAborted();
        }
        return { runtime: new SpritesRuntime({ client, sprite }), handle: handleOf(sprite.name) };
      } catch (error) {
        await abandon();
        if (input.signal.aborted) throw error;
        throw mapError(error);
      }
    },

    attach: (input) => attachHandle(input.handle, input.signal),

    async keepAlive(input) {
      if (await input.runtime.status() === "stopped") return "gone";
      try {
        await input.runtime.renewLease({ ttlMs: input.ttlMs ?? leaseMs });
        return "alive";
      } catch (error) {
        if (isNotFound(error)) return "gone";
        throw mapError(error);
      }
    },

    async checkpoint(input): Promise<ResumeRef> {
      input.signal.throwIfAborted();
      return { provider: SPRITES_PROVIDER, ref: input.handle.runtimeId, kind: "self" };
    },

    async pause(input): Promise<ResumeRef> {
      input.signal.throwIfAborted();
      try {
        await input.runtime.suspend({ kind: "filesystem" });
      } catch (error) {
        throw mapError(error);
      }
      return { provider: SPRITES_PROVIDER, ref: input.handle.runtimeId, kind: "self" };
    },

    async resume(input) {
      requireOwn(input.ref);
      if (input.ref.kind !== "self") return "gone";
      return attachHandle({ provider: SPRITES_PROVIDER, runtimeId: input.ref.ref }, input.signal);
    },

    async release(input) {
      requireOwn(input.handle);
      const client = await getClient();
      try {
        await client.deleteSprite(input.handle.runtimeId);
      } catch (error) {
        if (!isNotFound(error)) throw mapError(error);
      }
    },

    async discard(input) {
      requireOwn(input.ref);
    },

    async list(input) {
      input.signal.throwIfAborted();
      const client = await getClient();
      if (client.listAllSprites === undefined) return [];
      let sprites: SpriteSdkPort[];
      try {
        sprites = await client.listAllSprites("oma-");
      } catch (error) {
        throw mapError(error);
      }
      const found: Awaited<ReturnType<SandboxLifecyclePort<SpritesRuntime>["list"]>> = [];
      for (const sprite of sprites) {
        if (sprite.status !== undefined && TERMINAL_STATUSES.has(sprite.status.toLowerCase())) continue;
        if (!sprite.labels.includes(SPRITES_MANAGED_LABEL)) continue;
        const wsLabel = sprite.labels.find((l) => l.startsWith(SPRITES_WORKSPACE_LABEL_PREFIX));
        const sessLabel = sprite.labels.find((l) => l.startsWith(SPRITES_SESSION_LABEL_PREFIX));
        if (!wsLabel || !sessLabel) continue;
        const workspaceId = wsLabel.slice(SPRITES_WORKSPACE_LABEL_PREFIX.length);
        const sessionId = sessLabel.slice(SPRITES_SESSION_LABEL_PREFIX.length);
        if (input.labels.workspaceId !== undefined && workspaceId !== input.labels.workspaceId) continue;
        if (input.labels.sessionId !== undefined && sessionId !== input.labels.sessionId) continue;
        found.push({
          handle: handleOf(sprite.name),
          labels: { workspaceId, sessionId },
          createdAt: (sprite.createdAt ?? new Date()).toISOString(),
        });
      }
      return found;
    },
  };

  const vendor: SandboxVendorPort<SpritesRuntime> = {
    sandboxIdentity: (runtime) => runtime.runtimeHandle().runtimeId,
    exec(runtime, cmd, opts) {
      return runtime.execRaw(cmd, opts);
    },
    async readFile(runtime, path) {
      try {
        return await runtime.readFileBytes(path);
      } catch (error) {
        if (isMissingFileError(error)) return null;
        throw mapError(error);
      }
    },
    async writeFile(runtime, path, bytes) {
      await runtime.writeFileBytes(path, bytes);
    },
    setEnv(runtime, env) {
      return runtime.setEnvVars(env);
    },
    async applyFirewall(runtime, rules) {
      try {
        await runtime.updateNetworkPolicy(firewallToSpritesNetworkPolicy(rules));
      } catch (error) {
        throw mapError(error);
      }
    },
    asSandboxPort: (runtime) => runtime,
  };

  return { name: SPRITES_PROVIDER, lifecycle, vendor };
}
