/**
 * Durable tool-request lifecycle shared by a model dispatcher and external
 * tool workers. The contract deliberately contains no SQL or queue client
 * types. Storage adapters implement these CAS operations for their backend.
 */

import { ToolReceiptPublisher } from "./tool-receipts";

export const SANDBOX_LOCAL_TOOL_NAMES = [
  "bash",
  "read",
  "write",
  "edit",
  "glob",
  "grep",
] as const;

export type SandboxLocalToolName = (typeof SANDBOX_LOCAL_TOOL_NAMES)[number];

export const HOST_IO_TOOL_NAMES = [
  "web_search",
  "web_fetch",
  "codemode",
  "mcp_invoke",
] as const;

export const MCP_TOOL_NAME_PREFIX = "mcp__";

export type ToolExecutionPlane = "sandbox_local" | "host_io" | "session_local";

const SANDBOX_LOCAL_TOOL_SET = new Set<string>(SANDBOX_LOCAL_TOOL_NAMES);
const HOST_IO_TOOL_SET = new Set<string>(HOST_IO_TOOL_NAMES);

/** True only for built-in tools that operate directly on the container filesystem/shell. */
export function isSandboxLocalToolName(toolName: string): boolean {
  return SANDBOX_LOCAL_TOOL_SET.has(toolName);
}

/** True for stateless host network/I/O tools (`web_search`, `web_fetch`, `codemode`, `mcp_invoke`, `mcp__*`).
 * These must never enter or execute inside the sandbox container. */
export function isHostIoToolName(toolName: string): boolean {
  return HOST_IO_TOOL_SET.has(toolName) || toolName.startsWith(MCP_TOOL_NAME_PREFIX);
}

/** Classify a tool name into its execution plane. */
export function classifyToolExecutionPlane(toolName: string): ToolExecutionPlane {
  if (isSandboxLocalToolName(toolName)) return "sandbox_local";
  if (isHostIoToolName(toolName)) return "host_io";
  return "session_local";
}

import type { ToolExecutionConcurrency } from "@open-managed-agents/session-fsm/types";
import {
  assertToolRequestPoolInvariants,
  canClaimToolRequest,
  checkToolRequestPoolInvariants,
  checkToolRequestRecordInvariants,
  compareToolRequestAdmissionOrder,
  decideExpiredToolRequest,
  DEFAULT_MAX_TOOL_REQUEST_ATTEMPTS,
  initialToolRequestPoolState,
  isIdempotentToolRequest,
  isSameCompletedToolRequestFence,
  matchesToolNameFilter,
  matchesToolRequestFence,
  normalizeToolResourcePath,
  PRIMARY_TOOL_THREAD_ID,
  selectPublishableItems,
  stepToolRequestPool,
  toolRequestsConflict,
  toolResourcesOverlap,
  type ToolNameFilter,
  type ToolRequestExpiryDecision,
  type ToolRequestFenceRecord,
  type ToolRequestPoolState,
  type ToolRequestRecord,
  type ToolRequestScopeLike,
  type ToolRequestState,
} from "@open-managed-agents/session-fsm/tool-request";

export type {
  ToolExecutionConcurrency,
  ToolNameFilter,
  ToolRequestExpiryDecision,
  ToolRequestFenceRecord,
  ToolRequestPoolState,
  ToolRequestRecord,
  ToolRequestScopeLike,
  ToolRequestState,
};
export {
  assertToolRequestPoolInvariants,
  canClaimToolRequest,
  checkToolRequestPoolInvariants,
  checkToolRequestRecordInvariants,
  compareToolRequestAdmissionOrder,
  decideExpiredToolRequest,
  DEFAULT_MAX_TOOL_REQUEST_ATTEMPTS,
  isIdempotentToolRequest,
  isSameCompletedToolRequestFence,
  matchesToolNameFilter,
  matchesToolRequestFence,
  normalizeToolResourcePath,
  PRIMARY_TOOL_THREAD_ID,
  selectPublishableItems,
  toolRequestsConflict,
  toolResourcesOverlap,
};

/** Explicit execution capability declared on a tool. Undeclared tools always
 * fail closed to exclusive + sideEffects: true; workers never guess from name. */
export interface ToolExecutionCapability {
  concurrency: ToolExecutionConcurrency;
  /** True when execution can mutate sandbox/remote state (disables blind auto-retry on lease loss). */
  sideEffects: boolean;
  /** Extracts a normalized resource key from validated tool arguments. */
  resourceKey?: (args: unknown) => string | undefined;
  /** Optional per-call capability resolver (CC-style `isConcurrencySafe(input)`).
   * Evaluated on concrete call arguments and fails closed to `exclusive` +
   * `sideEffects: true` if it throws or returns an inconsistent capability. */
  resolveCall?: (args: unknown) => ResolvedToolExecutionCapability | undefined;
}

export const DEFAULT_TOOL_EXECUTION_CAPABILITY: Readonly<ToolExecutionCapability> = {
  concurrency: "exclusive",
  sideEffects: true,
};

export interface ResolvedToolExecutionCapability {
  concurrency: ToolExecutionConcurrency;
  sideEffects: boolean;
  resourceKey?: string;
}

const EXCLUSIVE_FAIL_CLOSED: ResolvedToolExecutionCapability = {
  concurrency: "exclusive",
  sideEffects: true,
};

function validateResolvedCapability(
  resolved: ResolvedToolExecutionCapability,
): ResolvedToolExecutionCapability {
  if (
    resolved.concurrency !== "parallel_safe" &&
    resolved.concurrency !== "resource_serial" &&
    resolved.concurrency !== "exclusive"
  ) {
    return { ...EXCLUSIVE_FAIL_CLOSED };
  }
  const resourceKey = typeof resolved.resourceKey === "string" && resolved.resourceKey.length > 0
    ? resolved.resourceKey
    : undefined;
  if (resolved.concurrency === "parallel_safe") {
    if (resolved.sideEffects !== false) return { ...EXCLUSIVE_FAIL_CLOSED };
    return {
      concurrency: "parallel_safe",
      sideEffects: false,
      ...(resourceKey ? { resourceKey } : {}),
    };
  }
  if (resolved.concurrency === "resource_serial") {
    if (!resourceKey) return { ...EXCLUSIVE_FAIL_CLOSED };
    return {
      concurrency: "resource_serial",
      sideEffects: resolved.sideEffects !== false,
      resourceKey,
    };
  }
  return {
    concurrency: "exclusive",
    sideEffects: resolved.sideEffects !== false,
    ...(resourceKey ? { resourceKey } : {}),
  };
}

/** Resolve declared tool capability for one concrete call. Fails closed to
 * `exclusive` when undeclared, side-effecting, throwing, or missing a required resource key. */
export function resolveToolExecutionCapability(
  declared: ToolExecutionCapability | undefined,
  args: unknown,
): ResolvedToolExecutionCapability {
  if (!declared) return { ...EXCLUSIVE_FAIL_CLOSED };
  if (declared.resolveCall) {
    let dynamic: ResolvedToolExecutionCapability | undefined;
    try {
      dynamic = declared.resolveCall(args);
    } catch {
      return { ...EXCLUSIVE_FAIL_CLOSED };
    }
    if (dynamic !== undefined) {
      return validateResolvedCapability(dynamic);
    }
  }
  if (declared.concurrency === "parallel_safe" && declared.sideEffects) {
    return { ...EXCLUSIVE_FAIL_CLOSED };
  }
  let resourceKey: string | undefined;
  try {
    resourceKey = declared.resourceKey?.(args);
  } catch {
    return { ...EXCLUSIVE_FAIL_CLOSED };
  }
  if (declared.concurrency === "resource_serial") {
    if (!resourceKey) return { ...EXCLUSIVE_FAIL_CLOSED };
    return { concurrency: "resource_serial", sideEffects: declared.sideEffects, resourceKey };
  }
  if (declared.concurrency === "parallel_safe") {
    return {
      concurrency: "parallel_safe",
      sideEffects: false,
      ...(resourceKey ? { resourceKey } : {}),
    };
  }
  return {
    concurrency: "exclusive",
    sideEffects: declared.sideEffects,
    ...(resourceKey ? { resourceKey } : {}),
  };
}

export const DEFAULT_MAX_TOOL_CONCURRENCY = 10;

export interface ToolConcurrencySchedulerOptions {
  /** Maximum number of concurrently running non-conflicting tool calls. Defaults to 10. */
  maxConcurrency?: number;
}

/**
 * Partitioned FIFO tool concurrency scheduler (CC-style Partition-Then-Gather
 * with OMA's `parallel_safe` / `resource_serial` / `exclusive` conflict barriers).
 *
 * Non-conflicting calls (`parallel_safe` calls, or `resource_serial` calls on
 * disjoint resources) execute concurrently up to `maxConcurrency`. Conflicting
 * calls (`exclusive` or overlapping `resourceKey`) drain conflicting in-flight
 * work and block later conflicting calls in strict admission order.
 */
export class ToolConcurrencyScheduler {
  private readonly maxConcurrency: number;
  private readonly queue: Array<{
    scope: ToolRequestScopeLike;
    run: () => Promise<unknown>;
    resolve: (value: unknown) => void;
    reject: (reason: unknown) => void;
  }> = [];
  private readonly active = new Set<ToolRequestScopeLike>();

  constructor(options: ToolConcurrencySchedulerOptions = {}) {
    const max = options.maxConcurrency ?? DEFAULT_MAX_TOOL_CONCURRENCY;
    if (!Number.isSafeInteger(max) || max <= 0) {
      throw new RangeError("maxConcurrency must be a positive integer");
    }
    this.maxConcurrency = max;
  }

  run<T>(
    capability: Pick<ResolvedToolExecutionCapability, "concurrency" | "resourceKey">,
    run: () => Promise<T>,
  ): Promise<T> {
    const scope: ToolRequestScopeLike = {
      workspaceId: "local",
      sessionId: "session",
      concurrency: capability.concurrency,
      ...(capability.resourceKey !== undefined ? { resourceKey: capability.resourceKey } : {}),
    };
    return new Promise<T>((resolve, reject) => {
      this.queue.push({
        scope,
        run: run as () => Promise<unknown>,
        resolve: resolve as (value: unknown) => void,
        reject,
      });
      this.pump();
    });
  }

  private pump(): void {
    const activeList = [...this.active];
    const earlierQueued: ToolRequestScopeLike[] = [];
    for (let i = 0; i < this.queue.length; ) {
      if (this.active.size >= this.maxConcurrency) break;
      const item = this.queue[i]!;
      const blockedByActive = activeList.some((running) => toolRequestsConflict(item.scope, running));
      const blockedByEarlier = earlierQueued.some((queued) => toolRequestsConflict(item.scope, queued));
      if (blockedByActive || blockedByEarlier) {
        earlierQueued.push(item.scope);
        i += 1;
        continue;
      }
      this.queue.splice(i, 1);
      this.active.add(item.scope);
      activeList.push(item.scope);
      let execution: Promise<unknown>;
      try {
        execution = Promise.resolve(item.run());
      } catch (error) {
        execution = Promise.reject(error);
      }
      void execution.then(item.resolve, item.reject).finally(() => {
        this.active.delete(item.scope);
        this.pump();
      });
    }
  }
}

export const UNKNOWN_LEASE_EXPIRED_CONTENT =
  "Tool outcome unknown: worker lease expired after dispatch; operation may have committed and explicit authorization is required for another attempt.";

export const EXHAUSTED_TOOL_REQUEST_CONTENT =
  "Tool request exhausted maximum retry attempts after repeated worker lease expiries.";

/** The small boundary used by a model dispatcher. The host supplies session
 * identity and request IDs, while the harness only supplies the tool call. */
export interface ToolDispatchInput {
  toolCallId: string;
  toolName: string;
  args: unknown;
  concurrency: ToolExecutionConcurrency;
  resourceKey?: string;
}

export type ToolDispatchOutcome = Pick<ToolRequestResult, "status" | "content" | "isError" | "outcome"> & {
  /** The request was durably queued and the model turn must park. */
  pending?: boolean;
  /** The tool call transitioned into an externally held state (`agent.tool_held`). */
  held?: boolean;
  /** Opaque external handle (job ID / workflow run ID / sandbox task ID) for held tools. */
  externalHandle?: string;
  requestId?: string;
};

export interface ToolDispatcherPort {
  dispatch(input: ToolDispatchInput, signal: AbortSignal): Promise<ToolDispatchOutcome>;
}

export interface ToolRequestInput {
  id: string;
  idempotencyKey: string;
  workspaceId: string;
  sessionId: string;
  sessionThreadId?: string;
  toolUseId: string;
  toolName: string;
  args: unknown;
  concurrency: ToolExecutionConcurrency;
  /** Calls using overlapping resource keys are serialized in admission order. */
  resourceKey?: string;
  createdAt: string;
  availableAt?: string;
}

export interface ToolRequestClaim {
  ownerId: string;
  attemptId: string;
  generation: number;
  claimedAt: string;
  leaseExpiresAt: string;
}

export interface ToolRequestResult {
  status: "succeeded" | "failed";
  content?: unknown;
  isError: boolean;
  /** Set when side effects may have committed (transport loss or expired mutating lease). */
  outcome?: "dispatched_unknown";
  /** Set when an idempotent request hit maxAttempts. */
  exhausted?: boolean;
  completedAt: string;
  /** The request idempotency key that produced this result. */
  idempotencyKey: string;
  /** Fence identity that settled this request; stale retries get `lost`. */
  completedByAttemptId?: string;
  completedByGeneration?: number;
  /** ISO timestamp once canonical `user.tool_result` has been published to the Session. */
  publishedAt?: string | null;
}

export interface ToolRequest extends ToolRequestInput {
  state: ToolRequestState;
  attemptCount: number;
  revision: number;
  claim: ToolRequestClaim | null;
  result: ToolRequestResult | null;
  cancelledAt: string | null;
}

export interface ToolRequestFence {
  requestId: string;
  workspaceId: string;
  sessionId: string;
  attemptId: string;
  ownerId: string;
  generation: number;
  expiresAt: string;
}

export interface PollToolRequests {
  workerId: string;
  now: string;
  leaseTtlMs: number;
  limit?: number;
  /** Maximum concurrent claimed leases allowed within one Session. */
  maxSessionConcurrency?: number;
  /** Maximum attempts before an expired parallel_safe request is marked exhausted. */
  maxAttempts?: number;
  workspaceId?: string;
  sessionId?: string;
  toolNames?: readonly string[];
  excludeToolNames?: readonly string[];
  toolNamePrefixes?: readonly string[];
  excludeToolNamePrefixes?: readonly string[];
  /** Skip the internal `reclaimExpired` pass when the caller just reclaimed expired leases. */
  skipReclaim?: boolean;
}

export interface ReclaimExpiredToolRequests {
  now: string;
  maxAttempts?: number;
  workspaceId?: string;
  sessionId?: string;
}

export interface ReclaimExpiredToolRequestsResult {
  requeued: ToolRequest[];
  unknownOutcome: ToolRequest[];
  exhausted: ToolRequest[];
}

export type PollToolRequestsResult =
  | { type: "claimed"; leases: Array<{ request: ToolRequest; fence: ToolRequestFence }> }
  | { type: "empty" };

export type RenewToolRequestResult =
  | { type: "renewed"; fence: ToolRequestFence }
  | { type: "lost" };

export type CompleteToolRequestResult =
  | { type: "completed"; request: ToolRequest }
  /** A retry from the same committing fence returns the durable result. */
  | { type: "replayed"; request: ToolRequest }
  | { type: "lost" };

export type CancelToolRequestResult =
  | { type: "cancelled"; request: ToolRequest }
  | { type: "already_settled"; request: ToolRequest }
  | { type: "lost" };

export interface ToolRequestStorePort {
  enqueue(input: ToolRequestInput): Promise<
    | { type: "enqueued"; request: ToolRequest }
    | { type: "replayed"; request: ToolRequest }
    | { type: "conflict"; request: ToolRequest }
  >;
  reclaimExpired(input: ReclaimExpiredToolRequests): Promise<ReclaimExpiredToolRequestsResult>;
  poll(input: PollToolRequests): Promise<PollToolRequestsResult>;
  renew(input: {
    fence: ToolRequestFence;
    renewedAt: string;
    leaseTtlMs: number;
  }): Promise<RenewToolRequestResult>;
  complete(input: {
    fence: ToolRequestFence;
    result: Omit<ToolRequestResult, "idempotencyKey" | "completedByAttemptId" | "completedByGeneration" | "publishedAt">;
  }): Promise<CompleteToolRequestResult>;
  cancel(input: {
    requestId: string;
    cancelledAt: string;
    fence?: ToolRequestFence;
  }): Promise<CancelToolRequestResult>;
  cancelSession(input: {
    workspaceId: string;
    sessionId: string;
    sessionThreadId?: string;
    cancelledAt: string;
  }): Promise<ToolRequest[]>;
  listPublishable(input: {
    workspaceId?: string;
    sessionId?: string;
    limit?: number;
  }): Promise<ToolRequest[]>;
  markPublished(input: {
    requestId: string;
    publishedAt: string;
  }): Promise<boolean>;
  find(input: { requestId: string }): Promise<ToolRequest | null>;
}

export interface ToolRequestDispatcherOptions {
  store: ToolRequestStorePort;
  workspaceId: string;
  sessionId: string;
  sessionThreadId?: string;
  requestId?: (input: ToolDispatchInput) => string;
  idempotencyKey?: (input: ToolDispatchInput) => string;
  pollIntervalMs?: number;
  now?: () => string;
  /** CMA mode returns after enqueue so the Session can park and release its model lease. */
  parkAfterEnqueue?: boolean;
  /** Wake a worker after a new durable request is observed. */
  onEnqueued?: (request: ToolRequest) => Promise<void> | void;
}

function dispatcherDelay(milliseconds: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(done, milliseconds);
    const onAbort = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      resolve();
    };
    function done() {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/** Model-loop side of the dispatcher/worker split. Writes one durable request
 * with strictly increasing admission timestamps so a parallel tool batch retains
 * exact assistant source order in the store and in canonical result publication. */
export class ToolRequestDispatcher implements ToolDispatcherPort {
  private readonly now: () => string;
  private readonly pollIntervalMs: number;
  private lastCreatedAtMs = Number.NEGATIVE_INFINITY;
  private enqueueChain: Promise<unknown> = Promise.resolve();

  constructor(private readonly options: ToolRequestDispatcherOptions) {
    if (!options.workspaceId || !options.sessionId) throw new Error("workspaceId and sessionId are required");
    this.now = options.now ?? (() => new Date().toISOString());
    this.pollIntervalMs = options.pollIntervalMs ?? 100;
    if (!Number.isSafeInteger(this.pollIntervalMs) || this.pollIntervalMs <= 0) {
      throw new RangeError("pollIntervalMs must be a positive integer");
    }
  }

  private nextAdmissionIso(nowIso: string): string {
    const currentMs = epoch(nowIso);
    const nextMs = Math.max(currentMs, this.lastCreatedAtMs + 1);
    this.lastCreatedAtMs = nextMs;
    return new Date(nextMs).toISOString();
  }

  async dispatch(input: ToolDispatchInput, signal: AbortSignal): Promise<ToolDispatchOutcome> {
    const id = this.options.requestId?.(input) ?? `${this.options.sessionId}:tool:${input.toolCallId}`;
    const idempotencyKey = this.options.idempotencyKey?.(input) ?? id;
    const rawNowIso = this.now();
    const createdAt = this.nextAdmissionIso(rawNowIso);
    // Commit enqueues in strict synchronous call order so a later parallel call
    // can never become visible to `listPublishable` before an earlier call exists.
    // Keep `availableAt` at the real current clock (`rawNowIso`) rather than the
    // monotonically-bumped `createdAt` so parallel tool calls admitted during a
    // single workerd frozen-clock tick (`Date.now()` constant until I/O) remain
    // immediately claimable (`availableAt <= now`) in both in-memory and SQL stores.
    const enqueuePromise = this.enqueueChain.then(() =>
      this.options.store.enqueue({
        id,
        idempotencyKey,
        workspaceId: this.options.workspaceId,
        sessionId: this.options.sessionId,
        sessionThreadId: this.options.sessionThreadId,
        toolUseId: input.toolCallId,
        toolName: input.toolName,
        args: input.args,
        concurrency: input.concurrency,
        resourceKey: input.resourceKey,
        createdAt,
        availableAt: rawNowIso,
      }));
    this.enqueueChain = enqueuePromise.catch(() => undefined);
    const enqueued = await enqueuePromise;
    if (enqueued.type === "conflict") throw new Error(`Tool request idempotency conflict for ${idempotencyKey}`);
    if (signal.aborted) {
      await this.options.store.cancel({ requestId: id, cancelledAt: this.now() });
      return { status: "failed", isError: true, content: "Tool request dispatch was interrupted" };
    }
    if (enqueued.request.state === "queued" && this.options.onEnqueued) {
      void this.options.onEnqueued(enqueued.request);
    }
    if (this.options.parkAfterEnqueue === true) {
      if (enqueued.type === "replayed" && enqueued.request.state === "completed" && enqueued.request.result !== null) {
        return {
          status: enqueued.request.result.status,
          content: enqueued.request.result.content,
          isError: enqueued.request.result.isError,
          ...(enqueued.request.result.outcome ? { outcome: enqueued.request.result.outcome } : {}),
        };
      }
      return {
        status: "succeeded",
        content: "Tool request queued; waiting for worker result",
        isError: false,
        pending: true,
        requestId: id,
      };
    }
    while (true) {
      const request = await this.options.store.find({ requestId: id });
      if (request?.state === "completed" && request.result !== null) {
        return {
          status: request.result.status,
          content: request.result.content,
          isError: request.result.isError,
          ...(request.result.outcome ? { outcome: request.result.outcome } : {}),
        };
      }
      if (request?.state === "cancelled") {
        return { status: "failed", isError: true, content: "Tool request was cancelled" };
      }
      if (signal.aborted) {
        const cancelled = await this.options.store.cancel({ requestId: id, cancelledAt: this.now() });
        if (cancelled.type === "cancelled") {
          return { status: "failed", isError: true, content: "Tool request was cancelled" };
        }
        return { status: "failed", isError: true, content: "Tool request dispatch was interrupted" };
      }
      await dispatcherDelay(this.pollIntervalMs, signal);
    }
  }
}

function clone<T>(value: T): T {
  return structuredClone(value);
}

function requestFingerprint(input: Pick<ToolRequestInput, "workspaceId" | "sessionId" | "sessionThreadId" | "toolUseId" | "toolName" | "args" | "concurrency" | "resourceKey">): string {
  return JSON.stringify({
    workspaceId: input.workspaceId,
    sessionId: input.sessionId,
    sessionThreadId: input.sessionThreadId,
    toolUseId: input.toolUseId,
    toolName: input.toolName,
    args: input.args,
    concurrency: input.concurrency,
    resourceKey: input.resourceKey,
  });
}

function epoch(value: string): number {
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) throw new Error(`Invalid tool request timestamp ${value}`);
  return parsed;
}

export function toToolRequestFenceRecord(fence: ToolRequestFence): ToolRequestFenceRecord {
  return {
    requestId: fence.requestId,
    workspaceId: fence.workspaceId,
    sessionId: fence.sessionId,
    attemptId: fence.attemptId,
    ownerId: fence.ownerId,
    generation: fence.generation,
    leaseExpiresAtMs: epoch(fence.expiresAt),
  };
}

export function toToolRequestRecord(request: ToolRequest): ToolRequestRecord {
  return {
    id: request.id,
    idempotencyKey: request.idempotencyKey,
    workspaceId: request.workspaceId,
    sessionId: request.sessionId,
    ...(request.sessionThreadId !== undefined ? { sessionThreadId: request.sessionThreadId } : {}),
    toolUseId: request.toolUseId,
    toolName: request.toolName,
    payloadFingerprint: requestFingerprint(request),
    concurrency: request.concurrency,
    ...(request.resourceKey !== undefined ? { resourceKey: request.resourceKey } : {}),
    createdAtMs: epoch(request.createdAt),
    availableAtMs: epoch(request.availableAt ?? request.createdAt),
    state: request.state,
    attemptCount: request.attemptCount,
    revision: request.revision,
    claim: request.claim === null
      ? null
      : {
          ownerId: request.claim.ownerId,
          attemptId: request.claim.attemptId,
          generation: request.claim.generation,
          claimedAtMs: epoch(request.claim.claimedAt),
          leaseExpiresAtMs: epoch(request.claim.leaseExpiresAt),
        },
    result: request.result === null
      ? null
      : {
          status: request.result.status,
          isError: request.result.isError,
          ...(request.result.outcome !== undefined ? { outcome: request.result.outcome } : {}),
          ...(request.result.exhausted !== undefined ? { exhausted: request.result.exhausted } : {}),
          completedAtMs: epoch(request.result.completedAt),
          idempotencyKey: request.result.idempotencyKey,
          ...(request.result.completedByAttemptId !== undefined
            ? { completedByAttemptId: request.result.completedByAttemptId }
            : {}),
          ...(request.result.completedByGeneration !== undefined
            ? { completedByGeneration: request.result.completedByGeneration }
            : {}),
          publishedAtMs: request.result.publishedAt ? epoch(request.result.publishedAt) : null,
        },
    cancelledAtMs: request.cancelledAt === null ? null : epoch(request.cancelledAt),
  };
}

export function buildToolRequestPoolState(
  requests: readonly ToolRequest[],
  options: { readonly maxSessionConcurrency?: number; readonly maxAttempts?: number } = {},
): ToolRequestPoolState {
  const base = initialToolRequestPoolState(options);
  const requestMap = new Map<string, ToolRequestRecord>();
  const idempotencyIndex = new Map<string, string>();
  for (const request of requests) {
    const record = toToolRequestRecord(request);
    requestMap.set(record.id, record);
    idempotencyIndex.set(record.idempotencyKey, record.id);
  }
  return {
    ...base,
    requests: requestMap,
    idempotencyIndex,
  };
}

function defaultContentForRecord(record: ToolRequestRecord): unknown {
  if (record.result?.outcome === "dispatched_unknown") {
    return UNKNOWN_LEASE_EXPIRED_CONTENT;
  }
  if (record.result?.exhausted === true) {
    return EXHAUSTED_TOOL_REQUEST_CONTENT;
  }
  return undefined;
}

function materializeToolRequest(
  record: ToolRequestRecord,
  payload: { readonly args: unknown; readonly hasResultContent: boolean; readonly resultContent?: unknown },
): ToolRequest {
  const resultContent = payload.hasResultContent ? payload.resultContent : defaultContentForRecord(record);
  return {
    id: record.id,
    idempotencyKey: record.idempotencyKey,
    workspaceId: record.workspaceId,
    sessionId: record.sessionId,
    ...(record.sessionThreadId !== undefined ? { sessionThreadId: record.sessionThreadId } : {}),
    toolUseId: record.toolUseId,
    toolName: record.toolName,
    args: clone(payload.args),
    concurrency: record.concurrency,
    ...(record.resourceKey !== undefined ? { resourceKey: record.resourceKey } : {}),
    createdAt: new Date(record.createdAtMs).toISOString(),
    availableAt: new Date(record.availableAtMs).toISOString(),
    state: record.state,
    attemptCount: record.attemptCount,
    revision: record.revision,
    claim: record.claim === null
      ? null
      : {
          ownerId: record.claim.ownerId,
          attemptId: record.claim.attemptId,
          generation: record.claim.generation,
          claimedAt: new Date(record.claim.claimedAtMs).toISOString(),
          leaseExpiresAt: new Date(record.claim.leaseExpiresAtMs).toISOString(),
        },
    result: record.result === null
      ? null
      : {
          status: record.result.status,
          ...(resultContent !== undefined ? { content: clone(resultContent) } : {}),
          isError: record.result.isError,
          ...(record.result.outcome !== undefined ? { outcome: record.result.outcome } : {}),
          ...(record.result.exhausted !== undefined ? { exhausted: record.result.exhausted } : {}),
          completedAt: new Date(record.result.completedAtMs).toISOString(),
          idempotencyKey: record.result.idempotencyKey,
          ...(record.result.completedByAttemptId !== undefined
            ? { completedByAttemptId: record.result.completedByAttemptId }
            : {}),
          ...(record.result.completedByGeneration !== undefined
            ? { completedByGeneration: record.result.completedByGeneration }
            : {}),
          publishedAt: record.result.publishedAtMs === null
            ? null
            : new Date(record.result.publishedAtMs).toISOString(),
        },
    cancelledAt: record.cancelledAtMs === null ? null : new Date(record.cancelledAtMs).toISOString(),
  };
}

/**
 * Deterministic in-memory implementation backed directly by Ring-1 `stepToolRequestPool`
 * for conformance tests and local development. Production adapters preserve the same
 * compare-and-set and admission-order boundaries across D1, PostgreSQL, and MySQL.
 */
export class InMemoryToolRequestStore implements ToolRequestStorePort {
  // Keep a single mutable box reference so shallow Object.assign decorators share live state.
  private readonly storeState: { pool: ToolRequestPoolState } = {
    pool: initialToolRequestPoolState(),
  };
  private readonly payloads = new Map<string, { args: unknown; hasResultContent: boolean; resultContent?: unknown }>();

  private materialize(record: ToolRequestRecord): ToolRequest {
    const payload = this.payloads.get(record.id) ?? { args: undefined, hasResultContent: false };
    return materializeToolRequest(record, payload);
  }

  private findConflictingRequest(input: ToolRequestInput): ToolRequest {
    const existingByIdemId = this.storeState.pool.idempotencyIndex.get(input.idempotencyKey);
    if (existingByIdemId !== undefined) {
      const existing = this.storeState.pool.requests.get(existingByIdemId);
      if (existing) return this.materialize(existing);
    }
    const existingById = this.storeState.pool.requests.get(input.id);
    if (existingById) return this.materialize(existingById);
    throw new Error("Tool request conflict without existing record");
  }

  async enqueue(input: ToolRequestInput) {
    const createdAtMs = epoch(input.createdAt);
    const availableAtMs = epoch(input.availableAt ?? input.createdAt);
    const step = stepToolRequestPool(this.storeState.pool, {
      type: "enqueue",
      id: input.id,
      idempotencyKey: input.idempotencyKey,
      workspaceId: input.workspaceId,
      sessionId: input.sessionId,
      ...(input.sessionThreadId !== undefined ? { sessionThreadId: input.sessionThreadId } : {}),
      toolUseId: input.toolUseId,
      toolName: input.toolName,
      payloadFingerprint: requestFingerprint(input),
      concurrency: input.concurrency,
      ...(input.resourceKey !== undefined ? { resourceKey: input.resourceKey } : {}),
      createdAtMs,
      availableAtMs,
    });
    if (!step.ok) {
      return { type: "conflict" as const, request: this.findConflictingRequest(input) };
    }
    this.storeState.pool = step.state;
    const effect = step.effects[0]!;
    if (effect.type === "enqueued") {
      this.payloads.set(input.id, { args: clone(input.args), hasResultContent: false });
      return { type: "enqueued" as const, request: this.materialize(effect.request) };
    }
    if (effect.type === "enqueue_replayed") {
      return { type: "replayed" as const, request: this.materialize(effect.request) };
    }
    throw new Error(`Unexpected enqueue FSM effect: ${effect.type}`);
  }

  async reclaimExpired(input: ReclaimExpiredToolRequests): Promise<ReclaimExpiredToolRequestsResult> {
    const nowMs = epoch(input.now);
    const maxAttempts = input.maxAttempts ?? DEFAULT_MAX_TOOL_REQUEST_ATTEMPTS;
    if (!Number.isSafeInteger(maxAttempts) || maxAttempts <= 0) {
      throw new RangeError("maxAttempts must be a positive integer");
    }
    const step = stepToolRequestPool(this.storeState.pool, {
      type: "reclaim_expired",
      nowMs,
      maxAttempts,
      ...(input.workspaceId !== undefined ? { workspaceId: input.workspaceId } : {}),
      ...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
    });
    if (!step.ok) {
      throw new RangeError("maxAttempts must be a positive integer");
    }
    this.storeState.pool = step.state;
    const requeued: ToolRequest[] = [];
    const unknownOutcome: ToolRequest[] = [];
    const exhausted: ToolRequest[] = [];
    for (const effect of step.effects) {
      if (effect.type === "reclaimed_requeued") {
        requeued.push(this.materialize(effect.request));
      } else if (effect.type === "reclaimed_unknown_outcome") {
        const payload = this.payloads.get(effect.request.id);
        if (payload) {
          payload.hasResultContent = false;
          payload.resultContent = undefined;
        }
        unknownOutcome.push(this.materialize(effect.request));
      } else if (effect.type === "reclaimed_exhausted") {
        const payload = this.payloads.get(effect.request.id);
        if (payload) {
          payload.hasResultContent = false;
          payload.resultContent = undefined;
        }
        exhausted.push(this.materialize(effect.request));
      }
    }
    return { requeued, unknownOutcome, exhausted };
  }

  async poll(input: PollToolRequests): Promise<PollToolRequestsResult> {
    const nowMs = epoch(input.now);
    if (!Number.isSafeInteger(input.leaseTtlMs) || input.leaseTtlMs <= 0) {
      throw new RangeError("leaseTtlMs must be a positive integer");
    }
    const limit = input.limit ?? 1;
    if (!Number.isSafeInteger(limit) || limit <= 0) {
      throw new RangeError("limit must be a positive integer");
    }
    if (
      input.maxSessionConcurrency !== undefined
      && (!Number.isSafeInteger(input.maxSessionConcurrency) || input.maxSessionConcurrency <= 0)
    ) {
      throw new RangeError("maxSessionConcurrency must be a positive integer");
    }
    if (
      input.maxAttempts !== undefined
      && (!Number.isSafeInteger(input.maxAttempts) || input.maxAttempts <= 0)
    ) {
      throw new RangeError("maxAttempts must be a positive integer");
    }
    const step = stepToolRequestPool(this.storeState.pool, {
      type: "poll",
      workerId: input.workerId,
      nowMs,
      leaseTtlMs: input.leaseTtlMs,
      limit,
      ...(input.maxSessionConcurrency !== undefined ? { maxSessionConcurrency: input.maxSessionConcurrency } : {}),
      ...(input.maxAttempts !== undefined ? { maxAttempts: input.maxAttempts } : {}),
      ...(input.workspaceId !== undefined ? { workspaceId: input.workspaceId } : {}),
      ...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
      ...(input.toolNames !== undefined ? { toolNames: input.toolNames } : {}),
      ...(input.excludeToolNames !== undefined ? { excludeToolNames: input.excludeToolNames } : {}),
      ...(input.toolNamePrefixes !== undefined ? { toolNamePrefixes: input.toolNamePrefixes } : {}),
      ...(input.excludeToolNamePrefixes !== undefined
        ? { excludeToolNamePrefixes: input.excludeToolNamePrefixes }
        : {}),
      ...(input.skipReclaim !== undefined ? { skipReclaim: input.skipReclaim } : {}),
    });
    if (!step.ok) {
      return { type: "empty" };
    }
    this.storeState.pool = step.state;
    const leases: Array<{ request: ToolRequest; fence: ToolRequestFence }> = [];
    for (const effect of step.effects) {
      if (effect.type === "reclaimed_unknown_outcome" || effect.type === "reclaimed_exhausted") {
        const payload = this.payloads.get(effect.request.id);
        if (payload) {
          payload.hasResultContent = false;
          payload.resultContent = undefined;
        }
      } else if (effect.type === "claimed") {
        const request = this.materialize(effect.request);
        leases.push({
          request,
          fence: {
            requestId: effect.fence.requestId,
            workspaceId: effect.fence.workspaceId,
            sessionId: effect.fence.sessionId,
            attemptId: effect.fence.attemptId,
            ownerId: effect.fence.ownerId,
            generation: effect.fence.generation,
            expiresAt: new Date(effect.fence.leaseExpiresAtMs).toISOString(),
          },
        });
      }
    }
    return leases.length === 0 ? { type: "empty" } : { type: "claimed", leases };
  }

  async renew(input: { fence: ToolRequestFence; renewedAt: string; leaseTtlMs: number }): Promise<RenewToolRequestResult> {
    if (!Number.isSafeInteger(input.leaseTtlMs) || input.leaseTtlMs <= 0) {
      throw new RangeError("leaseTtlMs must be a positive integer");
    }
    const step = stepToolRequestPool(this.storeState.pool, {
      type: "renew",
      fence: toToolRequestFenceRecord(input.fence),
      renewedAtMs: epoch(input.renewedAt),
      leaseTtlMs: input.leaseTtlMs,
    });
    if (!step.ok) return { type: "lost" };
    this.storeState.pool = step.state;
    const effect = step.effects[0];
    if (!effect || effect.type !== "renewed") return { type: "lost" };
    return {
      type: "renewed",
      fence: { ...input.fence, expiresAt: new Date(effect.fence.leaseExpiresAtMs).toISOString() },
    };
  }

  async complete(input: {
    fence: ToolRequestFence;
    result: Omit<ToolRequestResult, "idempotencyKey" | "completedByAttemptId" | "completedByGeneration" | "publishedAt">;
  }): Promise<CompleteToolRequestResult> {
    const step = stepToolRequestPool(this.storeState.pool, {
      type: "complete",
      fence: toToolRequestFenceRecord(input.fence),
      status: input.result.status,
      isError: input.result.isError,
      completedAtMs: epoch(input.result.completedAt),
      ...(input.result.outcome !== undefined ? { outcome: input.result.outcome } : {}),
      ...(input.result.exhausted !== undefined ? { exhausted: input.result.exhausted } : {}),
    });
    if (!step.ok) return { type: "lost" };
    this.storeState.pool = step.state;
    const effect = step.effects[0];
    if (!effect) return { type: "lost" };
    if (effect.type === "complete_replayed") {
      return { type: "replayed", request: this.materialize(effect.request) };
    }
    if (effect.type === "completed") {
      const payload = this.payloads.get(effect.request.id);
      if (payload) {
        if (input.result.content !== undefined) {
          payload.hasResultContent = true;
          payload.resultContent = clone(input.result.content);
        } else {
          payload.hasResultContent = false;
          payload.resultContent = undefined;
        }
      }
      return { type: "completed", request: this.materialize(effect.request) };
    }
    return { type: "lost" };
  }

  async cancel(input: { requestId: string; cancelledAt: string; fence?: ToolRequestFence }): Promise<CancelToolRequestResult> {
    const step = stepToolRequestPool(this.storeState.pool, {
      type: "cancel",
      requestId: input.requestId,
      cancelledAtMs: epoch(input.cancelledAt),
      ...(input.fence !== undefined ? { fence: toToolRequestFenceRecord(input.fence) } : {}),
    });
    if (!step.ok) return { type: "lost" };
    this.storeState.pool = step.state;
    const effect = step.effects[0];
    if (!effect) return { type: "lost" };
    if (effect.type === "already_settled") {
      return { type: "already_settled", request: this.materialize(effect.request) };
    }
    if (effect.type === "cancelled") {
      return { type: "cancelled", request: this.materialize(effect.request) };
    }
    return { type: "lost" };
  }

  async cancelSession(input: {
    workspaceId: string;
    sessionId: string;
    sessionThreadId?: string;
    cancelledAt: string;
  }): Promise<ToolRequest[]> {
    const step = stepToolRequestPool(this.storeState.pool, {
      type: "cancel_session",
      workspaceId: input.workspaceId,
      sessionId: input.sessionId,
      ...(input.sessionThreadId !== undefined ? { sessionThreadId: input.sessionThreadId } : {}),
      cancelledAtMs: epoch(input.cancelledAt),
    });
    if (!step.ok) return [];
    this.storeState.pool = step.state;
    return step.effects
      .filter((effect): effect is Extract<typeof effect, { type: "cancelled" }> => effect.type === "cancelled")
      .map((effect) => this.materialize(effect.request));
  }

  async listPublishable(input: {
    workspaceId?: string;
    sessionId?: string;
    limit?: number;
  } = {}): Promise<ToolRequest[]> {
    const selected = selectPublishableItems(
      [...this.storeState.pool.requests.values()],
      (record) => record.state === "completed" && record.result !== null && record.result.publishedAtMs === null,
      input,
    );
    return selected.map((record) => this.materialize(record));
  }

  async markPublished(input: { requestId: string; publishedAt: string }): Promise<boolean> {
    const step = stepToolRequestPool(this.storeState.pool, {
      type: "mark_published",
      requestId: input.requestId,
      publishedAtMs: epoch(input.publishedAt),
    });
    if (!step.ok) return false;
    this.storeState.pool = step.state;
    return true;
  }

  async find(input: { requestId: string }): Promise<ToolRequest | null> {
    const record = this.storeState.pool.requests.get(input.requestId);
    return record === undefined ? null : this.materialize(record);
  }
}

export interface FencedResourceLock {
  readonly attemptId: string;
  readonly generation: number;
  readonly acquiredAtMs: number;
  readonly waitMs: number;
  release(): void;
}

interface ActiveResourceHolder {
  request: ToolRequestScopeLike;
  attemptId: string;
  generation: number;
  released: boolean;
}

interface WaitingResourceLock {
  request: ToolRequestScopeLike;
  attemptId: string;
  generation: number;
  startedAtMs: number;
  resolve: (lock: FencedResourceLock) => void;
  reject: (error: Error) => void;
  cleanup: () => void;
}

/**
 * In-worker per-session fenced resource lock table.
 * Every lock is bound to an attemptId + generation and released immediately on
 * completion, abort, or lease loss so stale workers never retain local locks.
 */
export class FencedResourceLockTable {
  private readonly active: ActiveResourceHolder[] = [];
  private readonly waiters: WaitingResourceLock[] = [];

  async acquire(input: {
    request: ToolRequestScopeLike;
    fence: Pick<ToolRequestFence, "attemptId" | "generation">;
    timeoutMs: number;
    signal: AbortSignal;
    nowMs?: () => number;
  }): Promise<FencedResourceLock> {
    const nowMs = input.nowMs ?? (() => Date.now());
    const startedAtMs = nowMs();
    if (input.signal.aborted) {
      throw new Error("Tool resource lock acquisition aborted");
    }
    if (this.canGrant(input.request, [])) {
      return this.grant(input.request, input.fence.attemptId, input.fence.generation, startedAtMs, nowMs());
    }
    return new Promise<FencedResourceLock>((resolve, reject) => {
      const cleanup = () => {
        if (timer !== undefined) clearTimeout(timer);
        input.signal.removeEventListener("abort", onAbort);
        const index = this.waiters.indexOf(waiter);
        if (index >= 0) this.waiters.splice(index, 1);
      };
      const onAbort = () => {
        cleanup();
        reject(new Error("Tool resource lock acquisition aborted"));
        this.pump(nowMs);
      };
      const timer = setTimeout(() => {
        cleanup();
        const error = new Error(`Timed out waiting ${input.timeoutMs}ms for tool resource lock`);
        error.name = "ToolResourceLockTimeoutError";
        reject(error);
        this.pump(nowMs);
      }, input.timeoutMs);
      const waiter: WaitingResourceLock = {
        request: input.request,
        attemptId: input.fence.attemptId,
        generation: input.fence.generation,
        startedAtMs,
        resolve,
        reject,
        cleanup,
      };
      this.waiters.push(waiter);
      input.signal.addEventListener("abort", onAbort, { once: true });
    });
  }

  /** Force-release any lock held by a fence whose lease was lost. */
  releaseFence(attemptId: string, generation: number): void {
    let removed = false;
    for (let index = this.active.length - 1; index >= 0; index -= 1) {
      const holder = this.active[index]!;
      if (holder.attemptId === attemptId && holder.generation === generation) {
        holder.released = true;
        this.active.splice(index, 1);
        removed = true;
      }
    }
    if (removed) this.pump(() => Date.now());
  }

  get activeCount(): number {
    return this.active.length;
  }

  private canGrant(candidate: ToolRequestScopeLike, earlierWaiters: readonly WaitingResourceLock[]): boolean {
    for (const holder of this.active) {
      if (toolRequestsConflict(candidate, holder.request)) return false;
    }
    for (const waiter of earlierWaiters) {
      if (toolRequestsConflict(candidate, waiter.request)) return false;
    }
    return true;
  }

  private grant(
    request: ToolRequestScopeLike,
    attemptId: string,
    generation: number,
    startedAtMs: number,
    acquiredAtMs: number,
  ): FencedResourceLock {
    const holder: ActiveResourceHolder = { request, attemptId, generation, released: false };
    this.active.push(holder);
    return {
      attemptId,
      generation,
      acquiredAtMs,
      waitMs: Math.max(0, acquiredAtMs - startedAtMs),
      release: () => {
        if (holder.released) return;
        holder.released = true;
        const index = this.active.indexOf(holder);
        if (index >= 0) this.active.splice(index, 1);
        this.pump(() => Date.now());
      },
    };
  }

  private pump(nowMs: () => number): void {
    const earlier: WaitingResourceLock[] = [];
    for (let index = 0; index < this.waiters.length; ) {
      const waiter = this.waiters[index]!;
      if (this.canGrant(waiter.request, earlier)) {
        waiter.cleanup();
        waiter.resolve(this.grant(waiter.request, waiter.attemptId, waiter.generation, waiter.startedAtMs, nowMs()));
      } else {
        earlier.push(waiter);
        index += 1;
      }
    }
  }
}

export interface ToolWorkerMetricsSnapshot {
  claimedTotal: number;
  completedTotal: number;
  failedTotal: number;
  redeliveries: number;
  unknownOutcomes: number;
  exhaustedRequests: number;
  staleResultRejections: number;
  lockTimeouts: number;
  activeConcurrency: number;
  peakConcurrency: number;
  maxClaimAgeMs: number;
  lastQueueWaitMs: number;
  lastLockWaitMs: number;
  totalQueueWaitMs: number;
  totalLockWaitMs: number;
}

export interface ToolWorkerMetricEvent {
  type:
    | "claimed"
    | "lock_acquired"
    | "lock_timeout"
    | "completed"
    | "redelivered"
    | "unknown_outcome"
    | "exhausted"
    | "stale_result_rejected"
    | "published";
  requestId?: string;
  sessionId?: string;
  toolName?: string;
  concurrency?: ToolExecutionConcurrency;
  queueWaitMs?: number;
  lockWaitMs?: number;
  activeConcurrency?: number;
}

type ToolPollScope = Pick<
  PollToolRequests,
  "workspaceId" | "sessionId" | "toolNames" | "excludeToolNames" | "toolNamePrefixes" | "excludeToolNamePrefixes"
>;

export interface ToolRequestWorkerOptions {
  store: ToolRequestStorePort;
  workerId: string;
  leaseTtlMs: number;
  /** Worker-wide concurrent execution cap (also bounds each poll batch). */
  pollLimit?: number;
  /** Per-session concurrent execution cap. */
  maxSessionConcurrency?: number;
  /** Maximum wait for the local fenced resource lock before failing the attempt. */
  resourceLockTimeoutMs?: number;
  /** Maximum attempts before an expired parallel_safe request is marked exhausted. */
  maxAttempts?: number;
  /** Initial poll delay when idle; backs off up to `maxPollIntervalMs`. */
  pollIntervalMs?: number;
  maxPollIntervalMs?: number;
  now?: () => string;
  execute: (
    request: ToolRequest,
    signal: AbortSignal,
    fence: ToolRequestFence,
  ) => Promise<Pick<ToolRequestResult, "status" | "content" | "isError" | "outcome">>;
  /** Report recoverable errors from the continuous worker. */
  onError?: (error: Error) => void;
  /** Called in admission order within each thread. */
  onCompleted?: (request: ToolRequest) => Promise<void> | void;
  onMetric?: (event: ToolWorkerMetricEvent) => void;
}

function sleepWithSignalAndWake(
  milliseconds: number,
  signal: AbortSignal,
  registerWake: (wake: () => void) => () => void,
): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(done, milliseconds);
    const unregisterWake = registerWake(done);
    const onAbort = () => done();
    function done() {
      clearTimeout(timer);
      unregisterWake();
      signal.removeEventListener("abort", onAbort);
      resolve();
    }
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Polls durable tool requests, executes claimed leases under fenced resource
 * locks, and publishes canonical `user.tool_result` receipts in strict
 * admission order. The store owns cross-worker admission and fencing.
 */
export class ToolRequestWorker {
  private readonly options: Required<
    Pick<
      ToolRequestWorkerOptions,
      "pollLimit" | "maxSessionConcurrency" | "resourceLockTimeoutMs" | "maxAttempts" | "pollIntervalMs" | "maxPollIntervalMs"
    >
  > & ToolRequestWorkerOptions;
  private readonly now: () => string;
  private readonly locks = new FencedResourceLockTable();
  private readonly activeExecutions = new Map<string, {
    request: ToolRequest;
    fence: ToolRequestFence;
    claimedAtMs: number;
    controller: AbortController;
  }>();
  private readonly wakeListeners = new Set<() => void>();
  // Bounded ticks (including Cloudflare queue delivery) await their own receipts.
  private publishChain: Promise<void> = Promise.resolve();
  private readonly metricsState = {
    claimedTotal: 0,
    completedTotal: 0,
    failedTotal: 0,
    redeliveries: 0,
    unknownOutcomes: 0,
    exhaustedRequests: 0,
    staleResultRejections: 0,
    lockTimeouts: 0,
    peakConcurrency: 0,
    lastQueueWaitMs: 0,
    lastLockWaitMs: 0,
    totalQueueWaitMs: 0,
    totalLockWaitMs: 0,
  };

  constructor(options: ToolRequestWorkerOptions) {
    if (!options.workerId) throw new Error("workerId is required");
    if (!Number.isSafeInteger(options.leaseTtlMs) || options.leaseTtlMs <= 0) {
      throw new RangeError("leaseTtlMs must be a positive integer");
    }
    const pollLimit = options.pollLimit ?? 8;
    const maxSessionConcurrency = options.maxSessionConcurrency ?? 4;
    const resourceLockTimeoutMs = options.resourceLockTimeoutMs ?? 30_000;
    const maxAttempts = options.maxAttempts ?? DEFAULT_MAX_TOOL_REQUEST_ATTEMPTS;
    const pollIntervalMs = options.pollIntervalMs ?? 100;
    const maxPollIntervalMs = options.maxPollIntervalMs ?? Math.max(pollIntervalMs, 1_000);
    if (!Number.isSafeInteger(pollLimit) || pollLimit <= 0) throw new RangeError("pollLimit must be a positive integer");
    if (!Number.isSafeInteger(maxSessionConcurrency) || maxSessionConcurrency <= 0) {
      throw new RangeError("maxSessionConcurrency must be a positive integer");
    }
    if (!Number.isSafeInteger(resourceLockTimeoutMs) || resourceLockTimeoutMs <= 0) {
      throw new RangeError("resourceLockTimeoutMs must be a positive integer");
    }
    if (!Number.isSafeInteger(maxAttempts) || maxAttempts <= 0) {
      throw new RangeError("maxAttempts must be a positive integer");
    }
    if (!Number.isSafeInteger(pollIntervalMs) || pollIntervalMs <= 0) {
      throw new RangeError("pollIntervalMs must be a positive integer");
    }
    if (!Number.isSafeInteger(maxPollIntervalMs) || maxPollIntervalMs < pollIntervalMs) {
      throw new RangeError("maxPollIntervalMs must be >= pollIntervalMs");
    }
    this.options = {
      ...options,
      pollLimit,
      maxSessionConcurrency,
      resourceLockTimeoutMs,
      maxAttempts,
      pollIntervalMs,
      maxPollIntervalMs,
    };
    this.now = options.now ?? (() => new Date().toISOString());
  }

  /** Interrupt idle backoff immediately after a wake-up hint. */
  wake(): void {
    for (const listener of [...this.wakeListeners]) listener();
  }

  /** Abort in-flight local executions for a cancelled or interrupted Session. */
  abortSession(scope: { workspaceId: string; sessionId: string; sessionThreadId?: string }): void {
    for (const entry of this.activeExecutions.values()) {
      if (entry.request.workspaceId !== scope.workspaceId || entry.request.sessionId !== scope.sessionId) continue;
      if (scope.sessionThreadId !== undefined && (entry.request.sessionThreadId ?? "sthr_primary") !== scope.sessionThreadId) {
        continue;
      }
      entry.controller.abort(new Error("Session tool execution cancelled"));
      this.locks.releaseFence(entry.fence.attemptId, entry.fence.generation);
    }
  }

  getMetrics(): ToolWorkerMetricsSnapshot {
    const nowMs = epoch(this.now());
    let maxClaimAgeMs = 0;
    for (const entry of this.activeExecutions.values()) {
      maxClaimAgeMs = Math.max(maxClaimAgeMs, Math.max(0, nowMs - entry.claimedAtMs));
    }
    return {
      ...this.metricsState,
      activeConcurrency: this.activeExecutions.size,
      maxClaimAgeMs,
    };
  }

  async run(signal: AbortSignal): Promise<void> {
    let delayMs = this.options.pollIntervalMs;
    let retryMs = this.options.pollIntervalMs;
    const inFlight = new Set<Promise<void>>();
    const report = (error: unknown) => {
      if (signal.aborted) return;
      try {
        this.options.onError?.(error instanceof Error ? error : new Error(String(error)));
      } catch {
        // An observer must not terminate the worker.
      }
    };
    // Delivery has its own concurrency budget, independent of execution slots.
    const publisher = this.options.onCompleted && new ToolReceiptPublisher({
      store: this.options.store, signal, report, limit: 8,
      wake: () => this.wake(),
      send: (request) => this.publishReceipt(request),
    });
    try {
      while (!signal.aborted) {
        let batch;
        try {
          batch = await this.claimAndStart(signal, {}, "background");
        } catch (error) {
          report(error);
          // Wake hints cannot bypass the outage backoff. Shutdown can.
          await dispatcherDelay(retryMs, signal);
          retryMs = Math.min(this.options.maxPollIntervalMs, retryMs * 2);
          continue;
        }
        retryMs = this.options.pollIntervalMs;
        const { didWork, started } = batch;
        for (const task of started) {
          const observed = task.catch(report);
          inFlight.add(observed);
          void observed.then(() => {
            inFlight.delete(observed);
            this.wake();
          });
        }
        publisher?.poll();
        if (didWork) {
          delayMs = this.options.pollIntervalMs;
          // If slots remain, loop immediately to pick up newly-eligible work;
          // when full, wait for a completion wake or backoff before re-polling.
          if (this.activeExecutions.size < this.options.pollLimit && started.length > 0) {
            continue;
          }
        }
        await sleepWithSignalAndWake(delayMs, signal, (listener) => {
          this.wakeListeners.add(listener);
          return () => this.wakeListeners.delete(listener);
        });
        if (!didWork) {
          delayMs = Math.min(this.options.maxPollIntervalMs, delayMs * 2);
        }
      }
    } finally {
      await Promise.allSettled(inFlight);
      await publisher?.stop();
    }
  }

  /** Reclaim expired leases, claim up to available concurrency slots, launch
   * those executions without blocking on their completion, and drain any
   * already-publishable results. */
  async pollAndStart(
    signal: AbortSignal,
    scope: ToolPollScope = {},
  ): Promise<{ didWork: boolean; started: Promise<void>[] }> {
    const batch = await this.claimAndStart(signal, scope, "inline");
    if (signal.aborted) return batch;
    const published = await this.drainPublishable(scope);
    return { didWork: batch.didWork || published > 0, started: batch.started };
  }

  private async claimAndStart(
    signal: AbortSignal,
    scope: ToolPollScope,
    delivery: "inline" | "background",
  ): Promise<{ didWork: boolean; started: Promise<void>[] }> {
    if (signal.aborted) return { didWork: false, started: [] };
    let didWork = false;
    const reclaimed = await this.options.store.reclaimExpired({
      now: this.now(),
      maxAttempts: this.options.maxAttempts,
      workspaceId: scope.workspaceId,
      sessionId: scope.sessionId,
    });
    for (const item of reclaimed.requeued) {
      didWork = true;
      this.metricsState.redeliveries += 1;
      this.emitMetric({
        type: "redelivered",
        requestId: item.id,
        sessionId: item.sessionId,
        toolName: item.toolName,
        concurrency: item.concurrency,
      });
    }
    for (const item of reclaimed.unknownOutcome) {
      didWork = true;
      this.metricsState.unknownOutcomes += 1;
      this.emitMetric({
        type: "unknown_outcome",
        requestId: item.id,
        sessionId: item.sessionId,
        toolName: item.toolName,
        concurrency: item.concurrency,
      });
    }
    for (const item of reclaimed.exhausted) {
      didWork = true;
      this.metricsState.exhaustedRequests += 1;
      this.emitMetric({
        type: "exhausted",
        requestId: item.id,
        sessionId: item.sessionId,
        toolName: item.toolName,
        concurrency: item.concurrency,
      });
    }
    const started: Promise<void>[] = [];
    const available = Math.max(0, this.options.pollLimit - this.activeExecutions.size);
    if (available > 0) {
      const claimed = await this.options.store.poll({
        workerId: this.options.workerId,
        now: this.now(),
        leaseTtlMs: this.options.leaseTtlMs,
        limit: available,
        maxSessionConcurrency: this.options.maxSessionConcurrency,
        maxAttempts: this.options.maxAttempts,
        skipReclaim: true,
        ...scope,
      });
      if (claimed.type === "claimed") {
        didWork = true;
        for (const lease of claimed.leases) {
          started.push(this.executeLease(lease, signal, delivery));
        }
      }
    }
    return { didWork, started };
  }

  /** Execute one bounded poll + reclaim + ordered-publication tick and await
   * the leases started by this tick. */
  async runOnce(
    signal: AbortSignal,
    scope: ToolPollScope = {},
  ): Promise<boolean> {
    const { didWork, started } = await this.pollAndStart(signal, scope);
    if (started.length > 0) {
      await Promise.all(started);
      await this.drainPublishable(scope);
    }
    return didWork;
  }

  /** Publish completed requests strictly in admission order. Serialized per
   * worker so concurrent lease completions cannot interleave publication order. */
  async drainPublishable(
    scope: Pick<PollToolRequests, "workspaceId" | "sessionId"> = {},
  ): Promise<number> {
    if (!this.options.onCompleted) return 0;
    let published = 0;
    const step = this.publishChain.catch(() => undefined).then(async () => {
      const ready = await this.options.store.listPublishable({
        workspaceId: scope.workspaceId,
        sessionId: scope.sessionId,
      });
      for (const request of ready) {
        await this.publishReceipt(request);
        published += 1;
      }
    });
    this.publishChain = step;
    await step;
    return published;
  }

  private async publishReceipt(request: ToolRequest): Promise<void> {
    await this.options.onCompleted!(request);
    const acknowledged = await this.options.store.markPublished({
      requestId: request.id,
      publishedAt: this.now(),
    });
    if (!acknowledged) throw new Error("Tool receipt acknowledgement failed");
    this.emitMetric({
      type: "published",
      requestId: request.id,
      sessionId: request.sessionId,
      toolName: request.toolName,
      concurrency: request.concurrency,
    });
  }

  private emitMetric(event: ToolWorkerMetricEvent): void {
    try {
      this.options.onMetric?.(event);
    } catch {
      // Metrics callbacks must never break tool worker execution.
    }
  }

  private async executeLease(
    lease: { request: ToolRequest; fence: ToolRequestFence },
    shutdownSignal: AbortSignal,
    delivery: "inline" | "background",
  ): Promise<void> {
    let fence = lease.fence;
    let lost = false;
    const executionController = new AbortController();
    const stop = () => {
      executionController.abort(new Error("Tool request lease lost"));
      this.locks.releaseFence(fence.attemptId, fence.generation);
    };
    if (shutdownSignal.aborted) return;
    shutdownSignal.addEventListener("abort", stop, { once: true });
    const claimedAtMs = epoch(lease.request.claim?.claimedAt ?? this.now());
    const queueWaitMs = Math.max(0, claimedAtMs - epoch(lease.request.createdAt));
    this.metricsState.claimedTotal += 1;
    this.metricsState.lastQueueWaitMs = queueWaitMs;
    this.metricsState.totalQueueWaitMs += queueWaitMs;
    const activeEntry = {
      request: lease.request,
      fence,
      claimedAtMs,
      controller: executionController,
    };
    this.activeExecutions.set(fence.attemptId, activeEntry);
    this.metricsState.peakConcurrency = Math.max(this.metricsState.peakConcurrency, this.activeExecutions.size);
    this.emitMetric({
      type: "claimed",
      requestId: lease.request.id,
      sessionId: lease.request.sessionId,
      toolName: lease.request.toolName,
      concurrency: lease.request.concurrency,
      queueWaitMs,
      activeConcurrency: this.activeExecutions.size,
    });

    const heartbeatInterval = Math.max(1, Math.floor(this.options.leaseTtlMs / 3));
    let heartbeatStopped = false;
    let heartbeatTimer: ReturnType<typeof setTimeout> | null = null;
    let renewing: Promise<void> | null = null;
    const stopHeartbeat = (): void => {
      heartbeatStopped = true;
      if (heartbeatTimer !== null) {
        clearTimeout(heartbeatTimer);
        heartbeatTimer = null;
      }
    };
    const scheduleHeartbeat = (): void => {
      if (heartbeatStopped || lost || executionController.signal.aborted || shutdownSignal.aborted) return;
      heartbeatTimer = setTimeout(() => {
        heartbeatTimer = null;
        if (heartbeatStopped || lost || executionController.signal.aborted || shutdownSignal.aborted) return;
        const currentFence = fence;
        const task = this.options.store.renew({
          fence: currentFence,
          renewedAt: this.now(),
          leaseTtlMs: this.options.leaseTtlMs,
        }).then((renewed) => {
          if (renewed.type === "lost") {
            lost = true;
            this.metricsState.staleResultRejections += 1;
            this.emitMetric({
              type: "stale_result_rejected",
              requestId: lease.request.id,
              sessionId: lease.request.sessionId,
              toolName: lease.request.toolName,
              concurrency: lease.request.concurrency,
            });
            stop();
          } else {
            fence = renewed.fence;
            activeEntry.fence = renewed.fence;
          }
        }).catch(() => {
          lost = true;
          stop();
        }).finally(() => {
          if (renewing === task) renewing = null;
          scheduleHeartbeat();
        });
        renewing = task;
      }, heartbeatInterval);
    };
    scheduleHeartbeat();

    let resourceLock: FencedResourceLock | null = null;
    try {
      let result: Pick<ToolRequestResult, "status" | "content" | "isError" | "outcome">;
      try {
        resourceLock = await this.locks.acquire({
          request: lease.request,
          fence,
          timeoutMs: this.options.resourceLockTimeoutMs,
          signal: executionController.signal,
          nowMs: () => epoch(this.now()),
        });
        this.metricsState.lastLockWaitMs = resourceLock.waitMs;
        this.metricsState.totalLockWaitMs += resourceLock.waitMs;
        this.emitMetric({
          type: "lock_acquired",
          requestId: lease.request.id,
          sessionId: lease.request.sessionId,
          toolName: lease.request.toolName,
          concurrency: lease.request.concurrency,
          lockWaitMs: resourceLock.waitMs,
        });
        result = await this.options.execute(lease.request, executionController.signal, fence);
      } catch (error) {
        if (error instanceof Error && error.name === "ToolResourceLockTimeoutError") {
          this.metricsState.lockTimeouts += 1;
          this.emitMetric({
            type: "lock_timeout",
            requestId: lease.request.id,
            sessionId: lease.request.sessionId,
            toolName: lease.request.toolName,
            concurrency: lease.request.concurrency,
          });
        }
        if (
          error instanceof Error
          && (error.name === "SessionExecutionLostError" || error.name === "ExecutionFenceLostError")
        ) {
          lost = true;
          result = { status: "failed", isError: true, content: error.message };
        } else {
          const dispatchedUnknown = error !== null && typeof error === "object" &&
            "outcome" in error && (error as { outcome?: unknown }).outcome === "dispatched_unknown";
          result = {
            status: "failed",
            isError: true,
            ...(dispatchedUnknown ? { outcome: "dispatched_unknown" as const } : {}),
            content: error instanceof Error ? error.message : String(error),
          };
        }
      }
      // Stop scheduling further renewals and await any in-flight renewal so
      // `complete()` always presents the latest post-renewal fence.
      stopHeartbeat();
      if (renewing !== null) await renewing;
      if (shutdownSignal.aborted || executionController.signal.aborted || lost) return;
      if (result.outcome === "dispatched_unknown") {
        this.metricsState.unknownOutcomes += 1;
        this.emitMetric({
          type: "unknown_outcome",
          requestId: lease.request.id,
          sessionId: lease.request.sessionId,
          toolName: lease.request.toolName,
          concurrency: lease.request.concurrency,
        });
      }
      const completed = await this.options.store.complete({
        fence,
        result: { ...result, completedAt: this.now() },
      });
      if (completed.type === "lost") {
        this.metricsState.staleResultRejections += 1;
        this.emitMetric({
          type: "stale_result_rejected",
          requestId: lease.request.id,
          sessionId: lease.request.sessionId,
          toolName: lease.request.toolName,
          concurrency: lease.request.concurrency,
        });
        return;
      }
      this.metricsState.completedTotal += 1;
      if (result.isError || result.status === "failed") this.metricsState.failedTotal += 1;
      this.emitMetric({
        type: "completed",
        requestId: lease.request.id,
        sessionId: lease.request.sessionId,
        toolName: lease.request.toolName,
        concurrency: lease.request.concurrency,
      });
      if (delivery === "inline") {
        await this.drainPublishable({
          workspaceId: lease.request.workspaceId,
          sessionId: lease.request.sessionId,
        });
      }
    } finally {
      resourceLock?.release();
      stopHeartbeat();
      shutdownSignal.removeEventListener("abort", stop);
      this.activeExecutions.delete(lease.fence.attemptId);
    }
  }
}
