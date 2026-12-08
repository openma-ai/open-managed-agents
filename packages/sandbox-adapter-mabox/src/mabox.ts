// OpenMA SandboxPort / SandboxRuntimePort / SandboxProviderPort backed by
// mabox's HTTP control plane (local `mabox dev` or remote `mabox-control-server`).
//
// Driver dependency: zero — speaks mabox's JSON + binary HTTP API directly over
// globalThis.fetch. Provider credentials stay in the control-plane connection
// config and are never injected into the guest sandbox environment.
import { createHash, randomBytes } from "node:crypto";
import { Buffer } from "node:buffer";
import type {
  FullHarnessSandboxPort,
  ProcessHandle,
  SandboxCheckpointHandle,
  SandboxCheckpointKind,
  SandboxDuplexProcess,
  SandboxDuplexProcessSpec,
  SandboxFactory,
  SandboxFactoryContext,
  SandboxFactoryEnv,
  SandboxManagedProcessHandle,
  SandboxManagedProcessSpec,
  SandboxProviderPort,
  SandboxRuntimeCapabilities,
  SandboxRuntimeHandle,
  SandboxRuntimeStatus,
} from "@open-managed-agents/sandbox";
import { DEFAULT_WORKSPACE_ROOT, PLATFORM_ROOT, workspaceRootFromProbe } from "@open-managed-agents/sandbox";
import {
  resolveLocalVsockSocket,
  spawnEdgeWsDuplexProcess,
  spawnVsockDuplexProcess,
} from "./stdio";

const textDecoder = new TextDecoder();

/** Default guest loopback port for OMA's local egress relay.
 *  mabox-guest-agent listens on 127.0.0.1:8118 for its own vsock egress proxy,
 *  so OMA's standard 18080 port does not collide with it. */
export const DEFAULT_MABOX_EGRESS_RELAY_PORT = 18080;

export type MaboxNetworkAction = "Allow" | "Deny";
export type MaboxNetworkMode = "airgapped" | "tap";

export interface MaboxNetworkPolicyWire {
  default_ingress: MaboxNetworkAction;
  default_egress: MaboxNetworkAction;
  rules: [];
  allowed_hosts?: string[];
  blocked_hosts?: string[];
  allow_private_ips?: boolean;
  mode?: MaboxNetworkMode;
}

export interface MaboxOptions {
  endpoint: string;
  edgeEndpoint?: string;
  stateDir?: string;
  vsockSocket?: string;
  token?: string;
  tenant: string;
  imageRef: string;
  profile?: string;
  template?: string;
  pool?: string;
  nodeId?: string;
  vcpuCount: number;
  memoryMib: number;
  diskSizeMib?: number;
  leaseTtlMs: number;
  hardTtlMs?: number;
  renewalWindowMs: number;
  readyTimeoutMs: number;
  defaultTimeoutMs: number;
  waitMs: number;
  egressRelayPort: number;
  /** Optional explicit upstream HTTP proxy for OMA's in-sandbox egress relay.
   *  `undefined` = auto-detect from guest HTTPS_PROXY (e.g. mabox's 127.0.0.1:8118);
   *  `null` = explicitly disabled (`MABOX_UPSTREAM_PROXY=none`). */
  upstreamProxy?: string | null;
  suspendKind: SandboxCheckpointKind;
  network?: MaboxNetworkPolicyWire;
}

export interface MaboxSandboxRecord {
  tenant: string;
  sandbox: string;
  image_ref: string;
  desired: string;
  observed: string;
  runtime_generation?: number;
  fence_token?: number;
  assigned_node: string | null;
  checkpoint?: { source_sandbox?: string | null; checkpoint_id: string } | null;
  revision: number;
  last_activity_unix_ms?: number;
  policy?: {
    labels?: Record<string, string>;
    network?: MaboxNetworkPolicyWire;
    [key: string]: unknown;
  };
}

interface MaboxOperationResponse {
  operation_id: string;
  replayed?: boolean;
  sandbox: MaboxSandboxRecord;
}

interface MaboxOperationStatusResponse {
  operation: {
    id?: string;
    phase: string;
    error?: string | null;
  };
}

interface MaboxExecResultWire {
  stdout: number[];
  stderr: number[];
  exit_code: number;
  error?: string | null;
}

interface MaboxExecResponse {
  operation_id: string;
  sandbox?: MaboxSandboxRecord;
  phase?: string;
  error?: string | null;
  result?: MaboxExecResultWire | null;
}

interface MaboxNodeSummary {
  id: string;
  available_cpu: number;
  available_memory_mib: number;
  schedulable: boolean;
}

export class MaboxApiError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(`Mabox HTTP ${status}: ${message}`);
    this.name = "MaboxApiError";
    this.status = status;
  }
}

function nonEmpty(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function positiveInt(value: string | undefined, fallback: number, name: string, min = 1): number {
  const raw = nonEmpty(value);
  if (raw === undefined) return fallback;
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed < min) {
    throw new Error(`${name} must be an integer >= ${min}`);
  }
  return parsed;
}

function optionalPositiveInt(value: string | undefined, name: string, min = 1): number | undefined {
  const raw = nonEmpty(value);
  if (raw === undefined) return undefined;
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed < min) {
    throw new Error(`${name} must be an integer >= ${min}`);
  }
  return parsed;
}

function parsePort(value: string | undefined, fallback: number, name: string): number {
  const raw = nonEmpty(value);
  if (raw === undefined) return fallback;
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > 65535) {
    throw new Error(`${name} must be an integer between 1 and 65535`);
  }
  return parsed;
}

function parseOptionalBool(value: string | undefined, name: string): boolean | undefined {
  const raw = nonEmpty(value)?.toLowerCase();
  if (raw === undefined) return undefined;
  if (raw === "1" || raw === "true" || raw === "yes") return true;
  if (raw === "0" || raw === "false" || raw === "no") return false;
  throw new Error(`${name} must be true/false or 1/0`);
}

function parseCsv(value: string | undefined): string[] {
  const raw = nonEmpty(value);
  if (raw === undefined) return [];
  return raw.split(",").map((item) => item.trim()).filter(Boolean);
}

function parseEndpoint(raw: string | undefined): string {
  const value = nonEmpty(raw) ?? "http://127.0.0.1:8080";
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error("MABOX_ENDPOINT must be a valid http:// or https:// URL");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("MABOX_ENDPOINT must use http:// or https://");
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new Error("MABOX_ENDPOINT must not include credentials, query or fragment");
  }
  return url.href.replace(/\/+$/u, "");
}

function networkPolicyFromEnvironment(env: SandboxFactoryEnv): MaboxNetworkPolicyWire | undefined {
  const rawEgress = nonEmpty(env.MABOX_NETWORK_EGRESS)?.toLowerCase();
  if (rawEgress !== undefined && rawEgress !== "allow" && rawEgress !== "deny") {
    throw new Error("MABOX_NETWORK_EGRESS must be allow or deny");
  }
  const rawMode = nonEmpty(env.MABOX_NETWORK_MODE)?.toLowerCase();
  if (rawMode !== undefined && rawMode !== "airgapped" && rawMode !== "tap") {
    throw new Error("MABOX_NETWORK_MODE must be airgapped or tap");
  }
  const allowedHosts = parseCsv(env.MABOX_ALLOWED_HOSTS);
  const blockedHosts = parseCsv(env.MABOX_BLOCKED_HOSTS);
  const allowPrivateIps = parseOptionalBool(env.MABOX_ALLOW_PRIVATE_IPS, "MABOX_ALLOW_PRIVATE_IPS");

  if (
    rawEgress === undefined
    && rawMode === undefined
    && allowedHosts.length === 0
    && blockedHosts.length === 0
    && allowPrivateIps === undefined
  ) {
    return undefined;
  }

  const defaultEgress: MaboxNetworkAction =
    rawEgress === "deny" || (rawEgress === undefined && allowedHosts.length > 0)
      ? "Deny"
      : "Allow";

  return {
    default_ingress: "Deny",
    default_egress: defaultEgress,
    rules: [],
    ...(allowedHosts.length > 0 ? { allowed_hosts: allowedHosts } : {}),
    ...(blockedHosts.length > 0 ? { blocked_hosts: blockedHosts } : {}),
    ...(allowPrivateIps !== undefined ? { allow_private_ips: allowPrivateIps } : {}),
    ...(rawMode !== undefined ? { mode: rawMode as MaboxNetworkMode } : {}),
  };
}

function parseUpstreamProxy(raw: string | undefined): string | null | undefined {
  const value = nonEmpty(raw);
  if (value === undefined) return undefined;
  const lower = value.toLowerCase();
  if (lower === "none" || lower === "off" || lower === "false") return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error("MABOX_UPSTREAM_PROXY must be an http:// URL or 'none'");
  }
  if (url.protocol !== "http:" || !url.hostname) {
    throw new Error("MABOX_UPSTREAM_PROXY must use http://");
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new Error("MABOX_UPSTREAM_PROXY must not include credentials, query or fragment");
  }
  return url.href.replace(/\/+$/u, "");
}

function parseOptionalHttpEndpoint(raw: string | undefined, name: string): string | undefined {
  const value = nonEmpty(raw);
  if (value === undefined) return undefined;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`${name} must be a valid http:// or https:// URL`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error(`${name} must use http:// or https://`);
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new Error(`${name} must not include credentials, query or fragment`);
  }
  return url.href.replace(/\/+$/u, "");
}

export function optionsFromEnvironment(env: SandboxFactoryEnv): MaboxOptions {
  const rawSuspendKind = nonEmpty(env.MABOX_SUSPEND_KIND)?.toLowerCase();
  if (rawSuspendKind !== undefined && rawSuspendKind !== "memory" && rawSuspendKind !== "filesystem") {
    throw new Error("MABOX_SUSPEND_KIND must be memory or filesystem");
  }
  return {
    endpoint: parseEndpoint(env.MABOX_ENDPOINT),
    edgeEndpoint: parseOptionalHttpEndpoint(env.MABOX_EDGE_ENDPOINT, "MABOX_EDGE_ENDPOINT"),
    stateDir: nonEmpty(env.MABOX_STATE_DIR),
    vsockSocket: nonEmpty(env.MABOX_VSOCK_SOCKET),
    token: nonEmpty(env.MABOX_CONTROL_API_TOKEN) ?? nonEmpty(env.MABOX_API_KEY),
    tenant: nonEmpty(env.MABOX_TENANT) ?? "default",
    imageRef: nonEmpty(env.MABOX_IMAGE_REF) ?? nonEmpty(env.SANDBOX_IMAGE) ?? "/rootfs.ext4",
    profile: nonEmpty(env.MABOX_PROFILE),
    template: nonEmpty(env.MABOX_TEMPLATE),
    pool: nonEmpty(env.MABOX_POOL),
    nodeId: nonEmpty(env.MABOX_NODE_ID),
    vcpuCount: positiveInt(env.MABOX_VCPU_COUNT, 1, "MABOX_VCPU_COUNT"),
    memoryMib: positiveInt(env.MABOX_MEMORY_MIB, 512, "MABOX_MEMORY_MIB", 64),
    diskSizeMib: optionalPositiveInt(env.MABOX_DISK_SIZE_MIB, "MABOX_DISK_SIZE_MIB", 64),
    leaseTtlMs: positiveInt(env.MABOX_LEASE_TTL_MS, 1_800_000, "MABOX_LEASE_TTL_MS", 1_000),
    hardTtlMs: optionalPositiveInt(env.MABOX_HARD_TTL_MS, "MABOX_HARD_TTL_MS", 1_000),
    renewalWindowMs: positiveInt(env.MABOX_RENEWAL_WINDOW_MS, 30_000, "MABOX_RENEWAL_WINDOW_MS", 1_000),
    readyTimeoutMs: positiveInt(env.MABOX_READY_TIMEOUT_MS, 60_000, "MABOX_READY_TIMEOUT_MS", 1_000),
    defaultTimeoutMs: positiveInt(env.MABOX_DEFAULT_TIMEOUT_MS, 120_000, "MABOX_DEFAULT_TIMEOUT_MS", 1_000),
    waitMs: positiveInt(env.MABOX_WAIT_MS, 25_000, "MABOX_WAIT_MS", 100),
    egressRelayPort: parsePort(env.MABOX_EGRESS_RELAY_PORT, DEFAULT_MABOX_EGRESS_RELAY_PORT, "MABOX_EGRESS_RELAY_PORT"),
    upstreamProxy: parseUpstreamProxy(env.MABOX_UPSTREAM_PROXY),
    suspendKind: (rawSuspendKind as SandboxCheckpointKind | undefined) ?? "memory",
    network: networkPolicyFromEnvironment(env),
  };
}

function randomId(prefix: string): string {
  return `${prefix}-${randomBytes(6).toString("hex")}`;
}

function sanitizeIdentifier(raw: string, fallbackPrefix: string, maxLen = 48): string {
  const cleaned = raw
    .toLowerCase()
    .replace(/[^a-z0-9-]+/gu, "-")
    .replace(/^-+|-+$/gu, "")
    .slice(0, maxLen);
  return cleaned.length > 0 ? cleaned : randomId(fallbackPrefix);
}

/** Stable, provider-safe label map for sandbox observability. */
export function sessionLabels(ctx: Pick<SandboxFactoryContext, "sessionId" | "allocationId">): Record<string, string> {
  const labels: Record<string, string> = {};
  const session = ctx.sessionId
    .replace(/[^A-Za-z0-9_.-]/gu, "-")
    .slice(0, 63)
    .replace(/^[^A-Za-z0-9]+|[^A-Za-z0-9]+$/gu, "");
  if (session.length > 0) labels["oma-session-id"] = session;
  if (ctx.allocationId) {
    const alloc = ctx.allocationId
      .replace(/[^A-Za-z0-9_.-]/gu, "-")
      .slice(0, 63)
      .replace(/^[^A-Za-z0-9]+|[^A-Za-z0-9]+$/gu, "");
    if (alloc.length > 0) labels["oma-allocation-id"] = alloc;
  }
  return labels;
}

function buildSandboxId(prefix: string, ctx: Pick<SandboxFactoryContext, "workspaceId" | "environmentId" | "sessionId" | "allocationId">): string {
  const salt = randomBytes(4).toString("hex");
  const digest = createHash("sha256")
    .update(JSON.stringify([ctx.workspaceId ?? "", ctx.environmentId ?? "", ctx.sessionId, ctx.allocationId ?? ""]))
    .digest("hex")
    .slice(0, 12);
  return `${prefix}-${digest}-${salt}`;
}

function sanitizeErrorText(text: string, token?: string): string {
  let out = text.trim();
  if (token && token.length > 0) {
    out = out.split(token).join("[redacted]");
  }
  if (out.length > 300) out = `${out.slice(0, 300)}...`;
  return out;
}

function mapObservedStatus(observed: string): SandboxRuntimeStatus {
  switch (observed.toLowerCase()) {
    case "running":
      return "running";
    case "paused":
    case "dormant":
      return "suspended";
    case "stopped":
    case "failed":
      return "stopped";
    default:
      return "unknown";
  }
}

function shouldFallbackDirectFs(error: unknown): boolean {
  if (!(error instanceof MaboxApiError)) return false;
  if (error.status === 501 || error.status === 405) return true;
  return error.status === 404 && !error.message.toLowerCase().includes("sandbox not found");
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class MaboxHttpClient {
  constructor(private readonly options: MaboxOptions) {}

  private headers(extra?: Record<string, string>): Record<string, string> {
    const result: Record<string, string> = { ...(extra ?? {}) };
    if (this.options.token) {
      result.authorization = `Bearer ${this.options.token}`;
    }
    return result;
  }

  private async errorFromResponse(response: Response): Promise<MaboxApiError> {
    const raw = await response.text().catch(() => "");
    let message = raw || response.statusText || "request failed";
    if (raw.length > 0) {
      try {
        const parsed = JSON.parse(raw) as { error?: unknown; message?: unknown };
        if (parsed && typeof parsed === "object") {
          if (typeof parsed.error === "string" && parsed.error.length > 0) message = parsed.error;
          else if (typeof parsed.message === "string" && parsed.message.length > 0) message = parsed.message;
        }
      } catch {
        // Keep raw text.
      }
    }
    return new MaboxApiError(response.status, sanitizeErrorText(message, this.options.token));
  }

  async requestJson<T>(
    method: "GET" | "POST" | "PUT" | "DELETE",
    path: string,
    body?: unknown,
    signal?: AbortSignal,
  ): Promise<T> {
    const response = await globalThis.fetch(`${this.options.endpoint}${path}`, {
      method,
      headers: this.headers(body !== undefined ? { "content-type": "application/json" } : undefined),
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      ...(signal !== undefined ? { signal } : {}),
    });
    if (!response.ok) {
      throw await this.errorFromResponse(response);
    }
    const text = await response.text();
    if (text.length === 0) return {} as T;
    return JSON.parse(text) as T;
  }

  async requestBytes(
    method: "GET" | "PUT",
    path: string,
    opts?: { body?: Uint8Array; contentType?: string; accept?: string; signal?: AbortSignal },
  ): Promise<Uint8Array> {
    const extra: Record<string, string> = {};
    if (opts?.contentType) extra["content-type"] = opts.contentType;
    if (opts?.accept) extra.accept = opts.accept;
    const response = await globalThis.fetch(`${this.options.endpoint}${path}`, {
      method,
      headers: this.headers(extra),
      ...(opts?.body !== undefined
        ? { body: Buffer.from(opts.body.buffer, opts.body.byteOffset, opts.body.byteLength) }
        : {}),
      ...(opts?.signal !== undefined ? { signal: opts.signal } : {}),
    });
    if (!response.ok) {
      throw await this.errorFromResponse(response);
    }
    return new Uint8Array(await response.arrayBuffer());
  }

  command<T = MaboxOperationResponse>(payload: Record<string, unknown>, signal?: AbortSignal): Promise<T> {
    return this.requestJson<T>("POST", "/v1/command", payload, signal);
  }

  async selectHealthyNode(vcpuCount: number, memoryMib: number): Promise<string> {
    try {
      const res = await this.requestJson<{ nodes?: MaboxNodeSummary[] }>("GET", "/v1/nodes");
      const nodes = res.nodes ?? [];
      const candidates = nodes
        .filter((node) => node.schedulable && node.available_cpu >= vcpuCount && node.available_memory_mib >= memoryMib)
        .sort(
          (a, b) =>
            b.available_memory_mib - a.available_memory_mib
            || b.available_cpu - a.available_cpu
            || a.id.localeCompare(b.id),
        );
      if (candidates[0]?.id) return candidates[0].id;
      if (nodes.length > 0) {
        throw new Error(
          `Mabox has no schedulable worker node with headroom for ${vcpuCount} vCPU / ${memoryMib} MiB`,
        );
      }
    } catch (error) {
      if (!(error instanceof MaboxApiError) || (error.status !== 404 && error.status !== 405)) {
        throw error;
      }
    }

    const state = await this.requestJson<{
      nodes?: Array<{ id?: string; node_id?: string }> | Record<string, { id?: string; node_id?: string }>;
    }>("GET", "/v1/state");
    if (Array.isArray(state.nodes)) {
      const id = state.nodes.find((node) => node.id || node.node_id);
      const chosen = id?.id ?? id?.node_id;
      if (chosen) return chosen;
    } else if (state.nodes) {
      const first = Object.keys(state.nodes)[0];
      if (first) return first;
    }
    throw new Error("Mabox has no registered worker nodes available");
  }

  async waitForOperation(operationId: string, timeoutMs: number): Promise<{ phase: string; error?: string | null }> {
    const deadline = Date.now() + timeoutMs;
    while (true) {
      const remaining = Math.max(0, deadline - Date.now());
      const waitMs = Math.min(remaining, this.options.waitMs);
      const query = waitMs > 0 ? `?wait_ms=${waitMs}` : "";
      const res = await this.requestJson<MaboxOperationStatusResponse>(
        "GET",
        `/v1/operation/${encodeURIComponent(operationId)}${query}`,
      );
      if (res.operation.phase !== "Pending") {
        return res.operation;
      }
      if (Date.now() >= deadline) {
        throw new Error(`Mabox timed out waiting for operation ${operationId} after ${timeoutMs}ms`);
      }
      await sleep(25);
    }
  }

  async waitForObservedState(
    tenant: string,
    sandbox: string,
    expected: string,
    timeoutMs: number,
  ): Promise<MaboxSandboxRecord> {
    const deadline = Date.now() + timeoutMs;
    while (true) {
      const record = await this.command<MaboxSandboxRecord>({
        op: "get",
        tenant,
        sandbox,
      });
      if (record.observed === expected) return record;
      if (record.observed === "Failed") {
        throw new Error(`Mabox sandbox ${sandbox} entered Failed while waiting for ${expected}`);
      }
      if (Date.now() >= deadline) {
        throw new Error(
          `Mabox timed out waiting for sandbox ${sandbox} to reach ${expected} (observed=${record.observed})`,
        );
      }
      await sleep(40);
    }
  }

  async deleteCheckpoint(tenant: string, sandbox: string, checkpointId: string): Promise<void> {
    const params = new URLSearchParams({ tenant });
    try {
      await this.requestJson(
        "DELETE",
        `/v1/sandboxes/${encodeURIComponent(sandbox)}/checkpoints/${encodeURIComponent(checkpointId)}?${params.toString()}`,
      );
    } catch (error) {
      if (error instanceof MaboxApiError && error.status === 404) return;
      throw error;
    }
  }

  async createAgentToken(tenant: string, sandbox: string): Promise<string | undefined> {
    try {
      const res = await this.requestJson<{ token?: string }>("POST", "/v1/sandboxes/agent-token", {
        tenant,
        sandbox,
      });
      return res.token;
    } catch (error) {
      if (
        !this.options.token
        && error instanceof MaboxApiError
        && (error.status === 404 || error.status === 501 || error.status === 503)
      ) {
        return undefined;
      }
      throw error;
    }
  }

  async listSandboxes(opts: {
    tenant: string;
    labels?: Record<string, string>;
    limit?: number;
    cursor?: string;
    signal?: AbortSignal;
  }): Promise<{ sandboxes: MaboxSandboxRecord[]; next_cursor: string | null }> {
    const params = new URLSearchParams({ tenant: opts.tenant });
    for (const [k, v] of Object.entries(opts.labels ?? {})) {
      params.append("label", `${k}=${v}`);
    }
    if (opts.limit !== undefined) params.set("limit", String(opts.limit));
    if (opts.cursor !== undefined) params.set("cursor", opts.cursor);
    return this.requestJson<{ sandboxes: MaboxSandboxRecord[]; next_cursor: string | null }>(
      "GET",
      `/v1/sandboxes?${params.toString()}`,
      undefined,
      opts.signal,
    );
  }
}

export class MaboxSandbox implements FullHarnessSandboxPort {
  private env: Record<string, string> = {};
  private secrets: Array<{ prefix: string; values: Record<string, string> }> = [];
  private destroyed = false;
  private nextRequestId = 1;
  private record: MaboxSandboxRecord;
  readonly id: string;
  readonly tenant: string;

  constructor(
    private readonly client: MaboxHttpClient,
    record: MaboxSandboxRecord,
    private readonly options: MaboxOptions,
    readonly workspaceRoot: string = DEFAULT_WORKSPACE_ROOT,
    private readonly guestUpstreamProxy?: string,
  ) {
    this.record = record;
    this.id = record.sandbox;
    this.tenant = record.tenant;
  }

  private assertAlive(): void {
    if (this.destroyed) throw new Error("Mabox sandbox has been destroyed");
  }

  async refresh(signal?: AbortSignal): Promise<MaboxSandboxRecord> {
    this.record = await this.client.command<MaboxSandboxRecord>(
      { op: "get", tenant: this.tenant, sandbox: this.id },
      signal,
    );
    return this.record;
  }

  async egressRelayPort(): Promise<number> {
    return this.options.egressRelayPort;
  }

  async egressUpstreamProxy(): Promise<string | undefined> {
    if (this.options.upstreamProxy === null) return undefined;
    return this.options.upstreamProxy ?? this.guestUpstreamProxy;
  }

  runtimeHandle(): SandboxRuntimeHandle {
    return { provider: "mabox", runtimeId: this.id };
  }

  runtimeCapabilities(): SandboxRuntimeCapabilities {
    const kinds: readonly SandboxCheckpointKind[] =
      this.options.suspendKind === "memory" ? ["filesystem", "memory"] : ["filesystem"];
    return { lease: true, suspend: kinds, checkpoint: kinds };
  }

  async status(signal?: AbortSignal): Promise<SandboxRuntimeStatus> {
    if (this.destroyed) return "stopped";
    signal?.throwIfAborted();
    try {
      const record = await this.refresh(signal);
      return mapObservedStatus(record.observed);
    } catch (error) {
      if (error instanceof MaboxApiError && error.status === 404) return "stopped";
      throw error;
    }
  }

  async renewLease({ ttlMs }: { ttlMs: number }): Promise<void> {
    this.assertAlive();
    if (!Number.isSafeInteger(ttlMs) || ttlMs <= 0) {
      throw new Error("ttlMs must be a positive integer");
    }
    const latest = await this.refresh();
    const renewed = await this.client.command<MaboxOperationResponse>({
      op: "renew_lease",
      tenant: this.tenant,
      sandbox: this.id,
      expected_revision: latest.revision,
      extension_ms: ttlMs,
      now_unix_ms: Date.now(),
    });
    this.record = renewed.sandbox;
  }

  private async pauseInternal(checkpointId: string): Promise<void> {
    const latest = await this.refresh();
    const paused = await this.client.command<MaboxOperationResponse>({
      op: "pause",
      tenant: this.tenant,
      sandbox: this.id,
      expected_revision: latest.revision,
      idempotency_key: randomId("pause"),
      checkpoint_id: checkpointId,
    });
    this.record = paused.sandbox;
    const op = await this.client.waitForOperation(paused.operation_id, this.options.readyTimeoutMs);
    if (op.phase === "Failed") {
      throw new Error(op.error ?? `Mabox pause failed for ${this.id}`);
    }
    this.record = await this.client.waitForObservedState(
      this.tenant,
      this.id,
      "Paused",
      this.options.readyTimeoutMs,
    );
  }

  private async resumeInternal(): Promise<void> {
    const latest = await this.refresh();
    const resumed = await this.client.command<MaboxOperationResponse>({
      op: "resume",
      tenant: this.tenant,
      sandbox: this.id,
      expected_revision: latest.revision,
      idempotency_key: randomId("resume"),
    });
    this.record = resumed.sandbox;
    const op = await this.client.waitForOperation(resumed.operation_id, this.options.readyTimeoutMs);
    if (op.phase === "Failed") {
      throw new Error(op.error ?? `Mabox resume failed for ${this.id}`);
    }
    this.record = await this.client.waitForObservedState(
      this.tenant,
      this.id,
      "Running",
      this.options.readyTimeoutMs,
    );
  }

  async suspend({ kind }: { kind: SandboxCheckpointKind }): Promise<SandboxCheckpointHandle> {
    this.assertAlive();
    if (!this.runtimeCapabilities().suspend.includes(kind)) {
      throw new Error(`Unsupported Mabox suspend kind: ${kind}`);
    }
    const checkpointId = randomId("cp");
    await this.pauseInternal(checkpointId);
    return {
      provider: "mabox",
      checkpointId,
      sourceRuntimeId: this.id,
      kind,
      scope: "runtime",
      metadata: { tenant: this.tenant },
    };
  }

  async resume(checkpoint: SandboxCheckpointHandle): Promise<void> {
    this.assertAlive();
    if (
      checkpoint.provider !== "mabox"
      || checkpoint.scope !== "runtime"
      || checkpoint.sourceRuntimeId !== this.id
    ) {
      throw new Error("Mabox runtime can only resume its own runtime-scoped checkpoint");
    }
    const state = await this.status();
    if (state === "running") return;
    if (state !== "suspended") {
      throw new Error(`Mabox runtime cannot be resumed from state ${state}`);
    }
    await this.resumeInternal();
  }

  async checkpoint({
    kind,
    name,
  }: {
    kind: SandboxCheckpointKind;
    name?: string;
  }): Promise<SandboxCheckpointHandle> {
    this.assertAlive();
    if (!this.runtimeCapabilities().checkpoint.includes(kind)) {
      throw new Error(`Unsupported Mabox checkpoint kind: ${kind}`);
    }
    const checkpointId = name !== undefined && name.trim().length > 0
      ? sanitizeIdentifier(name, "cp", 48)
      : randomId("cp");
    await this.pauseInternal(checkpointId);
    await this.resumeInternal();
    return {
      provider: "mabox",
      checkpointId,
      sourceRuntimeId: this.id,
      kind,
      scope: "portable",
      metadata: { tenant: this.tenant },
    };
  }

  async resolveWorkspaceRoot(): Promise<string> {
    return this.workspaceRoot;
  }

  resolvePath(path: string): string {
    return path.startsWith("/") ? path : `${this.workspaceRoot}/${path}`;
  }

  async setEnvVars(envVars: Record<string, string>): Promise<void> {
    Object.assign(this.env, envVars);
  }

  registerCommandSecrets(prefix: string, values: Record<string, string>): void {
    this.secrets.push({ prefix, values });
  }

  commandEnv(command: string, extra?: Record<string, string | undefined>): Record<string, string> {
    const result: Record<string, string> = { ...this.env };
    for (const item of this.secrets) {
      if (command.startsWith(item.prefix)) Object.assign(result, item.values);
    }
    for (const [key, value] of Object.entries(extra ?? {})) {
      if (value !== undefined) result[key] = value;
    }
    return result;
  }

  private async submitExec(input: {
    program: string;
    args: string[];
    cwd: string | null;
    env?: Record<string, string>;
    timeoutMs?: number;
    waitMs: number;
  }): Promise<MaboxExecResponse> {
    const send = (revision: number) =>
      this.client.requestJson<MaboxExecResponse>("POST", "/v1/exec", {
        tenant: this.tenant,
        sandbox: this.id,
        expected_revision: revision,
        idempotency_key: randomId("exec"),
        request_id: this.nextRequestId++,
        program: input.program,
        args: input.args,
        cwd: input.cwd,
        ...(input.env && Object.keys(input.env).length > 0 ? { env: input.env } : {}),
        ...(input.timeoutMs !== undefined ? { timeout_ms: input.timeoutMs } : {}),
        wait_ms: input.waitMs,
      });

    let response: MaboxExecResponse;
    try {
      response = await send(this.record.revision);
    } catch (error) {
      // Retry once if another control-plane operation bumped the sandbox revision.
      if (error instanceof MaboxApiError && error.status === 409) {
        const latest = await this.refresh();
        response = await send(latest.revision);
      } else {
        throw error;
      }
    }
    if (response.sandbox) this.record = response.sandbox;
    return response;
  }

  private async awaitExecResult(
    operationId: string,
    timeoutMs: number,
  ): Promise<{ stdout: Uint8Array; stderr: Uint8Array; exitCode: number }> {
    const deadline = Date.now() + Math.max(timeoutMs + 10_000, 30_000);
    while (true) {
      const remaining = Math.max(0, deadline - Date.now());
      const pollWait = Math.min(remaining, this.options.waitMs);
      const status = await this.client.requestJson<MaboxExecResponse>(
        "GET",
        `/v1/exec/${encodeURIComponent(operationId)}?wait_ms=${pollWait}`,
      );
      if (status.phase === "Failed") {
        throw new Error(status.error ?? status.result?.error ?? "Mabox exec failed");
      }
      if (status.phase === "Succeeded" && status.result) {
        return {
          stdout: new Uint8Array(status.result.stdout),
          stderr: new Uint8Array(status.result.stderr),
          exitCode: status.result.exit_code,
        };
      }
      if (Date.now() >= deadline) {
        throw new Error(`Mabox timed out waiting for exec ${operationId}`);
      }
      await sleep(25);
    }
  }

  async execRaw(
    program: string,
    args: string[],
    opts?: { cwd?: string | null; env?: Record<string, string>; timeoutMs?: number },
  ): Promise<{ operationId: string; stdout: Uint8Array; stderr: Uint8Array; exitCode: number }> {
    this.assertAlive();
    const timeoutMs = opts?.timeoutMs ?? this.options.defaultTimeoutMs;
    const response = await this.submitExec({
      program,
      args,
      cwd: opts?.cwd === undefined ? this.workspaceRoot : opts.cwd,
      env: opts?.env,
      timeoutMs,
      waitMs: Math.min(timeoutMs, this.options.waitMs),
    });
    if (response.phase === "Failed") {
      throw new Error(response.error ?? response.result?.error ?? "Mabox exec failed");
    }
    if (response.phase === "Succeeded" && response.result) {
      return {
        operationId: response.operation_id,
        stdout: new Uint8Array(response.result.stdout),
        stderr: new Uint8Array(response.result.stderr),
        exitCode: response.result.exit_code,
      };
    }
    const settled = await this.awaitExecResult(response.operation_id, timeoutMs);
    return { operationId: response.operation_id, ...settled };
  }

  async exec(command: string, timeout?: number): Promise<string> {
    const result = await this.execRaw("/bin/sh", ["-c", command], {
      cwd: this.workspaceRoot,
      env: this.commandEnv(command),
      timeoutMs: timeout ?? this.options.defaultTimeoutMs,
    });
    const stdout = textDecoder.decode(result.stdout);
    const stderr = textDecoder.decode(result.stderr);
    const combined = (
      stdout + (stderr ? `${stdout && !stdout.endsWith("\n") ? "\n" : ""}${stderr}` : "")
    ).trimEnd();
    return combined + (result.exitCode ? `\n[exit ${result.exitCode}]` : "");
  }

  async startProcess(command: string): Promise<ProcessHandle> {
    this.assertAlive();
    const response = await this.submitExec({
      program: "/bin/sh",
      args: ["-c", command],
      cwd: this.workspaceRoot,
      env: this.commandEnv(command),
      waitMs: 0,
    });
    const operationId = response.operation_id;
    let cachedPhase = response.phase;
    let cachedResult = response.result ?? null;

    const poll = async (): Promise<void> => {
      if (cachedPhase === "Succeeded" || cachedPhase === "Failed") return;
      const status = await this.client.requestJson<MaboxExecResponse>(
        "GET",
        `/v1/exec/${encodeURIComponent(operationId)}?wait_ms=0`,
      );
      cachedPhase = status.phase;
      if (status.result) cachedResult = status.result;
    };

    return {
      id: operationId,
      pid: 0,
      kill: async (signal: string) => {
        await this.client.requestJson("POST", `/v1/exec/${encodeURIComponent(operationId)}/signal`, {
          signal: signal || "SIGTERM",
        });
      },
      getStatus: async () => {
        await poll();
        if (cachedPhase === "Succeeded") return "completed";
        if (cachedPhase === "Failed") return "failed";
        return "running";
      },
      getLogs: async () => {
        await poll();
        return {
          stdout: cachedResult ? textDecoder.decode(new Uint8Array(cachedResult.stdout)) : "",
          stderr: cachedResult ? textDecoder.decode(new Uint8Array(cachedResult.stderr)) : "",
        };
      },
    };
  }

  /** Native management launch (SandboxManagedProcessPort): runs the absolute
   *  executable directly without a shell and replaces all inherited/image/
   *  session/proxy env vars via `/usr/bin/env -i` before execve. */
  async startManagedProcess(spec: SandboxManagedProcessSpec): Promise<SandboxManagedProcessHandle> {
    this.assertAlive();
    if (!spec.command.startsWith("/") || spec.command.includes("\0")) {
      throw new TypeError("Managed process requires an absolute executable");
    }
    const envPairs: string[] = [];
    for (const [key, value] of Object.entries(spec.env)) {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/u.test(key) || typeof value !== "string" || value.includes("\0")) {
        throw new TypeError("Invalid managed process environment");
      }
      envPairs.push(`${key}=${value}`);
    }
    const args = spec.args ?? [];
    if (args.some((value) => typeof value !== "string" || value.includes("\0"))) {
      throw new TypeError("Invalid managed process argv");
    }

    const response = await this.submitExec({
      program: "/usr/bin/env",
      args: ["-i", "--", ...envPairs, spec.command, ...args],
      cwd: spec.cwd ? this.resolvePath(spec.cwd) : this.workspaceRoot,
      waitMs: 0,
    });
    const operationId = response.operation_id;
    let cachedPhase = response.phase;

    const poll = async (): Promise<void> => {
      if (cachedPhase === "Succeeded" || cachedPhase === "Failed") return;
      const status = await this.client.requestJson<MaboxExecResponse>(
        "GET",
        `/v1/exec/${encodeURIComponent(operationId)}?wait_ms=0`,
      );
      cachedPhase = status.phase;
    };

    return {
      id: operationId,
      pid: 0,
      kill: async (signal: string) => {
        await this.client.requestJson("POST", `/v1/exec/${encodeURIComponent(operationId)}/signal`, {
          signal: signal || "SIGTERM",
        });
      },
      getStatus: async () => {
        await poll();
        if (cachedPhase === "Succeeded") return "completed";
        if (cachedPhase === "Failed") return "failed";
        return "running";
      },
    };
  }

  /** Native 3-pipe duplex process (SandboxDuplexProcessPort, required by ACP
   *  harnesses). Uses `mabox-edge-proxy` Binary WebSocket when
   *  `MABOX_EDGE_ENDPOINT` is configured, or local Virtio-VSOCK 1024 directly
   *  against `mabox dev`. */
  async spawnDuplexProcess(spec: SandboxDuplexProcessSpec): Promise<SandboxDuplexProcess> {
    this.assertAlive();
    const mergedEnv = this.commandEnv(spec.command);
    const unsetKeys: string[] = [];
    for (const [key, value] of Object.entries(spec.env ?? {})) {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/u.test(key)) {
        throw new TypeError(`Invalid environment variable name: ${JSON.stringify(key)}`);
      }
      if (value === undefined) {
        delete mergedEnv[key];
        unsetKeys.push(key);
      } else {
        mergedEnv[key] = value;
      }
    }

    const rawArgs = spec.args ?? [];
    const program = unsetKeys.length > 0 ? "/usr/bin/env" : spec.command;
    const args = unsetKeys.length > 0
      ? [...unsetKeys.flatMap((key) => ["-u", key]), "--", spec.command, ...rawArgs]
      : rawArgs;
    const cwd = spec.cwd ? this.resolvePath(spec.cwd) : this.workspaceRoot;
    const confirmSandboxGone = async () => (await this.status().catch(() => "unknown")) === "stopped";

    if (this.options.edgeEndpoint) {
      const agentToken = await this.client.createAgentToken(this.tenant, this.id);
      return spawnEdgeWsDuplexProcess({
        edgeEndpoint: this.options.edgeEndpoint,
        sandboxId: this.id,
        agentToken,
        req: { program, args, cwd, env: mergedEnv, confirmSandboxGone },
      });
    }

    const vsockSocket = this.options.vsockSocket ?? resolveLocalVsockSocket(this.id, this.options.stateDir);
    if (!vsockSocket) {
      throw new Error(
        `Mabox duplex stdio requires MABOX_EDGE_ENDPOINT (cloud/edge) or a local Virtio-VSOCK socket under MABOX_STATE_DIR for sandbox ${this.id}`,
      );
    }
    return spawnVsockDuplexProcess(vsockSocket, {
      program,
      args,
      cwd,
      env: mergedEnv,
      confirmSandboxGone,
    });
  }

  async readFileBytes(path: string): Promise<Uint8Array> {
    this.assertAlive();
    const target = this.resolvePath(path);
    const params = new URLSearchParams({ tenant: this.tenant, path: target });
    try {
      return await this.client.requestBytes(
        "GET",
        `/v1/sandboxes/${encodeURIComponent(this.id)}/fs?${params.toString()}`,
        { accept: "application/octet-stream" },
      );
    } catch (error) {
      if (!shouldFallbackDirectFs(error)) throw error;
    }
    const res = await this.execRaw("/bin/sh", ["-c", 'base64 "$1" | tr -d "\\n"', "--", target]);
    if (res.exitCode !== 0) {
      throw new Error(`Mabox readFile ${target} failed (exit ${res.exitCode}): ${textDecoder.decode(res.stderr).trim()}`);
    }
    return Uint8Array.from(Buffer.from(textDecoder.decode(res.stdout).trim(), "base64"));
  }

  async readFile(path: string): Promise<string> {
    return Buffer.from(await this.readFileBytes(path)).toString("utf8");
  }

  async writeFile(path: string, content: string): Promise<string> {
    return this.writeFileBytes(path, Buffer.from(content, "utf8"));
  }

  async writeFileBytes(path: string, bytes: Uint8Array): Promise<string> {
    this.assertAlive();
    const target = this.resolvePath(path);
    const params = new URLSearchParams({
      tenant: this.tenant,
      path: target,
      create_parents: "true",
    });
    try {
      await this.client.requestBytes(
        "PUT",
        `/v1/sandboxes/${encodeURIComponent(this.id)}/fs?${params.toString()}`,
        { body: bytes, contentType: "application/octet-stream", accept: "application/json" },
      );
      return target;
    } catch (error) {
      if (!shouldFallbackDirectFs(error)) throw error;
    }
    const res = await this.execRaw(
      "/bin/sh",
      [
        "-c",
        'set -eu; mkdir -p "$(dirname "$1")"; printf "%s" "$MABOX_FS_B64" | base64 -d > "$1"',
        "--",
        target,
      ],
      { env: { MABOX_FS_B64: Buffer.from(bytes).toString("base64") } },
    );
    if (res.exitCode !== 0) {
      throw new Error(`Mabox writeFile ${target} failed (exit ${res.exitCode}): ${textDecoder.decode(res.stderr).trim()}`);
    }
    return target;
  }

  async destroy(): Promise<void> {
    if (this.destroyed) return;
    let latest: MaboxSandboxRecord;
    try {
      latest = await this.refresh();
    } catch (error) {
      if (error instanceof MaboxApiError && error.status === 404) {
        this.destroyed = true;
        return;
      }
      throw error;
    }
    if (latest.observed === "Stopped") {
      this.destroyed = true;
      return;
    }
    const destroyed = await this.client.command<MaboxOperationResponse>({
      op: "destroy",
      tenant: this.tenant,
      sandbox: this.id,
      expected_revision: latest.revision,
      idempotency_key: randomId("destroy"),
    });
    this.record = destroyed.sandbox;
    const op = await this.client.waitForOperation(destroyed.operation_id, this.options.readyTimeoutMs);
    if (op.phase === "Failed") {
      throw new Error(op.error ?? `Mabox destroy failed for ${this.id}`);
    }
    this.record = await this.client.waitForObservedState(
      this.tenant,
      this.id,
      "Stopped",
      this.options.readyTimeoutMs,
    );
    this.destroyed = true;
  }
}

function parseObservedGuestProxy(raw: string | undefined): string | undefined {
  const value = nonEmpty(raw);
  if (value === undefined) return undefined;
  try {
    const url = new URL(value);
    if (url.protocol !== "http:" || !url.hostname) return undefined;
    return url.href.replace(/\/+$/u, "");
  } catch {
    return undefined;
  }
}

export async function prepareMaboxWorkspace(
  sandbox: MaboxSandbox,
): Promise<{ workspaceRoot: string; guestUpstreamProxy?: string }> {
  const probe = await sandbox.execRaw(
    "/bin/sh",
    ["-c", 'printf "PWD:%s\\nPROXY:%s\\n" "$(pwd)" "${HTTPS_PROXY:-${https_proxy:-}}"'],
    { cwd: null },
  );
  if (probe.exitCode !== 0) {
    throw new Error("Mabox could not resolve the working directory");
  }
  const output = textDecoder.decode(probe.stdout);
  const pwdMatch = /^PWD:(.*)$/mu.exec(output);
  const proxyMatch = /^PROXY:(.*)$/mu.exec(output);
  const workspaceRoot = workspaceRootFromProbe(pwdMatch ? pwdMatch[1]! : output);
  const guestUpstreamProxy = parseObservedGuestProxy(proxyMatch?.[1]);
  const ensure = await sandbox.execRaw(
    "/bin/sh",
    ["-c", 'mkdir -p "$1" "$2"', "--", workspaceRoot, PLATFORM_ROOT],
    { cwd: null },
  );
  if (ensure.exitCode !== 0) {
    throw new Error(
      `Mabox could not initialize workspace directories (${workspaceRoot}, ${PLATFORM_ROOT})`,
    );
  }
  return { workspaceRoot, guestUpstreamProxy };
}

async function createAndAttach(
  ctx: SandboxFactoryContext,
  env: SandboxFactoryEnv,
): Promise<MaboxSandbox> {
  const options = optionsFromEnvironment(env);
  const client = new MaboxHttpClient(options);
  const sandboxId = buildSandboxId("oma", ctx);
  const nodeId = options.nodeId
    ?? (options.pool ? "auto" : await client.selectHealthyNode(options.vcpuCount, options.memoryMib));
  const imageRef = ctx.image?.reference ?? options.imageRef;
  const labels = sessionLabels(ctx);

  const policy: Record<string, unknown> = {};
  if (options.profile) policy.profile = options.profile;
  if (options.pool) policy.pool = options.pool;
  if (options.diskSizeMib !== undefined) policy.disk_size_mib = options.diskSizeMib;
  if (options.network) policy.network = options.network;
  if (Object.keys(labels).length > 0) policy.labels = labels;

  const created = await client.command<MaboxOperationResponse>({
    op: "create",
    tenant: options.tenant,
    sandbox: sandboxId,
    ...(options.template ? { template: options.template } : {}),
    ...(options.profile ? { profile: options.profile } : {}),
    ...(options.pool ? { pool: options.pool } : {}),
    ...(Object.keys(labels).length > 0 ? { labels } : {}),
    spec: {
      image_ref: imageRef,
      vcpu_count: options.vcpuCount,
      memory_mib: options.memoryMib,
      ...(options.diskSizeMib !== undefined ? { disk_size_mib: options.diskSizeMib } : {}),
      ...(options.hardTtlMs !== undefined ? { hard_ttl_ms: options.hardTtlMs } : {}),
      lease_ttl_ms: options.leaseTtlMs,
      renewal_window_ms: options.renewalWindowMs,
    },
    policy,
    idempotency_key: randomId("create"),
    now_unix_ms: Date.now(),
  });

  const assigned = await client.command<MaboxOperationResponse>({
    op: "assign",
    tenant: options.tenant,
    sandbox: sandboxId,
    node_id: nodeId,
    expected_revision: created.sandbox.revision,
    idempotency_key: randomId("assign"),
  });
  const opResult = await client.waitForOperation(assigned.operation_id, options.readyTimeoutMs);
  if (opResult.phase === "Failed") {
    throw new Error(opResult.error ?? `Mabox assign failed for ${sandboxId}`);
  }
  const running = await client.waitForObservedState(
    options.tenant,
    sandboxId,
    "Running",
    options.readyTimeoutMs,
  );

  const initial = new MaboxSandbox(client, running, options);
  try {
    const { workspaceRoot, guestUpstreamProxy } = await prepareMaboxWorkspace(initial);
    return new MaboxSandbox(client, running, options, workspaceRoot, guestUpstreamProxy);
  } catch (error) {
    await initial.destroy().catch(() => undefined);
    throw error;
  }
}

export const sandboxProvider: SandboxProviderPort<MaboxSandbox> = {
  create: (ctx, env) => createAndAttach(ctx, env),

  async resume(handle, _ctx, env) {
    if (handle.provider !== "mabox" || !handle.runtimeId) {
      throw new Error("Incompatible Mabox runtime handle");
    }
    const options = optionsFromEnvironment(env);
    const client = new MaboxHttpClient(options);
    let record = await client.command<MaboxSandboxRecord>({
      op: "get",
      tenant: options.tenant,
      sandbox: handle.runtimeId,
    });
    const status = mapObservedStatus(record.observed);
    if (status === "stopped") {
      throw new Error("Mabox runtime is stopped; cannot attach");
    }
    if (status === "suspended") {
      const resumed = await client.command<MaboxOperationResponse>({
        op: "resume",
        tenant: options.tenant,
        sandbox: handle.runtimeId,
        expected_revision: record.revision,
        idempotency_key: randomId("resume"),
      });
      const op = await client.waitForOperation(resumed.operation_id, options.readyTimeoutMs);
      if (op.phase === "Failed") {
        throw new Error(op.error ?? `Mabox resume failed for ${handle.runtimeId}`);
      }
      record = await client.waitForObservedState(
        options.tenant,
        handle.runtimeId,
        "Running",
        options.readyTimeoutMs,
      );
    }
    const attached = new MaboxSandbox(client, record, options);
    const { workspaceRoot, guestUpstreamProxy } = await prepareMaboxWorkspace(attached);
    return new MaboxSandbox(client, record, options, workspaceRoot, guestUpstreamProxy);
  },

  async restore(checkpoint, ctx, env) {
    if (
      checkpoint.provider !== "mabox"
      || checkpoint.scope !== "portable"
      || !checkpoint.checkpointId
      || !checkpoint.sourceRuntimeId
    ) {
      throw new Error("Mabox provider received an incompatible portable checkpoint");
    }
    const options = optionsFromEnvironment(env);
    const client = new MaboxHttpClient(options);
    const sourceTenant = typeof checkpoint.metadata?.tenant === "string" && checkpoint.metadata.tenant.length > 0
      ? checkpoint.metadata.tenant
      : options.tenant;
    const childId = buildSandboxId("oma-fork", ctx);

    let targetNode = options.nodeId;
    if (!targetNode) {
      if (options.pool) {
        targetNode = "auto";
      } else {
        try {
          const source = await client.command<MaboxSandboxRecord>({
            op: "get",
            tenant: sourceTenant,
            sandbox: checkpoint.sourceRuntimeId,
          });
          targetNode = source.assigned_node ?? undefined;
        } catch {
          // Source sandbox may already be gone; fall back to node selection.
        }
        targetNode ??= await client.selectHealthyNode(options.vcpuCount, options.memoryMib);
      }
    }

    const forked = await client.command<MaboxOperationResponse>({
      op: "fork",
      source_tenant: sourceTenant,
      source_sandbox: checkpoint.sourceRuntimeId,
      child_tenant: options.tenant,
      child_sandbox: childId,
      checkpoint_id: checkpoint.checkpointId,
      idempotency_key: randomId("fork"),
      now_unix_ms: Date.now(),
      ...(checkpoint.kind === "filesystem" ? { restore_mode: "auto" } : {}),
    });

    const assigned = await client.command<MaboxOperationResponse>({
      op: "assign",
      tenant: options.tenant,
      sandbox: childId,
      node_id: targetNode,
      expected_revision: forked.sandbox.revision,
      idempotency_key: randomId("assign"),
    });
    const opResult = await client.waitForOperation(assigned.operation_id, options.readyTimeoutMs);
    if (opResult.phase === "Failed") {
      throw new Error(opResult.error ?? `Mabox fork assign failed for ${childId}`);
    }
    const running = await client.waitForObservedState(
      options.tenant,
      childId,
      "Running",
      options.readyTimeoutMs,
    );

    const initial = new MaboxSandbox(client, running, options);
    try {
      const { workspaceRoot, guestUpstreamProxy } = await prepareMaboxWorkspace(initial);
      return new MaboxSandbox(client, running, options, workspaceRoot, guestUpstreamProxy);
    } catch (error) {
      await initial.destroy().catch(() => undefined);
      throw error;
    }
  },

  async discard(checkpoint, env) {
    if (
      checkpoint.provider !== "mabox"
      || checkpoint.scope !== "portable"
      || !checkpoint.checkpointId
      || !checkpoint.sourceRuntimeId
    ) {
      throw new Error("Mabox provider received an incompatible portable checkpoint");
    }
    const options = optionsFromEnvironment(env);
    const client = new MaboxHttpClient(options);
    const tenant = typeof checkpoint.metadata?.tenant === "string" && checkpoint.metadata.tenant.length > 0
      ? checkpoint.metadata.tenant
      : options.tenant;
    await client.deleteCheckpoint(tenant, checkpoint.sourceRuntimeId, checkpoint.checkpointId);
  },
};

// Every create allocates a unique mabox sandbox ID; resume and destroy use captured IDs.
export const sandboxFactory: SandboxFactory = Object.assign(
  (ctx: SandboxFactoryContext, env: SandboxFactoryEnv) => sandboxProvider.create(ctx, env),
  { capabilities: { allocationIsolation: true } },
);
