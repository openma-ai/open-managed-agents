import { log, logError } from "@open-managed-agents/shared";
// Sandbox SDK v2 on E2B for the Cloudflare control plane (SANDBOX_ADAPTER=e2b).
//
// Composition only: createSandboxPorts + createE2BV2Adapter, handed to the
// shared Session runtime (session-sandbox.ts):
//   - the handle record lives in DO storage ("changes" handle), every write
//     a compare-and-set on its version (session-sandbox-do-state);
//   - egress: the Environment networking becomes the E2B firewall, and when
//     the Session has cap_cli Vault credentials the in-sandbox relay
//     (packages/sandbox-egress) forwards their hosts to the control plane's
//     HTTPS /v1/oma/egress ingress with a sandbox token (#561) bound to the
//     Session execution attempt (design §0.0 rule 10; none between turns):
//     SessionDO's relayToken, the attempt's one token (shared with an
//     in-sandbox consumer), reused on the same physical sandbox and rotated
//     immediately on rebuild, even without Vault or a relay. Real
//     credentials never enter the sandbox. The token does not expire on its
//     own (it dies with the attempt), so egress is re-attached only when the
//     attempt changes (execution) or after a revoke;
//   - storage is one deployment choice (storageConfig): when
//     OMA_STORAGE_GATEWAY_ENDPOINT is configured → native rclone-oma FUSE
//     mounts for Memory and outputs over the control plane's File API
//     authenticated by the attempt's unified sandbox token (oma_sbx_);
//     otherwise → createSyncStorage copies Memory in and out (over the
//     MEMORY_BUCKET projection prefixes) and uploads /mnt/session/outputs into
//     FILES_BUCKET at turn end. No R2 or S3 credentials ever enter an E2B
//     sandbox;
//   - E2B_MAX_LIFETIME_MS (required, the account plan's continuous-run cap)
//     becomes the adapter's maxLifetimeMs; the shared runtime refreshes the
//     sandbox before it (design §0.0 rule 11).

import { assertLeaseCoversIdle, SANDBOX_LEASE_MARGIN_MS } from "@open-managed-agents/sandbox";
import type {
  MemoryStoreBinding,
  SandboxLifecyclePort,
  SandboxPlan,
  SandboxPorts,
  Substitution,
} from "@open-managed-agents/sandbox";
import type { RuntimeResourceScope, SessionOutputBinding } from "@open-managed-agents/runtime-resource-contract";
import { createSandboxPorts, placeholderSubstitutions, sessionEgressPolicy, type SandboxOutputSinkPort, type SandboxVendorPort, type SessionNetworking } from "@open-managed-agents/sandbox-port-kit";
import { createE2BV2Adapter, E2B_MANAGED_SYNC_SETUP, E2B_OMA_SANDBOX_SETUP, type E2BObjectStorageOptions, type E2BV2Module } from "@open-managed-agents/sandbox-adapter-e2b/v2";
import type { E2BSandboxExecutor } from "@open-managed-agents/sandbox-adapter-e2b";
import { EGRESS_RELAY_PATH } from "@open-managed-agents/managed-credential-resolver";
import { UNFENCED_SANDBOX_TOKEN, type SessionExecutionAttemptRef } from "@open-managed-agents/sandbox-gateway";
import { isSandboxExecutionFenceCurrent, type SandboxExecutionFence } from "./cloudflare-session-sandbox";
import { sessionOutputsPrefix } from "@open-managed-agents/shared";
import { createR2MemoryPrefixAccess, type MemoryPrefixBucket } from "./r2-memory-access";
import { sandboxIdlePauseMs, DEFAULT_SANDBOX_IDLE_PAUSE_MS, PortsSessionSandbox, type PortsSessionSandboxOptions, type SessionSandboxExecutor, type SessionSandboxIdleTimer } from "@open-managed-agents/session-runtime";
import { durableObjectSandboxState, type SessionSandboxStateStorage } from "./session-sandbox-do-state";

export interface E2BSandboxEnv {
  SANDBOX_IDLE_PAUSE_MS?: string;
  E2B_API_KEY?: string;
  E2B_TEMPLATE?: string;
  E2B_DOMAIN?: string;
  /** The account plan's continuous-run cap in ms (Hobby 3600000, Pro 86400000). */
  E2B_MAX_LIFETIME_MS?: string;
  /** Bindings for the generic copy sync. */
  MEMORY_BUCKET?: MemoryPrefixBucket;
  FILES_BUCKET?: R2Bucket;
  /** Optional control-plane File API endpoint for unified-token `rclone-oma` mounts. */
  OMA_STORAGE_GATEWAY_ENDPOINT?: string;
  /** Vault egress: the control plane's public HTTPS origin. */
  PUBLIC_BASE_URL?: string;
  MAIN_MCP?: {
    resolveManagedCapCliEnvironment(opts: { tenantId: string; sessionId: string }): Promise<
      { type: "found"; env: Record<string, string> } | { type: "not_found" }
    >;
  };
}

const IDLE_MS = DEFAULT_SANDBOX_IDLE_PAUSE_MS;
/** E2B's own timeout: idlePauseMs + margin (design §0.0b A.10), so a sandbox
 * whose idle pause never ran stops within idle start + lease. */
const LEASE_MS = IDLE_MS + SANDBOX_LEASE_MARGIN_MS;
assertLeaseCoversIdle("SANDBOX_ADAPTER=e2b", LEASE_MS, IDLE_MS);
const STATE_KEY = "e2b_sandbox_state";

export interface E2BWorkAuthority {
  attempt: SessionExecutionAttemptRef;
  isCurrent(): Promise<boolean>;
  token(sandbox: object | string): Promise<string>;
  credential?(sandbox: object | string): Promise<{ token: string; egressCaCertPem: string | null }>;
}

export interface E2BSessionSandboxOptions {
  warn?(message: string): void;
  leaseMs?: number;
  compose(): Promise<{ ports: SandboxPorts<E2BSandboxExecutor>; vendor: SandboxVendorPort<E2BSandboxExecutor> }>;
  /** The handle record; every write is a compare-and-set on its version. */
  state: PortsSessionSandboxOptions<E2BSandboxExecutor>["state"];
  scope(): RuntimeResourceScope;
  plan(scope: RuntimeResourceScope, stores: MemoryStoreBinding[], generation: string): Promise<SandboxPlan>;
  now(): number;
  /** The Session's current execution attempt; omitted = egress never rebinds on it. */
  fence?(): SandboxExecutionFence | undefined;
  /** Stable sandbox fence held by the durable tool worker while parked tools execute. */
  toolWorkerFence?(): SandboxExecutionFence | undefined;
  /** Checks whether a fence captured by an overlapping tool worker still belongs to the active continuous drain. */
  isToolWorkerFenceCurrent?(fence: SandboxExecutionFence): boolean;
  workAuthority?: E2BWorkAuthority;
  /** The host's idle timer (SessionDO alarm); omitted = never paused. */
  idle?: SessionSandboxIdleTimer;
}

/** The shared Session runtime on E2B. Exec output uses the Cloudflare
 * `exit=N\n<stdout>\nstderr: <stderr>` shape SessionDO's probes read. */
export class E2BSessionSandbox extends PortsSessionSandbox<E2BSandboxExecutor> {
  constructor(options: E2BSessionSandboxOptions) {
    super({
      compose: options.compose,
      executor: e2bExecutor,
      state: options.state,
      scope: options.scope,
      plan: ({ scope, stores, generation }) => options.plan(scope, stores, generation),
      // E2B paused sandboxes are found again by attach; there is no
      // separately published restore point on this path.
      resumeRef: async () => null,
      warn: options.warn ?? (() => undefined),
      outputDurability: () => ({ durability: "best_effort" }),
      // The sandbox token dies with its attempt; nothing to renew on a timer.
      egressRenewMs: null,
      // The E2B timeout is renewed at exec boundaries inside an execution only.
      keepAliveMs: Math.floor((options.leaseMs ?? LEASE_MS) / 3),
      ...(options.idle === undefined ? {} : { idle: options.idle }),
      ...(options.workAuthority === undefined ? {} : {
        execution: () => options.workAuthority!.attempt,
        isCurrent: async (execution) => execution?.attemptId === options.workAuthority!.attempt.attemptId && await options.workAuthority!.isCurrent(),
      }),
      ...(options.workAuthority !== undefined || (options.fence === undefined && options.toolWorkerFence === undefined) ? {} : {
        execution: () => options.toolWorkerFence?.() ?? options.fence?.(),
        isCurrent: async (execution) => isSandboxExecutionFenceCurrent(execution, {
          fence: options.fence?.(),
          toolWorkerFence: options.toolWorkerFence?.(),
          isToolWorkerFenceCurrent: options.isToolWorkerFenceCurrent,
        }),
      }),
      now: options.now,
    });
  }
}

function e2bExecutor(runtime: E2BSandboxExecutor): SessionSandboxExecutor {
  return {
    async exec(command, timeout) {
      const result = await runtime.run(command, timeout === undefined ? {} : { timeoutMs: timeout });
      return `exit=${result.exitCode}\n${result.stdout}${result.stderr ? `\nstderr: ${result.stderr}` : ""}`;
    },
    startProcess: (command) => runtime.startProcess(command),
    spawnDuplexProcess: (spec) => runtime.spawnDuplexProcess(spec),
    readFile: (path) => runtime.readFile(path),
    writeFile: (path, content) => runtime.writeFile(path, content),
    writeFileBytes: (path, bytes) => runtime.writeFileBytes(path, bytes),
    setEnvVars: (env) => runtime.setEnvVars(env),
    resolveWorkspaceRoot: () => runtime.resolveWorkspaceRoot(),
  };
}

export type E2BStorageConfig =
  | { kind: "native"; gatewayEndpoint: string; outputsPrefix(scope: RuntimeResourceScope): string }
  | { kind: "sync"; memory: MemoryPrefixBucket; files: R2Bucket };

/** The one storage switch for SANDBOX_ADAPTER=e2b: `rclone-oma` File API mounts
 * authenticated by the per-attempt sandbox token when
 * `OMA_STORAGE_GATEWAY_ENDPOINT` is configured, else control-plane copy sync
 * over the Worker R2 bindings. R2 / S3 keys are never read or passed into the
 * sandbox. */
export function storageConfig(env: E2BSandboxEnv): E2BStorageConfig {
  if (env.OMA_STORAGE_GATEWAY_ENDPOINT !== undefined) {
    let endpoint: URL;
    try { endpoint = new URL(env.OMA_STORAGE_GATEWAY_ENDPOINT); }
    catch { throw new Error("OMA_STORAGE_GATEWAY_ENDPOINT must be a valid URL"); }
    if (!["http:", "https:"].includes(endpoint.protocol) || !endpoint.origin || endpoint.search || endpoint.hash || endpoint.username || endpoint.password) {
      throw new Error("OMA_STORAGE_GATEWAY_ENDPOINT must be an HTTP(S) URL without credentials, query, or fragment");
    }
    log({ op: "sandbox.persistence.select", path: "e2b_oma_gateway",
      configuration: Object.fromEntries(["OMA_STORAGE_GATEWAY_ENDPOINT", "MEMORY_BUCKET", "FILES_BUCKET"].map(name => [name, Boolean(env[name as keyof E2BSandboxEnv])])) }, "E2B persistence path selected");
    return {
      kind: "native",
      gatewayEndpoint: endpoint.origin,
      outputsPrefix: (scope) => sessionOutputsPrefix(scope.workspaceId, scope.sessionId),
    };
  }
  log({ op: "sandbox.persistence.select", path: "worker_r2_binding",
    configuration: Object.fromEntries(["OMA_STORAGE_GATEWAY_ENDPOINT", "MEMORY_BUCKET", "FILES_BUCKET"].map(name => [name, Boolean(env[name as keyof E2BSandboxEnv])])) }, "E2B persistence path selected");
  const missing = [...(env.MEMORY_BUCKET === undefined ? ["MEMORY_BUCKET"] : []), ...(env.FILES_BUCKET === undefined ? ["FILES_BUCKET"] : [])];
  if (missing.length > 0) throw new Error(`SANDBOX_ADAPTER=e2b copy sync requires the ${missing.join(", ")} binding`);
  return { kind: "sync", memory: env.MEMORY_BUCKET!, files: env.FILES_BUCKET! };
}

/** Builds the facade from Worker env. Missing configuration fails here with
 * the variable names. The e2b SDK is imported only when a sandbox opens. */
export function createE2BSessionSandbox(input: {
  env: E2BSandboxEnv;
  workAuthority?: E2BWorkAuthority;
  resourceStores?(scope: RuntimeResourceScope, generation: string): Promise<MemoryStoreBinding[]>;
  warn?(message: string): void;
  storage: SessionSandboxStateStorage;
  scope(): RuntimeResourceScope;
  networking(): Promise<SessionNetworking | undefined>;
  /** Normalized hostnames of MCP servers configured on the Session's agent. */
  mcpHosts?(): readonly string[];
  /** Attached repository hosts (platform channels under `limited` networking). */
  repositoryChannels?(): Promise<readonly string[]> | readonly string[];
  fence(): SandboxExecutionFence | undefined;
  toolWorkerFence?(): SandboxExecutionFence | undefined;
  isToolWorkerFenceCurrent?(fence: SandboxExecutionFence): boolean;
  /** The sandbox token for one relay delivery of `attempt` (SessionDO's
   * attemptSandboxTokens over the main worker's issueSandboxToken). */
  relayToken(attempt: SessionExecutionAttemptRef, sandbox?: object | string): Promise<string>;
  /** Companion returning both token and per-attempt public egress CA cert PEM (#590). */
  relayCredential?(attempt: SessionExecutionAttemptRef, sandbox?: object | string): Promise<{ token: string; egressCaCertPem: string | null }>;
  /** Schedules the idle pause (design §0.0 rule 11) `pauseMs` = IDLE_MS. */
  idleTimer?: Omit<SessionSandboxIdleTimer, "pauseMs">;
}): E2BSessionSandbox {
  const { env } = input;
  const missing = (["E2B_API_KEY", "E2B_TEMPLATE", "E2B_MAX_LIFETIME_MS"] as const).filter((name) => !env[name]);
  if (missing.length > 0) throw new Error(`SANDBOX_ADAPTER=e2b requires ${missing.join(", ")}`);
  const idleMs = sandboxIdlePauseMs(env.SANDBOX_IDLE_PAUSE_MS);
  const leaseMs = idleMs + SANDBOX_LEASE_MARGIN_MS;
  assertLeaseCoversIdle("SANDBOX_ADAPTER=e2b", leaseMs, idleMs);
  const maxLifetimeMs = parseMaxLifetime(env.E2B_MAX_LIFETIME_MS!, idleMs);
  const storage = storageConfig(env);
  const gatewayStorage: E2BObjectStorageOptions | undefined = storage.kind === "native"
    ? {
        gatewayEndpoint: storage.gatewayEndpoint,
        outputsPrefix: storage.outputsPrefix,
        sandboxToken: async (sandbox?: object | string) => {
          // AttemptSandboxTokens keys a physical sandbox by its stable E2B
          // runtime id. Do not pass the executor object here, otherwise the
          // later Work runner delivery would look like a new sandbox and
          // rotate the token while rclone-oma still holds the old one.
          const identity = typeof sandbox === "object" && sandbox !== null && "runtimeHandle" in sandbox
            ? (sandbox as E2BSandboxExecutor).runtimeHandle().runtimeId
            : sandbox;
          if (input.workAuthority !== undefined) return input.workAuthority.token(identity ?? `oma-storage:${input.scope().sessionId}`);
          const current = input.toolWorkerFence?.() ?? input.fence();
          if (current === undefined) throw new Error("OMA gateway storage requires an active Session execution");
          const scope = input.scope();
          return input.relayToken({ workspaceId: scope.workspaceId, sessionId: scope.sessionId, ...current }, identity);
        },
      }
    : undefined;
  const template = env.E2B_TEMPLATE!;
  const relayEndpoint = () => {
    let endpoint: URL;
    try { endpoint = new URL(env.PUBLIC_BASE_URL ?? ""); }
    catch { throw new Error("Vault credential egress on SANDBOX_ADAPTER=e2b requires a real HTTPS PUBLIC_BASE_URL"); }
    if (endpoint.protocol !== "https:" || endpoint.hostname === "invalid" || endpoint.hostname.endsWith(".invalid")) {
      throw new Error("Vault credential egress on SANDBOX_ADAPTER=e2b requires a real HTTPS PUBLIC_BASE_URL");
    }
    return endpoint.href;
  };
  return new E2BSessionSandbox({
    warn: input.warn, leaseMs,
    async compose() {
      if (input.workAuthority && (input.fence() !== undefined || !await input.workAuthority.isCurrent())) throw new Error("Work fence lost or mixed with SessionExecution");
      const sdk = await loadE2BModule();
      const adapter = createE2BV2Adapter({
        sdk,
        connection: e2bConnection(env),
        leaseMs,
        maxLifetimeMs,
        user: "oma-worker",
        managedBootstrap: { ...(input.workAuthority ? { disableAutoResume: true } : {}) },
        ...(gatewayStorage !== undefined
          ? { setup: E2B_OMA_SANDBOX_SETUP, channels: [new URL(gatewayStorage.gatewayEndpoint).hostname], objectStorage: gatewayStorage }
          : { setup: E2B_MANAGED_SYNC_SETUP }),
      });
      const { ports } = createSandboxPorts(adapter, {
        // Used only by the generic sync (no native storage).
        storage: {
          memories: () => {
            if (storage.kind !== "sync") throw new Error("E2B native storage mounts Memory; the copy sync is not composed");
            return createR2MemoryPrefixAccess(storage.memory);
          },
          outputs: {
            read: (input) => {
              if (storage.kind !== "sync") throw new Error("E2B native storage mounts outputs; the copy sync is not composed");
              return createR2BindingOutputSink(storage.files, (scope) => sessionOutputsPrefix(scope.workspaceId, scope.sessionId)).read(input);
            },
            publish: (publication) => {
              if (storage.kind !== "sync") throw new Error("E2B native storage mounts outputs; the copy sync is not composed");
              return createR2BindingOutputSink(storage.files, (scope) => sessionOutputsPrefix(scope.workspaceId, scope.sessionId)).publish(publication);
            },
          },
          // SessionDO is the single writer of its Session.
          authorize: async () => true,
        },
        egress: {
          channels: async () => {
            const hosts = new Set<string>();
            if (input.workAuthority !== undefined && env.PUBLIC_BASE_URL) {
              hosts.add(new URL(env.PUBLIC_BASE_URL).hostname);
            }
            for (const host of await input.repositoryChannels?.() ?? []) {
              hosts.add(host);
            }
            return [...hosts].sort();
          },
          gateway: {
            // The relay calls <endpoint>/v1/oma/egress/{resolve,forward}: the
            // control plane's existing ingress (apps/main), which verifies the
            // token, its scope and the Session itself.
            endpoint: { get url() { return relayEndpoint(); } },
            issueToken: async ({ attempt, sandbox }) => {
              // Warm-up (no attempt): gateway refuses untokened egress.
              if (attempt === null) return UNFENCED_SANDBOX_TOKEN;
              return input.workAuthority !== undefined ? input.workAuthority.token(sandbox ?? {}) : input.relayToken(attempt, sandbox);
            },
            ...(input.workAuthority?.credential !== undefined || input.relayCredential !== undefined
              ? {
                  issueEgressCredential: async ({ attempt, sandbox }) => {
                    if (attempt === null) return { token: UNFENCED_SANDBOX_TOKEN, egressCaCert: null };
                    const issued = input.workAuthority !== undefined
                      ? (input.workAuthority.credential !== undefined
                          ? await input.workAuthority.credential(sandbox ?? {})
                          : { token: await input.workAuthority.token(sandbox ?? {}), egressCaCertPem: null })
                      : await input.relayCredential!(attempt, sandbox);
                    return { token: issued.token, egressCaCert: issued.egressCaCertPem };
                  },
                }
              : {}),
            authenticate: async () => null,
            handle: async () => new Response(`Credential egress is served by the control plane at ${EGRESS_RELAY_PATH}`, { status: 404 }),
          },
        },
      });
      return { ports, vendor: adapter.vendor };
    },
    state: durableObjectSandboxState(input.storage, STATE_KEY),
    scope: input.scope,
    async plan(scope, stores, generation) {
      if (input.resourceStores) stores = await input.resourceStores(scope, generation);
      const substitutions = await capCliSubstitutions(env, scope);
      // Refuse a broken relay before acquire/setup/firewall/proxy side effects.
      if (substitutions.length > 0) relayEndpoint();
      return {
        from: { image: template },
        egress: sessionEgressPolicy(scope, await input.networking(), substitutions, { mcpHosts: input.mcpHosts?.() }),
        stores,
        outputs: outputsBinding(scope),
        idleMs,
        labels: { workspaceId: scope.workspaceId, sessionId: scope.sessionId },
      };
    },
    now: Date.now,
    fence: input.fence,
    ...(input.toolWorkerFence === undefined ? {} : { toolWorkerFence: input.toolWorkerFence }),
    ...(input.isToolWorkerFenceCurrent === undefined ? {} : { isToolWorkerFenceCurrent: input.isToolWorkerFenceCurrent }),
    workAuthority: input.workAuthority,
    ...(input.idleTimer === undefined ? {} : { idle: { pauseMs: idleMs, ...input.idleTimer } }),
  });
}

/** The Session sandboxes' lifecycle alone (list / release), for the orphan
 * reclaim (design §0.0 rule 14): the same adapter and connection Sessions
 * acquire with, so it lists exactly their labelled sandboxes. */
export function createE2BSandboxLifecycle(env: E2BSandboxEnv, sdk: E2BV2Module): SandboxLifecyclePort<E2BSandboxExecutor> {
  const missing = (["E2B_API_KEY", "E2B_MAX_LIFETIME_MS"] as const).filter((name) => !env[name]);
  if (missing.length > 0) throw new Error(`SANDBOX_ADAPTER=e2b requires ${missing.join(", ")}`);
  return createE2BV2Adapter({ sdk, connection: e2bConnection(env), leaseMs: LEASE_MS, maxLifetimeMs: parseMaxLifetime(env.E2B_MAX_LIFETIME_MS!) }).lifecycle;
}

/** The e2b SDK, imported only when a sandbox opens or is reclaimed. */
export async function loadE2BModule(): Promise<E2BV2Module> {
  return await import("e2b") as unknown as E2BV2Module;
}

function e2bConnection(env: E2BSandboxEnv) {
  return { apiKey: env.E2B_API_KEY!, ...(env.E2B_DOMAIN ? { domain: env.E2B_DOMAIN } : {}) };
}

/** E2B_MAX_LIFETIME_MS → ms. The idle window must fit inside it (design
 * §0.0 rule 11), checked here at assembly with the deployment's idle time. */
export function parseMaxLifetime(value: string, idleMs = DEFAULT_SANDBOX_IDLE_PAUSE_MS): number {
  const ms = Number(value);
  if (!Number.isSafeInteger(ms) || ms <= 0) {
    throw new Error("E2B_MAX_LIFETIME_MS must be a positive integer of milliseconds (the E2B plan's continuous-run cap: Hobby 3600000, Pro 86400000)");
  }
  if (idleMs >= ms) throw new Error(`E2B_MAX_LIFETIME_MS (${ms}) must exceed the idle pause window (${idleMs} ms)`);
  return ms;
}

/** The Session's sandbox placeholders (environment_variable and cap_cli,
 * design §0.1), from the same main-worker RPC SessionDO uses for the
 * placeholder env. The gateway holds the hosts and values and matches them
 * (/resolve, /forward), so a substitution here only marks "this Session
 * needs the forwarder" and carries its placeholder; credentialId is a
 * label, not a Vault id. */
export async function capCliSubstitutions(env: Pick<E2BSandboxEnv, "MAIN_MCP">, scope: RuntimeResourceScope): Promise<Substitution[]> {
  if (env.MAIN_MCP === undefined) return [];
  const resolved = await env.MAIN_MCP.resolveManagedCapCliEnvironment({ tenantId: scope.workspaceId, sessionId: scope.sessionId });
  if (resolved.type !== "found") return [];
  return placeholderSubstitutions(resolved.env, "cap_cli");
}

/** Publishes outputs into FILES_BUCKET through the R2 binding. Replaces the
 * Session's previous set; any failed put or delete rejects. `read` returns
 * the published set (seeds a new sandbox on the copy sync). */
export function createR2BindingOutputSink(bucket: Pick<R2Bucket, "list" | "get" | "put" | "delete">, keyPrefix: (scope: RuntimeResourceScope) => string): SandboxOutputSinkPort {
  return {
    async *read(input) {
      const prefix = keyPrefix(input.scope);
      let cursor: string | undefined;
      do {
        input.signal.throwIfAborted();
        const page = await bucket.list({ prefix, ...(cursor === undefined ? {} : { cursor }) });
        for (const object of page.objects) {
          const logicalPath = object.key.slice(prefix.length);
          if (logicalPath === "" || logicalPath.endsWith("/")) continue;
          const body = await bucket.get(object.key);
          if (body === null) continue;
          yield [logicalPath, new Uint8Array(await body.arrayBuffer())] as const;
        }
        cursor = page.truncated ? page.cursor : undefined;
      } while (cursor !== undefined);
    },
    async publish(input) {
      const prefix = keyPrefix(input.scope);
      const fields = { session_id: input.scope.sessionId, tenant_id: input.scope.workspaceId, path: "worker_r2_binding", object_prefix: prefix };
      log({ ...fields, op: "sandbox.persistence.publish.start" }, "Publishing outputs through Worker binding");
      try {
      const previous = new Set<string>();
      let cursor: string | undefined;
      do {
        const page = await bucket.list({ prefix, ...(cursor === undefined ? {} : { cursor }) });
        for (const object of page.objects) previous.add(object.key);
        cursor = page.truncated ? page.cursor : undefined;
      } while (cursor !== undefined);
      for await (const [logicalPath, bytes] of input.files) {
        input.signal.throwIfAborted();
        if (logicalPath === "" || logicalPath.split("/").some((part) => part === "" || part === "." || part === "..")) {
          throw new Error(`Unsafe Session output path: ${JSON.stringify(logicalPath)}`);
        }
        await bucket.put(`${prefix}${logicalPath}`, bytes);
        previous.delete(`${prefix}${logicalPath}`);
      }
      if (previous.size > 0) await bucket.delete([...previous]);
      log({ ...fields, op: "sandbox.persistence.publish.complete" }, "Outputs published");
      } catch (error) {
        logError({ ...fields, op: "sandbox.persistence.publish.error", error_name: error instanceof Error ? error.name : "UnknownError" }, "Outputs publication failed");
        throw error;
      }
    },
  };
}

function outputsBinding(scope: RuntimeResourceScope): SessionOutputBinding {
  return { bindingId: `outputs:${scope.sessionId}`, mountPath: "/mnt/session/outputs" };
}
