// Native Sandbox SDK v2 adapter for OpenSandbox (`SandboxAdapterPort<OpenSandbox>`).
//
// lifecycle      handle "changes" (OpenSandbox assigns unique sandbox ids per allocation)
// backends       explicit "docker" | "kubernetes" | "fast"; no silent downgrade
// ownership      oma-managed, oma-deployment (sha256 hash), oma-backend,
//                oma-workspace-id, oma-session-id verified on handles, refs,
//                live SandboxInfo metadata, list, attach, resume, release, discard
// acquire        docker/kubernetes: Sandbox.create(image | snapshotId);
//                fast: Sandbox.createFromTemplate(templateId) only (refuses container
//                image overrides, volumes, and environment snapshots)
// attach         getSandboxInfo + exact ownership check + connect/resume in place
//                (fast renews before resume; docker/k8s renew after resume);
//                returns "gone" on 404 or terminated/deleted/failed
// keepAlive      renew(ttlMs ?? leaseMs); returns "gone" on 404/terminated/destroyed
// checkpoint     revokes native vault (re-provisions after live snapshot),
//                suspends live duplex relays (#566 handoff), creates snapshot,
//                polls until Ready (aborted snapshots are deleted best-effort),
//                waits for fast source readiness; returns kind "snapshot"
// pause          revokes native vault permanently, pauses in place without
//                renewing expires_at (A.10), polls until Paused; returns kind "self"
// resume         kind "self" -> same-handle attach; kind "snapshot" -> verifies
//                ownership & Ready state, creates new sandbox from snapshotId
//                (changed handle)
// snapshotEnvironment / deleteEnvironmentSnapshot:
//                workspace-scoped container snapshots on docker/kubernetes
//                (omitted on fast, where snapshots retain VM memory/processes,
//                or when environmentSnapshots: false)
// release        ownership-verified idempotent killSandbox (404 -> done)
// discard        ownership-verified idempotent deleteSnapshot (kind "self" -> no-op)
// list           paginated listSandboxInfos filtered by deployment/backend/labels
//                with strict client-side ownership re-verification
// egress         default "gateway": omits native.egress so createSandboxPorts
//                composes OpenMA gateway forwarder + vendor.applyFirewall;
//                opt-in "native": OpenSandbox Credential Vault via native.egress

import { createHash } from "node:crypto";
import { Buffer } from "node:buffer";
import type {
  NetworkPolicy,
  Sandbox as SdkSandbox,
  SandboxInfo,
  SnapshotInfo,
} from "@alibaba-group/opensandbox";
import {
  PLATFORM_ROOT,
  RetryableSandboxError,
  SandboxGoneError,
  type Acquired,
  type EnvironmentSnapshotRef,
  type ResumeRef,
  type SandboxHandle,
  type SandboxLifecyclePort,
  type SandboxPlan,
} from "@open-managed-agents/sandbox";
import { compileFirewall } from "@open-managed-agents/sandbox-port-kit/firewall";
import {
  SandboxAssemblyError,
  type SandboxAdapterPort,
  type SandboxVendorPort,
} from "@open-managed-agents/sandbox-port-kit/ports";
import {
  OpenSandbox,
  OpenSandboxError,
  configuration,
  loadSdk,
  prepareWorkspace,
  providerError,
  statusCode,
  type OpenSandboxOptions,
  type OpenSandboxRuntime,
} from "./opensandbox";
import {
  applyOpenSandboxFirewall,
  createOpenSandboxNativeVaultController,
  openSandboxNetworkPolicy,
} from "./native-egress";

export { SandboxAssemblyError };
export { applyOpenSandboxFirewall, openSandboxNetworkPolicy };

type ResourceScope = Parameters<SandboxLifecyclePort<OpenSandbox>["attach"]>[0]["scope"];

export type OpenSandboxBackend = OpenSandboxRuntime;
export type OpenSandboxEgressMode = "gateway" | "native";

export interface OpenSandboxV2AdapterOptions {
  /** Connection and resource options (typically from `optionsFromEnvironment`). */
  connection: OpenSandboxOptions;
  /** Declared OpenSandbox backend ("docker", "kubernetes", or "fast"). Required
   * so backend capabilities and persistence semantics stay explicit. */
  backend: OpenSandboxBackend;
  /** Stable deployment identifier written to sandbox metadata and checked on
   * handles, refs, list, attach, resume, release, and discard. */
  deploymentId: string;
  /** Provider lease TTL in milliseconds (minimum 60_000 ms). Must exceed plan.idleMs. */
  leaseMs: number;
  /** Continuous-run lifetime cap, or null when no fixed continuous-run cap exists. */
  maxLifetimeMs?: number | null;
  /** Credential injection mode: "gateway" (default, OpenMA gateway forwarder)
   * or "native" (opt-in OpenSandbox Credential Vault via `native.egress`). */
  egressMode?: OpenSandboxEgressMode;
  /** Platform channels (e.g. gateway or artifact hosts) always allowed under
   * limited networking. */
  channels?: string[];
  /** Optional setup shell commands executed on fresh image allocations. */
  setup?: string;
  /** Whether to attach OpenSandbox outbound `networkPolicy` enforcement.
   * Defaults to true. Always enabled when `egressMode === "native"`. */
  networkEnforcement?: boolean;
  /** Whether to expose workspace-scoped `snapshotEnvironment` /
   * `deleteEnvironmentSnapshot` on docker and kubernetes backends. Defaults to
   * true on docker/kubernetes; always omitted on fast. */
  environmentSnapshots?: boolean;
  /** Optional SDK loader override (primarily for tests or injected SDKs). */
  load?: () => Promise<typeof import("@alibaba-group/opensandbox")>;
}

export const OPENSANDBOX_PROVIDER = "opensandbox";
export const OPENSANDBOX_MANAGED_LABEL = "oma-managed";
export const OPENSANDBOX_DEPLOYMENT_LABEL = "oma-deployment";
export const OPENSANDBOX_BACKEND_LABEL = "oma-backend";
export const OPENSANDBOX_WORKSPACE_LABEL = "oma-workspace-id";
export const OPENSANDBOX_SESSION_LABEL = "oma-session-id";

const VALID_BACKENDS = new Set<string>(["docker", "kubernetes", "fast"]);
const VALID_EGRESS_MODES = new Set<string>(["gateway", "native"]);
const K8S_LABEL_VALUE = /^[A-Za-z0-9](?:[A-Za-z0-9_.-]{0,61}[A-Za-z0-9])?$/u;
const STOPPED_STATES = new Set(["terminated", "failed", "deleted", "error"]);
const LIST_SKIP_STATES = new Set(["deleted", "deleting"]);
const DEFAULT_RETRY_AFTER_MS = 1_000;

/** Deterministic Kubernetes-label-safe tag for a deploymentId. */
export function deploymentLabel(deploymentId: string): string {
  const digest = createHash("sha256").update(deploymentId).digest("hex").slice(0, 32);
  return `d-${digest}`;
}

/** Losslessly encodes an OpenMA workspaceId or sessionId into an OpenSandbox
 * metadata value (<= 63 chars, alphanumeric ends, `[A-Za-z0-9_.-]`). */
export function encodeMetadataLabel(value: string): string {
  if (value.length === 0) throw new Error("OpenSandbox metadata label value must not be empty");
  if (K8S_LABEL_VALUE.test(value) && !value.startsWith("b64.")) return value;
  const encoded = `b64.${Buffer.from(value, "utf8").toString("base64url")}.e`;
  if (encoded.length > 63) {
    throw new Error("OpenSandbox metadata label exceeds the 63-character Kubernetes label limit");
  }
  return encoded;
}

/** Reverses `encodeMetadataLabel`. */
export function decodeMetadataLabel(raw: string): string | null {
  if (raw.length === 0) return null;
  if (raw.startsWith("b64.") && raw.endsWith(".e")) {
    try {
      const decoded = Buffer.from(raw.slice(4, -2), "base64url").toString("utf8");
      return decoded.length > 0 ? decoded : null;
    } catch {
      return null;
    }
  }
  return raw;
}

export function encodeEnvironmentSnapshotRef(input: {
  deploymentTag: string;
  backend: OpenSandboxBackend;
  workspaceId: string;
  snapshotId: string;
}): string {
  return `v1:${input.deploymentTag}:${input.backend}:${encodeURIComponent(input.workspaceId)}:${encodeURIComponent(input.snapshotId)}`;
}

export function decodeEnvironmentSnapshotRef(ref: string): {
  deploymentTag: string;
  backend: OpenSandboxBackend;
  workspaceId: string;
  snapshotId: string;
} {
  const parts = ref.split(":");
  if (parts.length !== 5 || parts[0] !== "v1" || parts.some((part) => part.length === 0)) {
    throw new Error("Invalid OpenSandbox environment snapshot reference");
  }
  const backend = parts[2]!;
  if (!VALID_BACKENDS.has(backend)) {
    throw new Error("Invalid OpenSandbox environment snapshot backend");
  }
  let workspaceId: string;
  let snapshotId: string;
  try {
    workspaceId = decodeURIComponent(parts[3]!);
    snapshotId = decodeURIComponent(parts[4]!);
  } catch {
    throw new Error("Invalid OpenSandbox environment snapshot reference encoding");
  }
  if (!workspaceId || !snapshotId) {
    throw new Error("Invalid OpenSandbox environment snapshot reference");
  }
  return {
    deploymentTag: parts[1]!,
    backend: backend as OpenSandboxBackend,
    workspaceId,
    snapshotId,
  };
}

function isRetryableStatus(code: number | undefined): boolean {
  return code === 429 || code === 502 || code === 503 || code === 504;
}

function mapProviderError(operation: string, error: unknown, notFound: "gone" | "error" = "gone"): Error {
  if (
    error instanceof RetryableSandboxError
    || error instanceof SandboxGoneError
    || error instanceof SandboxAssemblyError
  ) {
    return error;
  }
  const code = statusCode(error);
  if (notFound === "gone" && code === 404) {
    return new SandboxGoneError(`OpenSandbox ${operation} failed (HTTP 404)`);
  }
  if (isRetryableStatus(code)) {
    return new RetryableSandboxError(
      `OpenSandbox ${operation} failed (HTTP ${code})`,
      DEFAULT_RETRY_AFTER_MS,
    );
  }
  if (error instanceof OpenSandboxError) return error;
  return providerError(operation, error);
}

function combineSignals(signal: AbortSignal, timeoutMs: number): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  return typeof AbortSignal.any === "function" ? AbortSignal.any([signal, timeout]) : signal;
}

function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export function createOpenSandboxV2Adapter(
  options: OpenSandboxV2AdapterOptions,
): SandboxAdapterPort<OpenSandbox> {
  if (!VALID_BACKENDS.has(options.backend)) {
    throw new SandboxAssemblyError("OpenSandbox v2 backend must be docker, kubernetes, or fast");
  }
  const deploymentId = options.deploymentId?.trim();
  if (!deploymentId) {
    throw new SandboxAssemblyError("OpenSandbox v2 deploymentId must be a non-empty string");
  }
  if (!Number.isSafeInteger(options.leaseMs) || options.leaseMs < 60_000) {
    throw new SandboxAssemblyError("OpenSandbox leaseMs must be an integer >= 60000 ms (60 seconds)");
  }
  const maxLifetimeMs = options.maxLifetimeMs ?? null;
  if (maxLifetimeMs !== null && (!Number.isSafeInteger(maxLifetimeMs) || maxLifetimeMs <= 0)) {
    throw new SandboxAssemblyError("OpenSandbox maxLifetimeMs must be a positive integer or null");
  }
  const egressMode: OpenSandboxEgressMode = options.egressMode ?? "gateway";
  if (!VALID_EGRESS_MODES.has(egressMode)) {
    throw new SandboxAssemblyError("OpenSandbox egressMode must be gateway or native");
  }
  const backend = options.backend;
  if (options.connection.runtime !== undefined && options.connection.runtime !== backend) {
    throw new SandboxAssemblyError(
      `OpenSandbox backend mismatch: connection.runtime=${options.connection.runtime} does not match backend=${backend}`,
    );
  }
  if (backend === "fast" && options.connection.volumes.length > 0) {
    throw new SandboxAssemblyError("OpenSandbox Fast backend does not support OPENSANDBOX_VOLUMES");
  }
  if (backend !== "fast" && options.connection.templateId !== undefined) {
    throw new SandboxAssemblyError("OPENSANDBOX_TEMPLATE_ID requires backend=fast");
  }
  if (backend === "kubernetes" && options.connection.suspendKind === "memory") {
    throw new SandboxAssemblyError("OpenSandbox Kubernetes backend does not retain memory/processes on pause");
  }
  if (egressMode === "native" && options.networkEnforcement === false) {
    throw new SandboxAssemblyError("OpenSandbox native Credential Vault requires networkEnforcement to be enabled");
  }

  const networkEnforcement = egressMode === "native" ? true : (options.networkEnforcement ?? true);
  const environmentSnapshotsEnabled = backend !== "fast" && (options.environmentSnapshots ?? true);
  const channels = [...(options.channels ?? [])];
  const deploymentTag = deploymentLabel(deploymentId);
  const timeoutSeconds = Math.ceil(options.leaseMs / 1000);
  const connection: OpenSandboxOptions = {
    ...options.connection,
    runtime: backend,
    timeoutSeconds,
    suspendKind: backend === "kubernetes"
      ? "filesystem"
      : options.connection.suspendKind,
  };
  const load = options.load ?? loadSdk;
  const nativeVault = egressMode === "native"
    ? createOpenSandboxNativeVaultController({ channels, networkEnforcement })
    : undefined;
  /** Tracks live runtimes opened by this adapter instance so release can revoke
   * native Credential Vaults before terminating when available. */
  const liveById = new Map<string, OpenSandbox>();

  const buildOwnershipMetadata = (labels: { workspaceId: string; sessionId: string }): Record<string, string> => ({
    [OPENSANDBOX_MANAGED_LABEL]: "true",
    [OPENSANDBOX_DEPLOYMENT_LABEL]: deploymentTag,
    [OPENSANDBOX_BACKEND_LABEL]: backend,
    [OPENSANDBOX_WORKSPACE_LABEL]: encodeMetadataLabel(labels.workspaceId),
    [OPENSANDBOX_SESSION_LABEL]: encodeMetadataLabel(labels.sessionId),
  });

  const handleOf = (runtime: OpenSandbox, labels: { workspaceId: string; sessionId: string }): SandboxHandle => ({
    provider: OPENSANDBOX_PROVIDER,
    runtimeId: runtime.id,
    metadata: {
      deploymentId,
      backend,
      workspaceId: labels.workspaceId,
      sessionId: labels.sessionId,
    },
  });

  const assertHandleOwnership = (
    handle: SandboxHandle,
    scope?: Pick<ResourceScope, "workspaceId" | "sessionId">,
  ): { workspaceId: string; sessionId: string } => {
    if (handle.provider !== OPENSANDBOX_PROVIDER || !handle.runtimeId) {
      throw new Error(`OpenSandbox adapter received an incompatible handle (provider=${handle.provider})`);
    }
    const meta = handle.metadata;
    if (meta === undefined || meta.deploymentId !== deploymentId) {
      throw new Error("OpenSandbox handle deploymentId does not match this deployment");
    }
    if (meta.backend !== backend) {
      throw new Error(`OpenSandbox handle backend (${String(meta.backend)}) does not match configured backend (${backend})`);
    }
    if (typeof meta.workspaceId !== "string" || meta.workspaceId.length === 0
      || typeof meta.sessionId !== "string" || meta.sessionId.length === 0) {
      throw new Error("OpenSandbox handle is missing workspaceId/sessionId ownership metadata");
    }
    if (scope !== undefined && (meta.workspaceId !== scope.workspaceId || meta.sessionId !== scope.sessionId)) {
      throw new Error("OpenSandbox handle ownership does not match the requested Session scope");
    }
    return { workspaceId: meta.workspaceId, sessionId: meta.sessionId };
  };

  const assertRefOwnership = (
    ref: ResumeRef,
    scope: Pick<ResourceScope, "workspaceId" | "sessionId">,
  ): { workspaceId: string; sessionId: string; sourceRuntimeId?: string } => {
    if (ref.provider !== OPENSANDBOX_PROVIDER || !ref.ref) {
      throw new Error(`OpenSandbox adapter received an incompatible resume ref (provider=${ref.provider})`);
    }
    const meta = ref.metadata;
    if (meta === undefined || meta.deploymentId !== deploymentId) {
      throw new Error("OpenSandbox resume ref deploymentId does not match this deployment");
    }
    if (meta.backend !== backend) {
      throw new Error(`OpenSandbox resume ref backend (${String(meta.backend)}) does not match configured backend (${backend})`);
    }
    if (meta.workspaceId !== scope.workspaceId || meta.sessionId !== scope.sessionId) {
      throw new Error("OpenSandbox resume ref ownership does not match the requested Session scope");
    }
    const sourceRuntimeId = typeof meta.sourceRuntimeId === "string" && meta.sourceRuntimeId.length > 0
      ? meta.sourceRuntimeId
      : undefined;
    return { workspaceId: scope.workspaceId, sessionId: scope.sessionId, ...(sourceRuntimeId ? { sourceRuntimeId } : {}) };
  };

  const assertServerInfoOwnership = (
    info: SandboxInfo,
    expected: { workspaceId: string; sessionId: string },
  ): void => {
    const meta = info.metadata ?? {};
    if (meta[OPENSANDBOX_MANAGED_LABEL] !== "true") {
      throw new Error("OpenSandbox remote sandbox is not managed by OpenMA");
    }
    if (meta[OPENSANDBOX_DEPLOYMENT_LABEL] !== deploymentTag) {
      throw new Error("OpenSandbox remote sandbox belongs to a different deployment");
    }
    if (meta[OPENSANDBOX_BACKEND_LABEL] !== backend) {
      throw new Error("OpenSandbox remote sandbox belongs to a different backend");
    }
    const actualWorkspace = decodeMetadataLabel(meta[OPENSANDBOX_WORKSPACE_LABEL] ?? "");
    const actualSession = decodeMetadataLabel(meta[OPENSANDBOX_SESSION_LABEL] ?? "");
    if (actualWorkspace !== expected.workspaceId || actualSession !== expected.sessionId) {
      throw new Error("OpenSandbox remote sandbox belongs to a different workspace or Session");
    }
  };

  const assertIdleWithinLimits = (plan: SandboxPlan): void => {
    if (plan.idleMs >= options.leaseMs) {
      throw new Error(`OpenSandbox leaseMs (${options.leaseMs}) must exceed plan idleMs (${plan.idleMs})`);
    }
    if (maxLifetimeMs !== null && plan.idleMs >= maxLifetimeMs) {
      throw new SandboxAssemblyError(
        `OpenSandbox maxLifetimeMs (${maxLifetimeMs}) must exceed plan idleMs (${plan.idleMs})`,
      );
    }
  };

  const initialNetworkPolicy = (plan: SandboxPlan): NetworkPolicy | undefined => {
    if (!networkEnforcement) return undefined;
    const rules = compileFirewall(
      egressMode === "native" && plan.egress !== null
        ? { ...plan.egress, substitutions: [] }
        : plan.egress,
      { gateway: { hosts: [] }, channels },
    );
    return openSandboxNetworkPolicy(rules, channels);
  };

  async function finalizeAllocation(
    client: SdkSandbox,
    labels: { workspaceId: string; sessionId: string },
    hasEgressSidecar: boolean,
    runSetup: boolean,
    signal: AbortSignal,
  ): Promise<Acquired<OpenSandbox>> {
    let runtime = new OpenSandbox(client, connection, undefined, hasEgressSidecar);
    try {
      signal.throwIfAborted();
      const workspaceRoot = await prepareWorkspace(client);
      await client.files.createDirectories([
        { path: "/mnt/session/outputs", mode: 755 },
        { path: "/mnt/memory", mode: 755 },
        { path: PLATFORM_ROOT, mode: 755 },
      ]);
      runtime = new OpenSandbox(client, connection, workspaceRoot, hasEgressSidecar);
      if (runSetup && options.setup !== undefined && options.setup.trim() !== "") {
        signal.throwIfAborted();
        const result = await runtime.execRaw(`set -eu\n${options.setup}`, { timeoutMs: 300_000 });
        if (result.exitCode !== 0) {
          throw new Error(`OpenSandbox setup failed (exit ${result.exitCode})`);
        }
      }
      signal.throwIfAborted();
      liveById.set(runtime.id, runtime);
      return { runtime, handle: handleOf(runtime, labels) };
    } catch (error) {
      await runtime.destroy().catch(() => undefined);
      liveById.delete(runtime.id);
      if (signal.aborted) throw signal.reason;
      if (error instanceof Error && (error.message.startsWith("Sandbox reported") || error.message.startsWith("OpenSandbox setup failed"))) {
        throw error;
      }
      throw mapProviderError("prepare", error, "error");
    }
  }

  async function createSandbox(
    plan: SandboxPlan,
    source: { kind: "image"; image: string } | { kind: "snapshot"; snapshotId: string; notFoundAsGone: boolean },
    signal: AbortSignal,
  ): Promise<Acquired<OpenSandbox> | "gone"> {
    signal.throwIfAborted();
    assertIdleWithinLimits(plan);
    const sdk = await load();
    signal.throwIfAborted();

    const metadata = buildOwnershipMetadata(plan.labels);
    const networkPolicy = initialNetworkPolicy(plan);
    const useCredentialProxy = egressMode === "native" && backend !== "fast";
    const hasEgressSidecar = backend !== "fast" && (networkPolicy !== undefined || useCredentialProxy);
    const combinedSignal = combineSignals(signal, connection.readyTimeoutMs);

    let client: SdkSandbox;
    try {
      const common = {
        connectionConfig: configuration(sdk, connection),
        timeoutSeconds,
        metadata,
        ...(networkPolicy === undefined ? {} : { networkPolicy }),
        readyTimeoutSeconds: connection.readyTimeoutMs / 1000,
        signal: combinedSignal,
      };
      if (source.kind === "image" && backend === "fast") {
        if (!connection.templateId) {
          throw new SandboxAssemblyError("OPENSANDBOX_RUNTIME=fast requires OPENSANDBOX_TEMPLATE_ID for creation");
        }
        if (source.image !== connection.templateId) {
          throw new SandboxAssemblyError(
            "OPENSANDBOX_RUNTIME=fast creates from OPENSANDBOX_TEMPLATE_ID only and cannot honour a different container image",
          );
        }
        client = await sdk.Sandbox.createFromTemplate({
          ...common,
          templateId: connection.templateId,
        });
      } else {
        client = await sdk.Sandbox.create({
          ...common,
          ...(source.kind === "image" ? { image: source.image } : { snapshotId: source.snapshotId }),
          ...(useCredentialProxy ? { credentialProxy: { enabled: true } } : {}),
          resource: backend === "fast" ? {} : { cpu: connection.cpu, memory: connection.memory },
          ...(connection.volumes.length > 0 ? { volumes: connection.volumes } : {}),
          entrypoint: ["tail", "-f", "/dev/null"],
        });
      }
    } catch (error) {
      if (signal.aborted) throw signal.reason;
      if (source.kind === "snapshot" && source.notFoundAsGone && statusCode(error) === 404) {
        return "gone";
      }
      throw mapProviderError(source.kind === "image" ? "create" : "restore", error, "error");
    }

    return finalizeAllocation(client, plan.labels, hasEgressSidecar, source.kind === "image", signal);
  }

  async function attachHandle(
    handle: SandboxHandle,
    scope: ResourceScope,
    signal: AbortSignal,
  ): Promise<Acquired<OpenSandbox> | "gone"> {
    const owned = assertHandleOwnership(handle, scope);
    signal.throwIfAborted();
    const sdk = await load();
    const manager = sdk.SandboxManager.create({ connectionConfig: configuration(sdk, connection) });
    let info: SandboxInfo;
    try {
      info = await manager.getSandboxInfo(handle.runtimeId);
    } catch (error) {
      if (statusCode(error) === 404) return "gone";
      throw mapProviderError("attach", error, "error");
    } finally {
      await manager.close().catch(() => undefined);
    }

    const state = info.status.state.toLowerCase();
    if (STOPPED_STATES.has(state)) return "gone";
    assertServerInfoOwnership(info, owned);

    signal.throwIfAborted();
    if (state === "paused" && backend === "fast") {
      // Fast Sandbox renewal changes CR generation and can briefly revoke route
      // readiness; renew BEFORE SDK resume so waitUntilReady covers both.
      const renewManager = sdk.SandboxManager.create({ connectionConfig: configuration(sdk, connection) });
      try {
        await renewManager.renewSandbox(handle.runtimeId, timeoutSeconds);
      } catch (error) {
        if (statusCode(error) === 404) return "gone";
        throw mapProviderError("attach", error, "error");
      } finally {
        await renewManager.close().catch(() => undefined);
      }
    }

    let client: SdkSandbox | undefined;
    try {
      const connect = {
        sandboxId: handle.runtimeId,
        connectionConfig: configuration(sdk, connection),
        readyTimeoutSeconds: connection.readyTimeoutMs / 1000,
        signal: combineSignals(signal, connection.readyTimeoutMs),
      };
      client = state === "paused"
        ? await sdk.Sandbox.resume(connect)
        : await sdk.Sandbox.connect(connect);
      if (state === "paused" && backend !== "fast") {
        await client.renew(timeoutSeconds);
      }
      const workspaceRoot = await prepareWorkspace(client);
      const hasEgressSidecar = backend !== "fast" && networkEnforcement;
      const runtime = new OpenSandbox(client, connection, workspaceRoot, hasEgressSidecar);
      liveById.set(runtime.id, runtime);
      return { runtime, handle: handleOf(runtime, owned) };
    } catch (error) {
      await client?.close().catch(() => undefined);
      if (signal.aborted) throw signal.reason;
      if (statusCode(error) === 404) return "gone";
      if (error instanceof Error && error.message.startsWith("Sandbox reported")) throw error;
      throw mapProviderError("attach", error, "error");
    }
  }

  async function takeReadySnapshot(input: {
    runtime: OpenSandbox;
    name?: string;
    reattachVaultAfter: boolean;
    signal: AbortSignal;
  }): Promise<SnapshotInfo> {
    input.signal.throwIfAborted();
    const sdk = await load();
    const manager = sdk.SandboxManager.create({ connectionConfig: configuration(sdk, connection) });
    let resumeDuplex: (() => Promise<void>) | undefined;
    let restoreVault: (() => Promise<void>) | undefined;
    let operationFailure: unknown;
    let restoreFailure: unknown;
    let closeFailure: unknown;
    let createdSnapshotId: string | undefined;
    let readySnapshot: SnapshotInfo | undefined;

    try {
      if (nativeVault !== undefined) {
        restoreVault = await nativeVault.revokeBeforeSnapshot(input.runtime, {
          reattachAfter: input.reattachVaultAfter,
          signal: input.signal,
        });
      }
      input.signal.throwIfAborted();
      // Preserve #566: detach live duplex relays before snapshot pause and reconnect after.
      resumeDuplex = await input.runtime.suspendActiveDuplexProcesses();
      let snapshot = await manager
        .createSnapshot(input.runtime.id, input.name === undefined ? {} : { name: input.name })
        .catch((error: unknown) => {
          throw mapProviderError("snapshot", error);
        });
      createdSnapshotId = snapshot.id;
      const deadline = Date.now() + connection.snapshotTimeoutMs;
      while (snapshot.status.state !== "Ready") {
        if (snapshot.status.state === "Failed") {
          throw new Error("OpenSandbox snapshot failed");
        }
        if (input.signal.aborted) {
          await manager.deleteSnapshot(snapshot.id).catch(() => undefined);
          throw input.signal.reason;
        }
        const remaining = deadline - Date.now();
        if (remaining <= 0) {
          await manager.deleteSnapshot(snapshot.id).catch(() => undefined);
          throw new Error("OpenSandbox snapshot did not become ready in time");
        }
        await sleepAbortable(Math.min(connection.snapshotPollMs, remaining), input.signal).catch(async (abortError) => {
          await manager.deleteSnapshot(snapshot.id).catch(() => undefined);
          throw abortError;
        });
        snapshot = await manager.getSnapshot(snapshot.id).catch((error: unknown) => {
          throw mapProviderError("snapshot", error);
        });
      }
      if (backend === "fast") {
        // Fast Sandbox artifacts can report Ready before the source route has recovered.
        await input.runtime.waitUntilReady(input.signal).catch((error: unknown) => {
          throw mapProviderError("snapshot readiness", error);
        });
      }
      readySnapshot = snapshot;
    } catch (error) {
      if (createdSnapshotId !== undefined && readySnapshot === undefined && input.signal.aborted) {
        await manager.deleteSnapshot(createdSnapshotId).catch(() => undefined);
      }
      operationFailure = error;
    } finally {
      if (resumeDuplex !== undefined) {
        try { await resumeDuplex(); }
        catch (error) { restoreFailure ??= error; }
      }
      if (restoreVault !== undefined && !input.signal.aborted) {
        try { await restoreVault(); }
        catch (error) { restoreFailure ??= error; }
      }
      try { await manager.close(); }
      catch (error) { closeFailure = error; }
    }

    if (operationFailure !== undefined) throw operationFailure;
    if (restoreFailure !== undefined) throw restoreFailure;
    if (closeFailure !== undefined) throw closeFailure;
    return readySnapshot!;
  }

  async function verifyReadySnapshot(
    snapshotId: string,
    mode: "environment" | "session",
  ): Promise<"ready" | "gone"> {
    const sdk = await load();
    const manager = sdk.SandboxManager.create({ connectionConfig: configuration(sdk, connection) });
    let info: SnapshotInfo;
    try {
      info = await manager.getSnapshot(snapshotId);
    } catch (error) {
      if (statusCode(error) === 404) return "gone";
      throw mapProviderError("snapshot lookup", error, "error");
    } finally {
      await manager.close().catch(() => undefined);
    }
    if (info.status.state !== "Ready") {
      if (mode === "environment") return "gone";
      if (info.status.state === "Creating") {
        throw new RetryableSandboxError(
          "OpenSandbox snapshot is not Ready yet (state Creating)",
          DEFAULT_RETRY_AFTER_MS,
        );
      }
      throw new Error(`OpenSandbox snapshot is not Ready (state ${info.status.state})`);
    }
    return "ready";
  }

  const lifecycle: SandboxLifecyclePort<OpenSandbox> = {
    handle: "changes",
    maxLifetimeMs,

    async acquire(input) {
      input.signal.throwIfAborted();
      if ("environmentSnapshot" in input.plan.from) {
        const ref = input.plan.from.environmentSnapshot;
        if (ref.adapter !== OPENSANDBOX_PROVIDER) {
          throw new Error(`OpenSandbox adapter received an environment snapshot of adapter ${ref.adapter}`);
        }
        if (!environmentSnapshotsEnabled) {
          throw new Error(`OpenSandbox ${backend} backend does not support environment snapshots`);
        }
        const decoded = decodeEnvironmentSnapshotRef(ref.ref);
        if (decoded.deploymentTag !== deploymentTag) {
          throw new Error("OpenSandbox environment snapshot belongs to a different deployment");
        }
        if (decoded.backend !== backend) {
          throw new Error(`OpenSandbox environment snapshot backend (${decoded.backend}) does not match configured backend (${backend})`);
        }
        if (decoded.workspaceId !== input.scope.workspaceId) {
          throw new Error("OpenSandbox environment snapshot belongs to a different workspace");
        }
        const readiness = await verifyReadySnapshot(decoded.snapshotId, "environment");
        if (readiness === "gone") return "gone";
        return createSandbox(
          input.plan,
          { kind: "snapshot", snapshotId: decoded.snapshotId, notFoundAsGone: true },
          input.signal,
        );
      }
      return createSandbox(input.plan, { kind: "image", image: input.plan.from.image }, input.signal);
    },

    attach(input) {
      return attachHandle(input.handle, input.scope, input.signal);
    },

    async keepAlive(input) {
      assertHandleOwnership(input.handle);
      try {
        await input.runtime.renewLease({ ttlMs: input.ttlMs ?? options.leaseMs });
        return "alive";
      } catch (error) {
        if (statusCode(error) === 404 || (error instanceof Error && error.message.includes("destroyed"))) {
          return "gone";
        }
        throw mapProviderError("keepAlive", error);
      }
    },

    async checkpoint(input): Promise<ResumeRef> {
      const owned = assertHandleOwnership(input.handle, input.scope);
      if (input.handle.runtimeId !== input.runtime.id) {
        throw new Error("OpenSandbox checkpoint handle does not match the live runtime");
      }
      const snapshot = await takeReadySnapshot({
        runtime: input.runtime,
        reattachVaultAfter: true,
        signal: input.signal,
      });
      return {
        provider: OPENSANDBOX_PROVIDER,
        ref: snapshot.id,
        kind: "snapshot",
        metadata: {
          deploymentId,
          backend,
          workspaceId: owned.workspaceId,
          sessionId: owned.sessionId,
          sourceRuntimeId: input.runtime.id,
          snapshotState: "Ready",
        },
      };
    },

    async pause(input): Promise<ResumeRef> {
      const owned = assertHandleOwnership(input.handle, input.scope);
      if (input.handle.runtimeId !== input.runtime.id) {
        throw new Error("OpenSandbox pause handle does not match the live runtime");
      }
      input.signal.throwIfAborted();
      if (nativeVault !== undefined) {
        await nativeVault.revokeForTeardown(input.runtime);
      }
      try {
        await input.runtime.pauseRuntime(input.signal);
      } catch (error) {
        if (input.signal.aborted) throw input.signal.reason;
        throw mapProviderError("pause", error);
      }
      return {
        provider: OPENSANDBOX_PROVIDER,
        ref: input.handle.runtimeId,
        kind: "self",
        metadata: {
          deploymentId,
          backend,
          workspaceId: owned.workspaceId,
          sessionId: owned.sessionId,
          retainsProcesses: backend === "docker" || backend === "fast",
        },
      };
    },

    async resume(input) {
      const owned = assertRefOwnership(input.ref, input.scope);
      input.signal.throwIfAborted();
      if (input.ref.kind === "self") {
        return attachHandle(
          {
            provider: OPENSANDBOX_PROVIDER,
            runtimeId: input.ref.ref,
            metadata: {
              deploymentId,
              backend,
              workspaceId: owned.workspaceId,
              sessionId: owned.sessionId,
            },
          },
          input.scope,
          input.signal,
        );
      }
      // Snapshot restore: verify Ready state first, then boot a new sandbox
      // (guaranteed changed handle relative to the snapshotted runtime).
      const readiness = await verifyReadySnapshot(input.ref.ref, "session");
      if (readiness === "gone") return "gone";
      const restored = await createSandbox(
        input.plan,
        { kind: "snapshot", snapshotId: input.ref.ref, notFoundAsGone: true },
        input.signal,
      );
      if (restored !== "gone" && owned.sourceRuntimeId !== undefined && restored.handle.runtimeId === owned.sourceRuntimeId) {
        await restored.runtime.destroy().catch(() => undefined);
        throw new Error("OpenSandbox snapshot restore unexpectedly returned the source runtime handle");
      }
      return restored;
    },

    async release(input) {
      const owned = assertHandleOwnership(input.handle, input.scope);
      const tracked = liveById.get(input.handle.runtimeId);
      if (tracked !== undefined && nativeVault !== undefined) {
        await nativeVault.revokeForTeardown(tracked).catch(() => undefined);
      }
      const sdk = await load();
      const manager = sdk.SandboxManager.create({ connectionConfig: configuration(sdk, connection) });
      try {
        let info: SandboxInfo;
        try {
          info = await manager.getSandboxInfo(input.handle.runtimeId);
        } catch (error) {
          if (statusCode(error) === 404) return;
          throw mapProviderError("release", error, "error");
        }
        assertServerInfoOwnership(info, owned);
        const state = info.status.state.toLowerCase();
        if (state === "deleted" || state === "terminated") return;
        try {
          await manager.killSandbox(input.handle.runtimeId);
        } catch (error) {
          if (statusCode(error) !== 404) throw mapProviderError("release", error, "error");
        }
      } finally {
        liveById.delete(input.handle.runtimeId);
        if (tracked !== undefined) {
          await tracked.closeClient().catch(() => undefined);
        }
        await manager.close().catch(() => undefined);
      }
    },

    async discard(input) {
      assertRefOwnership(input.ref, input.scope);
      if (input.ref.kind === "self") return;
      const sdk = await load();
      const manager = sdk.SandboxManager.create({ connectionConfig: configuration(sdk, connection) });
      try {
        await manager.deleteSnapshot(input.ref.ref);
      } catch (error) {
        if (statusCode(error) !== 404) throw mapProviderError("discard", error, "error");
      } finally {
        await manager.close().catch(() => undefined);
      }
    },

    ...(environmentSnapshotsEnabled
      ? {
          async snapshotEnvironment(input): Promise<EnvironmentSnapshotRef> {
            const owned = assertHandleOwnership(input.handle);
            if (input.handle.runtimeId !== input.runtime.id) {
              throw new Error("OpenSandbox snapshotEnvironment handle does not match the live runtime");
            }
            const workspaceHash = createHash("sha256").update(owned.workspaceId).digest("hex").slice(0, 12);
            const snapshot = await takeReadySnapshot({
              runtime: input.runtime,
              name: `oma-env-${workspaceHash}-${input.handle.runtimeId.slice(0, 20)}`,
              reattachVaultAfter: false,
              signal: input.signal,
            });
            return {
              adapter: OPENSANDBOX_PROVIDER,
              ref: encodeEnvironmentSnapshotRef({
                deploymentTag,
                backend,
                workspaceId: owned.workspaceId,
                snapshotId: snapshot.id,
              }),
            };
          },

          async deleteEnvironmentSnapshot(input): Promise<void> {
            if (input.ref.adapter !== OPENSANDBOX_PROVIDER) {
              throw new Error(`OpenSandbox adapter received an environment snapshot of adapter ${input.ref.adapter}`);
            }
            const decoded = decodeEnvironmentSnapshotRef(input.ref.ref);
            if (decoded.deploymentTag !== deploymentTag) {
              throw new Error("OpenSandbox environment snapshot belongs to a different deployment");
            }
            if (decoded.backend !== backend) {
              throw new Error(
                `OpenSandbox environment snapshot backend (${decoded.backend}) does not match configured backend (${backend})`,
              );
            }
            const sdk = await load();
            const manager = sdk.SandboxManager.create({ connectionConfig: configuration(sdk, connection) });
            try {
              await manager.deleteSnapshot(decoded.snapshotId);
            } catch (error) {
              if (statusCode(error) !== 404) throw mapProviderError("deleteEnvironmentSnapshot", error, "error");
            } finally {
              await manager.close().catch(() => undefined);
            }
          },
        }
      : {}),

    async list(input) {
      input.signal.throwIfAborted();
      const sdk = await load();
      const manager = sdk.SandboxManager.create({ connectionConfig: configuration(sdk, connection) });
      const filterMetadata: Record<string, string> = {
        [OPENSANDBOX_MANAGED_LABEL]: "true",
        [OPENSANDBOX_DEPLOYMENT_LABEL]: deploymentTag,
        [OPENSANDBOX_BACKEND_LABEL]: backend,
      };
      if (input.labels.workspaceId !== undefined) {
        filterMetadata[OPENSANDBOX_WORKSPACE_LABEL] = encodeMetadataLabel(input.labels.workspaceId);
      }
      if (input.labels.sessionId !== undefined) {
        filterMetadata[OPENSANDBOX_SESSION_LABEL] = encodeMetadataLabel(input.labels.sessionId);
      }
      const found: Awaited<ReturnType<SandboxLifecyclePort<OpenSandbox>["list"]>> = [];
      let page = 1;
      try {
        while (true) {
          input.signal.throwIfAborted();
          const response = await manager
            .listSandboxInfos({ metadata: filterMetadata, page, pageSize: 100 })
            .catch((error: unknown) => {
              throw mapProviderError("list", error, "error");
            });
          for (const item of response.items) {
            const state = item.status.state.toLowerCase();
            if (LIST_SKIP_STATES.has(state)) continue;
            const meta = item.metadata ?? {};
            if (meta[OPENSANDBOX_MANAGED_LABEL] !== "true") continue;
            if (meta[OPENSANDBOX_DEPLOYMENT_LABEL] !== deploymentTag) continue;
            if (meta[OPENSANDBOX_BACKEND_LABEL] !== backend) continue;
            const workspaceId = decodeMetadataLabel(meta[OPENSANDBOX_WORKSPACE_LABEL] ?? "");
            const sessionId = decodeMetadataLabel(meta[OPENSANDBOX_SESSION_LABEL] ?? "");
            if (!workspaceId || !sessionId) continue;
            if (input.labels.workspaceId !== undefined && workspaceId !== input.labels.workspaceId) continue;
            if (input.labels.sessionId !== undefined && sessionId !== input.labels.sessionId) continue;
            const createdAt = item.createdAt instanceof Date
              ? item.createdAt.toISOString()
              : new Date(item.createdAt ?? Date.now()).toISOString();
            found.push({
              handle: {
                provider: OPENSANDBOX_PROVIDER,
                runtimeId: item.id,
                metadata: { deploymentId, backend, workspaceId, sessionId },
              },
              labels: { workspaceId, sessionId },
              createdAt,
            });
          }
          if (!response.pagination?.hasNextPage) break;
          page += 1;
        }
      } finally {
        await manager.close().catch(() => undefined);
      }
      return found;
    },
  };

  const vendor: SandboxVendorPort<OpenSandbox> = {
    sandboxIdentity: (runtime) => runtime.id,
    async exec(runtime, cmd, opts) {
      try {
        return await runtime.execRaw(cmd, opts);
      } catch (error) {
        throw mapProviderError("exec", error);
      }
    },
    async readFile(runtime, path) {
      try {
        return await runtime.readFileBytes(path);
      } catch (error) {
        if (statusCode(error) === 404) {
          // A missing file and a missing sandbox both surface HTTP 404; check
          // the lifecycle API to distinguish file-not-found from sandbox-gone.
          const currentStatus = await runtime.status().catch(() => "unknown");
          if (currentStatus === "stopped") {
            throw new SandboxGoneError("OpenSandbox sandbox disappeared (HTTP 404)");
          }
          return null;
        }
        throw mapProviderError("readFile", error);
      }
    },
    async writeFile(runtime, path, bytes) {
      try {
        await runtime.writeFileBytes(path, bytes);
      } catch (error) {
        throw mapProviderError("writeFile", error);
      }
    },
    setEnv(runtime, env) {
      return runtime.setEnvVars(env);
    },
    ...(networkEnforcement
      ? {
          applyFirewall: (runtime, rules) => applyOpenSandboxFirewall(runtime, rules, channels),
        }
      : {}),
    asSandboxPort: (runtime) => runtime,
  };

  return {
    name: OPENSANDBOX_PROVIDER,
    lifecycle,
    vendor,
    ...(nativeVault === undefined
      ? {}
      : {
          native: {
            egress: nativeVault.egressFactory(),
          },
        }),
  };
}
