/**
 * Tenant-Scoped Multi-Session Control Plane & Runtime Shard DO (ADR 0019).
 *
 * Replaces 1-Session-1-DO overhead with per-tenant multi-session multiplexing:
 * - **Strict single-tenant isolation (`1 DO <= 1 Tenant`)**: a tenant owns `N`
 *   shards (`${workspaceId}#0..N-1`, default `4`, expandable without moving
 *   existing sessions via immutable `pinnedShardKey`), and each DO instance
 *   permanently binds to ONE `workspaceId`; any cross-tenant request fails
 *   closed with HTTP 403.
 * - **Unified multi-session SQLite over `CfDoSqlClient`**: runs the exact same
 *   `SqlSessionProjectionStore` (`session_thread_projection`, `session_open_calls`)
 *   and `SqlToolRequestStore` (`managed_tool_requests`) used on Node PG/MySQL/SQLite,
 *   plus canonical `managed_session_events` with strict per-session monotonic `event_seq`.
 * - **Native per-session Hibernatable WebSockets**: sockets are tagged with
 *   `tenant:<workspaceId>` and `session:<sessionId>` (plus optional `chunks`),
 *   enabling O(1) per-session live fanout with $0 outgoing WS cost, $0 idle
 *   hibernation cost, and zero cross-DO 150ms delta RPC amplification.
 * - **Bounded byte-budget hot cache + async sandbox tool Hold**: hot session
 *   projections/context tails stay in a bounded LRU (default 32 MiB) so multi-turn
 *   short loops incur zero cross-process I/O; entering `parked_worker` or
 *   `requires_action` immediately evicts that session's hot cache entry while
 *   long sandbox tools execute asynchronously and wake the shard on callback.
 * - **Multiplexed `RuntimeSlotRunner` + `alarm()` fallback**: concurrent sessions
 *   in the same tenant share one fixed 128 MB DO wall-clock duration budget
 *   (capped at 324,000 GB-s/mo per shard = $0 inside the 400k free tier, or at
 *   most $4.05/mo per saturated shard), with alarm fanout bounded to respect
 *   Cloudflare's 6 simultaneous outbound connections per invocation limit.
 */

import { DurableObject } from "cloudflare:workers";
import { Effect, Layer } from "effect";
import { isSpecEvent } from "@open-managed-agents/api-types";
import type { Env, SessionEvent } from "@open-managed-agents/shared";
import {
  PRIMARY_SESSION_THREAD_ID,
  decideSessionStep,
  projectionEventThreadId,
  type SessionProjectionEvent,
  type SessionProjectionState,
  type SessionThreadClaimFence,
  type SessionThreadReadyKind,
} from "@open-managed-agents/session-runtime-contract/projection";
import {
  BrainCancelledError,
  BrainStepError,
  BrainStepExecutorPort,
  makeControlPlaneLayerFromProjectionStore,
  makeRuntimeSlotRunner,
  NoopEphemeralFanoutLayer,
  runKernelEffect,
  type RuntimeSlotRunner,
} from "@open-managed-agents/session-runtime-contract/runtime-kernel";
import type { SlotRunnerMetrics } from "@open-managed-agents/session-runtime-contract/slot-runner";
import type {
  ToolRequest,
  ToolRequestFence,
  ToolRequestInput,
  ToolRequestResult,
} from "@open-managed-agents/session-runtime-contract/tool-dispatch";
import {
  allocateTenantShard,
  DEFAULT_TENANT_SHARD_AUTOSCALE_POLICY,
  evaluateShardPressure,
  formatTenantShardKey,
  parseTenantShardKey,
  type TenantShardAllocationDecision,
  type TenantShardAutoScalePolicy,
  type TenantShardDescriptor,
  type TenantShardLoadMetrics,
  type TenantShardPressureAssessment,
  type TenantShardState,
} from "@open-managed-agents/session-runtime-contract/tenant-sharding";
import {
  SqlSessionProjectionStore,
  SqlToolRequestStore,
  sessionProjectionSchema,
} from "@open-managed-agents/managed-agents-adapters-sql";
import { sqlClientFromDurableObjectStorage } from "@open-managed-agents/sql-client/adapters/cf-do";
import type { SqlClient } from "@open-managed-agents/sql-client";

const DEFAULT_HOT_CACHE_MAX_BYTES = 32 * 1024 * 1024; // 32 MiB inside 128 MiB DO budget
const DEFAULT_SHARD_MAX_SLOTS = 8;
const DEFAULT_ALARM_MAX_SLOTS = 4; // Safe headroom under CF's 6 simultaneous outbound fetches/invocation
const DEFAULT_IDLE_ALARM_MS = 5_000;
const DEFAULT_BUSY_ALARM_MS = 250;
export const DEFAULT_TENANT_SUBSHARDS = 4;
const MAX_TENANT_SUBSHARDS = 64;

/**
 * Deterministic 32-bit FNV-1a hash used to map `sessionId` to a sub-shard
 * index within one tenant when `subShards > 1`.
 */
function fnv1a32(value: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < value.length; i += 1) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

export {
  allocateTenantShard,
  DEFAULT_TENANT_SHARD_AUTOSCALE_POLICY,
  evaluateShardPressure,
  formatTenantShardKey,
  parseTenantShardKey,
};
export type {
  TenantShardAllocationDecision,
  TenantShardAutoScalePolicy,
  TenantShardDescriptor,
  TenantShardLoadMetrics,
  TenantShardPressureAssessment,
  TenantShardState,
};

/** Parse and clamp an optional explicit shard count override into `[1, 64]`. */
export function parseTenantSubShards(raw: string | number | undefined): number {
  if (raw === undefined || raw === null || raw === "") return DEFAULT_TENANT_SUBSHARDS;
  const parsed = typeof raw === "number" ? raw : Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed < 1) return DEFAULT_TENANT_SUBSHARDS;
  return Math.min(MAX_TENANT_SUBSHARDS, Math.floor(parsed));
}

/**
 * Resolve a single-tenant shard key:
 * - When `pinnedShardKey` is provided (standard path for existing sessions),
 *   validates strict single-tenant ownership (`${workspaceId}#<index>`) and
 *   returns it verbatim so auto-scaling never moves or orphans existing sessions.
 * - When `pinnedShardKey` is absent and no auto-scaler directory is queried,
 *   deterministically hashes `sessionId` within `[0, subShards-1]` (or `#0`).
 */
export function resolveTenantShardKey(
  workspaceId: string,
  sessionId?: string,
  subShards: number | string = DEFAULT_TENANT_SUBSHARDS,
  pinnedShardKey?: string,
): string {
  const normalizedWorkspace = workspaceId.trim();
  if (!normalizedWorkspace) {
    throw new Error("workspaceId is required for TenantShardDO routing");
  }
  const pinned = pinnedShardKey?.trim();
  if (pinned) {
    const parsed = parseTenantShardKey(pinned, normalizedWorkspace);
    return formatTenantShardKey(parsed.workspaceId, parsed.shardIndex);
  }
  const count = parseTenantSubShards(subShards);
  if (!sessionId) {
    return formatTenantShardKey(normalizedWorkspace, 0);
  }
  const bucket = fnv1a32(sessionId) % count;
  return formatTenantShardKey(normalizedWorkspace, bucket);
}

/** Return the directory/root shard key (`${workspaceId}#0`) for a tenant. */
export function tenantDirectoryShardKey(workspaceId: string): string {
  return formatTenantShardKey(workspaceId, 0);
}

/** Resolve the directory/root `TenantShardDO` stub (`${workspaceId}#0`) for a tenant. */
export function resolveTenantDirectoryStub(
  namespace: DurableObjectNamespace,
  workspaceId: string,
): { readonly shardKey: string; readonly stub: DurableObjectStub } {
  const shardKey = tenantDirectoryShardKey(workspaceId);
  return {
    shardKey,
    stub: namespace.get(namespace.idFromName(shardKey)),
  };
}

/** Enumerate static shard keys (`${workspaceId}#0..N-1`) for fallback/bootstrap inspection. */
export function listTenantShardKeys(
  workspaceId: string,
  subShards: number | string = DEFAULT_TENANT_SUBSHARDS,
): string[] {
  const count = parseTenantSubShards(subShards);
  const keys: string[] = [];
  for (let i = 0; i < count; i += 1) {
    keys.push(formatTenantShardKey(workspaceId, i));
  }
  return keys;
}

/** Resolve a `TenantShardDO` stub for `(workspaceId, sessionId)` respecting immutable `pinnedShardKey`. */
export function resolveTenantShardStub(
  namespace: DurableObjectNamespace,
  scope: {
    readonly workspaceId: string;
    readonly sessionId?: string;
    readonly subShards?: number | string;
    readonly pinnedShardKey?: string;
  },
): { readonly shardKey: string; readonly stub: DurableObjectStub } {
  const shardKey = resolveTenantShardKey(
    scope.workspaceId,
    scope.sessionId,
    scope.subShards,
    scope.pinnedShardKey,
  );
  return {
    shardKey,
    stub: namespace.get(namespace.idFromName(shardKey)),
  };
}

/**
 * Allocate or resolve a `TenantShardDO` stub via the tenant's auto-scaling
 * directory shard (`${workspaceId}#0`):
 * - Existing session (`pinnedShardKey` provided): 0 directory hops, validates
 *   tenant ownership fail-closed and returns the pinned shard directly.
 * - New session (`pinnedShardKey` omitted): calls `${workspaceId}#0`
 *   `POST /__internal/allocate-shard` which applies First-Fit packing,
 *   Least-Loaded burst spreading, hysteresis, and unbounded Auto Scale-Out.
 */
export async function allocateTenantShardStub(
  namespace: DurableObjectNamespace,
  scope: {
    readonly workspaceId: string;
    readonly pinnedShardKey?: string;
    readonly policy?: Partial<TenantShardAutoScalePolicy>;
  },
): Promise<{
  readonly decision: TenantShardAllocationDecision;
  readonly shardKey: string;
  readonly stub: DurableObjectStub;
}> {
  if (scope.pinnedShardKey?.trim()) {
    const parsed = parseTenantShardKey(scope.pinnedShardKey, scope.workspaceId);
    const shardKey = formatTenantShardKey(parsed.workspaceId, parsed.shardIndex);
    return {
      decision: {
        shardKey,
        shardIndex: parsed.shardIndex,
        scaledOut: false,
        reason: "pinned",
        pressure: 0,
        activeShardCount: parsed.shardIndex + 1,
      },
      shardKey,
      stub: namespace.get(namespace.idFromName(shardKey)),
    };
  }

  const directory = resolveTenantDirectoryStub(namespace, scope.workspaceId);
  const res = await directory.stub.fetch("http://internal/__internal/allocate-shard", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-oma-workspace-id": scope.workspaceId,
    },
    body: JSON.stringify({
      ...(scope.policy ? { policy: scope.policy } : {}),
    }),
  });
  if (!res.ok) {
    throw new Error(`TenantShardDO auto-scale allocation failed with HTTP ${res.status}`);
  }
  const decision = (await res.json()) as TenantShardAllocationDecision;
  return {
    decision,
    shardKey: decision.shardKey,
    stub: namespace.get(namespace.idFromName(decision.shardKey)),
  };
}

export interface TenantHotCacheEntry<T = unknown> {
  readonly sessionId: string;
  readonly threadId: string;
  readonly projection: SessionProjectionState;
  readonly context?: T;
  readonly bytes: number;
  readonly cachedAtMs: number;
}

export interface TenantHotCacheStats {
  readonly hits: number;
  readonly misses: number;
  readonly entries: number;
  readonly usedBytes: number;
  readonly maxBytes: number;
  readonly evictions: number;
}

/**
 * Bounded byte-budget LRU cache protecting a shared TenantShardDO's 128 MB heap.
 *
 * Keeps hot multi-turn session projections and incremental context tails in memory
 * so short tool loops incur zero cross-process I/O, while guaranteeing OOM safety
 * via strict byte-budget LRU eviction and immediate eviction on tool/client Hold.
 */
export class TenantHotCache<T = unknown> {
  private readonly map = new Map<string, TenantHotCacheEntry<T>>();
  private usedBytes = 0;
  private hits = 0;
  private misses = 0;
  private evictions = 0;
  readonly maxBytes: number;
  private readonly nowMs: () => number;

  constructor(options: { maxBytes?: number; nowMs?: () => number } = {}) {
    this.maxBytes = Math.max(1024, Math.floor(options.maxBytes ?? DEFAULT_HOT_CACHE_MAX_BYTES));
    this.nowMs = options.nowMs ?? (() => Date.now());
  }

  private static key(sessionId: string, threadId: string): string {
    return `${sessionId}\u0000${threadId}`;
  }

  get(sessionId: string, threadId = PRIMARY_SESSION_THREAD_ID): TenantHotCacheEntry<T> | undefined {
    const k = TenantHotCache.key(sessionId, threadId);
    const entry = this.map.get(k);
    if (!entry) {
      this.misses += 1;
      return undefined;
    }
    this.hits += 1;
    // Refresh LRU recency.
    this.map.delete(k);
    this.map.set(k, entry);
    return entry;
  }

  set(input: {
    sessionId: string;
    threadId?: string;
    projection: SessionProjectionState;
    context?: T;
    bytes?: number;
  }): boolean {
    const threadId = input.threadId ?? PRIMARY_SESSION_THREAD_ID;
    const estimatedBytes = Math.max(
      256,
      input.bytes ??
        JSON.stringify(input.projection).length * 2 +
          (input.context === undefined ? 0 : JSON.stringify(input.context).length * 2),
    );
    const k = TenantHotCache.key(input.sessionId, threadId);
    const existing = this.map.get(k);
    if (existing) {
      this.usedBytes -= existing.bytes;
      this.map.delete(k);
    }

    // Refuse to pin single oversized entries exceeding the shard's byte budget.
    if (estimatedBytes > this.maxBytes) {
      this.evictions += 1;
      return false;
    }

    while (this.usedBytes + estimatedBytes > this.maxBytes && this.map.size > 0) {
      const oldestKey = this.map.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = this.map.get(oldestKey)!;
      this.map.delete(oldestKey);
      this.usedBytes -= oldest.bytes;
      this.evictions += 1;
    }

    this.map.set(k, {
      sessionId: input.sessionId,
      threadId,
      projection: input.projection,
      context: input.context,
      bytes: estimatedBytes,
      cachedAtMs: this.nowMs(),
    });
    this.usedBytes += estimatedBytes;
    return true;
  }

  evictThread(sessionId: string, threadId = PRIMARY_SESSION_THREAD_ID): boolean {
    const k = TenantHotCache.key(sessionId, threadId);
    const existing = this.map.get(k);
    if (!existing) return false;
    this.map.delete(k);
    this.usedBytes -= existing.bytes;
    this.evictions += 1;
    return true;
  }

  evictSession(sessionId: string): number {
    let removed = 0;
    const prefix = `${sessionId}\u0000`;
    for (const [k, entry] of this.map) {
      if (k.startsWith(prefix)) {
        this.map.delete(k);
        this.usedBytes -= entry.bytes;
        this.evictions += 1;
        removed += 1;
      }
    }
    return removed;
  }

  clear(): void {
    this.map.clear();
    this.usedBytes = 0;
  }

  stats(): TenantHotCacheStats {
    return {
      hits: this.hits,
      misses: this.misses,
      entries: this.map.size,
      usedBytes: this.usedBytes,
      maxBytes: this.maxBytes,
      evictions: this.evictions,
    };
  }
}

export const TENANT_SHARD_SCHEMA = `
CREATE TABLE IF NOT EXISTS tenant_shard_meta (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  workspace_id TEXT NOT NULL,
  bound_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS tenant_shard_registry (
  workspace_id TEXT NOT NULL,
  shard_index INTEGER NOT NULL,
  shard_key TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'open',
  active_sessions INTEGER NOT NULL DEFAULT 0,
  in_flight_slots INTEGER NOT NULL DEFAULT 0,
  sqlite_bytes INTEGER NOT NULL DEFAULT 0,
  hot_cache_bytes INTEGER NOT NULL DEFAULT 0,
  total_sessions INTEGER NOT NULL DEFAULT 0,
  websocket_count INTEGER NOT NULL DEFAULT 0,
  updated_at_ms INTEGER NOT NULL,
  PRIMARY KEY (workspace_id, shard_index)
);

CREATE TABLE IF NOT EXISTS tenant_shard_sessions (
  workspace_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  agent_id TEXT NOT NULL DEFAULT '',
  environment_id TEXT NOT NULL DEFAULT '',
  title TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'idle',
  last_event_seq INTEGER NOT NULL DEFAULT 0,
  config_json TEXT NOT NULL DEFAULT '{}',
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL,
  PRIMARY KEY (workspace_id, session_id)
);
CREATE INDEX IF NOT EXISTS idx_tenant_shard_sessions_updated
  ON tenant_shard_sessions (workspace_id, updated_at_ms DESC);

CREATE TABLE IF NOT EXISTS managed_session_events (
  workspace_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  id TEXT NOT NULL,
  type TEXT NOT NULL,
  thread_id TEXT,
  document TEXT NOT NULL,
  processed_at INTEGER NOT NULL,
  event_seq INTEGER NOT NULL,
  PRIMARY KEY (workspace_id, session_id, id)
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_managed_session_events_seq
  ON managed_session_events (workspace_id, session_id, event_seq);
CREATE INDEX IF NOT EXISTS idx_managed_session_events_time
  ON managed_session_events (workspace_id, session_id, processed_at, id);

CREATE TABLE IF NOT EXISTS managed_tool_requests (
  id TEXT PRIMARY KEY NOT NULL,
  idempotency_key TEXT NOT NULL,
  workspace_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  session_thread_id TEXT,
  tool_use_id TEXT NOT NULL,
  tool_name TEXT NOT NULL,
  args_json TEXT NOT NULL,
  concurrency TEXT NOT NULL,
  resource_key TEXT,
  created_at_ms INTEGER NOT NULL,
  available_at_ms INTEGER NOT NULL,
  state TEXT NOT NULL,
  attempt_count INTEGER NOT NULL DEFAULT 0,
  revision INTEGER NOT NULL DEFAULT 1,
  owner_id TEXT,
  attempt_id TEXT,
  generation INTEGER,
  claimed_at_ms INTEGER,
  lease_expires_at_ms INTEGER,
  result_json TEXT,
  published_at_ms INTEGER,
  sandbox_token_hashes TEXT,
  cancelled_at_ms INTEGER
);
CREATE UNIQUE INDEX IF NOT EXISTS managed_tool_requests_idempotency_key_unique
  ON managed_tool_requests (idempotency_key);
CREATE INDEX IF NOT EXISTS managed_tool_requests_poll_idx
  ON managed_tool_requests (state, available_at_ms, created_at_ms, id);
CREATE INDEX IF NOT EXISTS managed_tool_requests_scope_idx
  ON managed_tool_requests (workspace_id, session_id, state, lease_expires_at_ms);
CREATE INDEX IF NOT EXISTS managed_tool_requests_publish_idx
  ON managed_tool_requests (state, published_at_ms, workspace_id, session_id);

CREATE TABLE IF NOT EXISTS managed_tool_request_locks (
  workspace_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  PRIMARY KEY (workspace_id, session_id)
);
${sessionProjectionSchema}
`;

export interface TenantShardSessionRecord {
  readonly workspaceId: string;
  readonly sessionId: string;
  readonly agentId: string;
  readonly environmentId: string;
  readonly title: string;
  readonly status: string;
  readonly lastEventSeq: number;
  readonly config: Record<string, unknown>;
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
}

export interface TenantShardEventRecord {
  readonly seq: number;
  readonly id: string;
  readonly type: string;
  readonly threadId: string;
  readonly processedAtMs: number;
  readonly event: SessionEvent;
}

export type TenantShardStepExecutor = (
  projection: SessionProjectionState,
  context: {
    readonly shard: TenantShardDO;
    readonly fence: SessionThreadClaimFence;
    readonly signal: AbortSignal;
  },
) => Promise<{ nextReadyKind?: SessionThreadReadyKind; nextReadyAtMs?: number | null } | void>;

function wsSessionTag(sessionId: string): string {
  return `session:${sessionId}`;
}

function wsTenantTag(workspaceId: string): string {
  return `tenant:${workspaceId}`;
}

function normalizeEventForProjection(
  event: SessionEvent,
  seq: number,
  processedAtMs: number,
): SessionProjectionEvent {
  const raw = event as unknown as Record<string, unknown>;
  return {
    ...raw,
    seq,
    id: typeof raw.id === "string" && raw.id.length > 0 ? raw.id : `ev_${seq}`,
    type: typeof raw.type === "string" ? raw.type : "",
    processedAtMs,
  };
}

function deriveSessionStatusFromProjection(state: SessionProjectionState): string {
  switch (state.thread.phase) {
    case "terminated":
      return "terminated";
    case "running":
    case "parked_worker":
      return "running";
    case "requires_action":
    case "idle":
    default:
      return "idle";
  }
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

/**
 * Multi-session tenant-scoped Control Plane & Runtime Shard Durable Object.
 */
export class TenantShardDO extends DurableObject<Env> {
  private readonly sql: SqlClient;
  private readonly projectionStore: SqlSessionProjectionStore;
  private readonly toolRequestStore: SqlToolRequestStore;
  private readonly hotCache: TenantHotCache;
  private schemaReady = false;
  private boundWorkspaceId: string | null = null;
  private stepExecutor: TenantShardStepExecutor | null = null;
  private runnerPromise: Promise<RuntimeSlotRunner> | null = null;
  private runnerMaxSlots = DEFAULT_SHARD_MAX_SLOTS;
  private inFlightSlotCount = 0;
  private autoScalePolicy: Partial<TenantShardAutoScalePolicy> | undefined;
  private readonly stopAbort = new AbortController();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = sqlClientFromDurableObjectStorage(ctx.storage);
    this.projectionStore = new SqlSessionProjectionStore(this.sql, { dialect: "sqlite" });
    this.toolRequestStore = new SqlToolRequestStore(this.sql, { dialect: "sqlite" });
    this.hotCache = new TenantHotCache({ maxBytes: DEFAULT_HOT_CACHE_MAX_BYTES });
  }

  /** Expose the unified `SqlClient` (`CfDoSqlClient`) over this shard's SQLite. */
  sqlClient(): SqlClient {
    return this.sql;
  }

  /** Expose the unified multi-session `SqlSessionProjectionStore`. */
  projections(): SqlSessionProjectionStore {
    this.ensureSchema();
    return this.projectionStore;
  }

  /** Expose the unified multi-session `SqlToolRequestStore`. */
  toolRequests(): SqlToolRequestStore {
    this.ensureSchema();
    return this.toolRequestStore;
  }

  /** Expose the bounded byte-budget hot cache (LRU). */
  cache(): TenantHotCache {
    return this.hotCache;
  }

  /** Configure auto-scaling thresholds for this tenant shard (mainly on directory shard #0). */
  configureAutoScalePolicy(policy?: Partial<TenantShardAutoScalePolicy>): void {
    this.autoScalePolicy = policy;
  }

  /** Collect exact live 6D resource load metrics and pressure assessment for this DO shard. */
  getLoadSnapshot(
    policyOverride?: Partial<TenantShardAutoScalePolicy>,
    previousState: TenantShardState = "open",
  ): {
    readonly load: TenantShardLoadMetrics;
    readonly assessment: TenantShardPressureAssessment;
  } {
    this.ensureSchema();
    const counts = this.ctx.storage.sql
      .exec<{ total_sessions: number; active_sessions: number }>(
        `SELECT
           COUNT(*) AS total_sessions,
           COALESCE(SUM(CASE WHEN status = 'running' THEN 1 ELSE 0 END), 0) AS active_sessions
         FROM tenant_shard_sessions`,
      )
      .toArray()[0];
    const load: TenantShardLoadMetrics = {
      activeSessions: Number(counts?.active_sessions ?? 0),
      inFlightSlots: this.inFlightSlotCount,
      sqliteBytes: Number(this.ctx.storage.sql.databaseSize ?? 0),
      hotCacheBytes: this.hotCache.stats().usedBytes,
      totalSessions: Number(counts?.total_sessions ?? 0),
      websocketCount: this.ctx.getWebSockets().length,
    };
    const assessment = evaluateShardPressure(
      load,
      previousState,
      policyOverride ?? this.autoScalePolicy,
    );
    return { load, assessment };
  }

  /** Upsert one shard's live load into the tenant directory (`tenant_shard_registry`) applying hysteresis. */
  reportShardLoad(input: {
    workspaceId: string;
    shardIndex: number;
    load: TenantShardLoadMetrics;
    policy?: Partial<TenantShardAutoScalePolicy>;
  }): TenantShardDescriptor {
    const workspaceId = this.assertTenantScope(input.workspaceId);
    const shardKey = formatTenantShardKey(workspaceId, input.shardIndex);
    const now = Date.now();
    const existing = this.ctx.storage.sql
      .exec<{ state: TenantShardState }>(
        "SELECT state FROM tenant_shard_registry WHERE workspace_id = ? AND shard_index = ?",
        workspaceId,
        input.shardIndex,
      )
      .toArray()[0];
    const prevState: TenantShardState = existing?.state ?? "open";
    const assessment = evaluateShardPressure(
      input.load,
      prevState,
      input.policy ?? this.autoScalePolicy,
    );
    this.ctx.storage.sql.exec(
      `INSERT INTO tenant_shard_registry (
         workspace_id, shard_index, shard_key, state,
         active_sessions, in_flight_slots, sqlite_bytes, hot_cache_bytes, total_sessions, websocket_count, updated_at_ms
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (workspace_id, shard_index) DO UPDATE SET
         state = excluded.state,
         active_sessions = excluded.active_sessions,
         in_flight_slots = excluded.in_flight_slots,
         sqlite_bytes = excluded.sqlite_bytes,
         hot_cache_bytes = excluded.hot_cache_bytes,
         total_sessions = excluded.total_sessions,
         websocket_count = excluded.websocket_count,
         updated_at_ms = excluded.updated_at_ms`,
      workspaceId,
      input.shardIndex,
      shardKey,
      assessment.nextState,
      input.load.activeSessions,
      input.load.inFlightSlots,
      input.load.sqliteBytes,
      input.load.hotCacheBytes,
      input.load.totalSessions,
      input.load.websocketCount,
      now,
    );
    return {
      workspaceId,
      shardIndex: input.shardIndex,
      shardKey,
      state: assessment.nextState,
      load: input.load,
      updatedAtMs: now,
    };
  }

  /** List all dynamically allocated shards for this tenant (refreshing shard #0's own live metrics). */
  listRegisteredShards(
    workspaceId: string,
    policyOverride?: Partial<TenantShardAutoScalePolicy>,
  ): TenantShardDescriptor[] {
    const bound = this.assertTenantScope(workspaceId);
    const existingZero = this.ctx.storage.sql
      .exec<{ state: TenantShardState }>(
        "SELECT state FROM tenant_shard_registry WHERE workspace_id = ? AND shard_index = 0",
        bound,
      )
      .toArray()[0];
    const { load: selfLoad } = this.getLoadSnapshot(
      policyOverride ?? this.autoScalePolicy,
      existingZero?.state ?? "open",
    );
    this.reportShardLoad({
      workspaceId: bound,
      shardIndex: 0,
      load: selfLoad,
      policy: policyOverride ?? this.autoScalePolicy,
    });

    const rows = this.ctx.storage.sql
      .exec<{
        workspace_id: string;
        shard_index: number;
        shard_key: string;
        state: TenantShardState;
        active_sessions: number;
        in_flight_slots: number;
        sqlite_bytes: number;
        hot_cache_bytes: number;
        total_sessions: number;
        websocket_count: number;
        updated_at_ms: number;
      }>(
        "SELECT * FROM tenant_shard_registry WHERE workspace_id = ? ORDER BY shard_index ASC",
        bound,
      )
      .toArray();
    return rows.map((row) => ({
      workspaceId: row.workspace_id,
      shardIndex: Number(row.shard_index),
      shardKey: row.shard_key,
      state: row.state,
      load: {
        activeSessions: Number(row.active_sessions),
        inFlightSlots: Number(row.in_flight_slots),
        sqliteBytes: Number(row.sqlite_bytes),
        hotCacheBytes: Number(row.hot_cache_bytes),
        totalSessions: Number(row.total_sessions),
        websocketCount: Number(row.websocket_count),
      },
      updatedAtMs: Number(row.updated_at_ms),
    }));
  }

  /**
   * Precision Auto-Scaling Shard Allocator executed on directory shard `${workspaceId}#0`.
   * Evaluates live 6D pressure across all registered shards, packs low load onto #0
   * (allowing higher shards to hibernate at $0), spreads bursts via least-loaded,
   * and auto-mints `${workspaceId}#(N+1)` whenever all existing shards are saturated.
   */
  allocateShard(input: {
    workspaceId: string;
    pinnedShardKey?: string;
    policy?: Partial<TenantShardAutoScalePolicy>;
  }): TenantShardAllocationDecision {
    const workspaceId = this.assertTenantScope(input.workspaceId);
    const effectivePolicy = input.policy ?? this.autoScalePolicy;
    const shards = this.listRegisteredShards(workspaceId, effectivePolicy);
    const decision = allocateTenantShard({
      workspaceId,
      shards,
      pinnedShardKey: input.pinnedShardKey,
      policy: effectivePolicy,
    });

    if (decision.reason !== "pinned") {
      // Optimistically reserve 1 session slot on the chosen shard so rapid
      // concurrent session creations smoothly spill over to the next shard.
      const existing = shards.find((s) => s.shardIndex === decision.shardIndex);
      const nextLoad: TenantShardLoadMetrics = existing
        ? {
            ...existing.load,
            activeSessions: existing.load.activeSessions + 1,
            totalSessions: existing.load.totalSessions + 1,
          }
        : {
            activeSessions: 1,
            inFlightSlots: 0,
            sqliteBytes: 0,
            hotCacheBytes: 0,
            totalSessions: 1,
            websocketCount: 0,
          };
      this.reportShardLoad({
        workspaceId,
        shardIndex: decision.shardIndex,
        load: nextLoad,
        policy: effectivePolicy,
      });
    }

    return decision;
  }

  /** Install the Brain step executor invoked by `pump()` / `alarm()` slots. */
  configureStepExecutor(
    executor: TenantShardStepExecutor,
    options: { maxSlots?: number } = {},
  ): void {
    this.stepExecutor = executor;
    if (options.maxSlots !== undefined) {
      this.runnerMaxSlots = Math.max(1, Math.floor(options.maxSlots));
    }
    this.runnerPromise = null;
  }

  ensureSchema(): void {
    if (this.schemaReady) return;
    // Durable Object SqlStorage.exec supports multi-statement DDL directly.
    this.ctx.storage.sql.exec(TENANT_SHARD_SCHEMA);
    const meta = this.ctx.storage.sql
      .exec<{ workspace_id: string }>("SELECT workspace_id FROM tenant_shard_meta WHERE id = 1")
      .toArray()[0];
    if (meta?.workspace_id) {
      this.boundWorkspaceId = meta.workspace_id;
    }
    this.schemaReady = true;
  }

  /**
   * Bind this shard permanently to `workspaceId` on first touch and fail closed
   * if any request ever presents a different tenant id.
   */
  assertTenantScope(workspaceId: string): string {
    this.ensureSchema();
    const normalized = workspaceId.trim();
    if (!normalized) {
      throw new TenantScopeError("missing_workspace_id", 400);
    }
    if (this.boundWorkspaceId === null) {
      this.ctx.storage.sql.exec(
        "INSERT OR IGNORE INTO tenant_shard_meta (id, workspace_id, bound_at_ms) VALUES (1, ?, ?)",
        normalized,
        Date.now(),
      );
      const row = this.ctx.storage.sql
        .exec<{ workspace_id: string }>("SELECT workspace_id FROM tenant_shard_meta WHERE id = 1")
        .toArray()[0];
      this.boundWorkspaceId = row?.workspace_id ?? normalized;
    }
    if (this.boundWorkspaceId !== normalized) {
      throw new TenantScopeError(
        `tenant_mismatch: shard belongs to ${this.boundWorkspaceId}, rejected ${normalized}`,
        403,
      );
    }
    return this.boundWorkspaceId;
  }

  /** Register or fetch a session record inside this tenant shard (idempotent). */
  initSession(input: {
    workspaceId: string;
    sessionId: string;
    agentId?: string;
    environmentId?: string;
    title?: string;
    config?: Record<string, unknown>;
  }): TenantShardSessionRecord {
    const workspaceId = this.assertTenantScope(input.workspaceId);
    const now = Date.now();
    this.ctx.storage.sql.exec(
      `INSERT INTO tenant_shard_sessions (
         workspace_id, session_id, agent_id, environment_id, title, status, last_event_seq, config_json, created_at_ms, updated_at_ms
       ) VALUES (?, ?, ?, ?, ?, 'idle', 0, ?, ?, ?)
       ON CONFLICT (workspace_id, session_id) DO UPDATE SET
         agent_id = CASE WHEN excluded.agent_id != '' THEN excluded.agent_id ELSE tenant_shard_sessions.agent_id END,
         environment_id = CASE WHEN excluded.environment_id != '' THEN excluded.environment_id ELSE tenant_shard_sessions.environment_id END,
         title = CASE WHEN excluded.title != '' THEN excluded.title ELSE tenant_shard_sessions.title END,
         config_json = CASE WHEN excluded.config_json != '{}' THEN excluded.config_json ELSE tenant_shard_sessions.config_json END,
         updated_at_ms = excluded.updated_at_ms`,
      workspaceId,
      input.sessionId,
      input.agentId ?? "",
      input.environmentId ?? "",
      input.title ?? "",
      JSON.stringify(input.config ?? {}),
      now,
      now,
    );
    return this.getSession(workspaceId, input.sessionId)!;
  }

  getSession(workspaceId: string, sessionId: string): TenantShardSessionRecord | null {
    const bound = this.assertTenantScope(workspaceId);
    const row = this.ctx.storage.sql
      .exec<{
        workspace_id: string;
        session_id: string;
        agent_id: string;
        environment_id: string;
        title: string;
        status: string;
        last_event_seq: number;
        config_json: string;
        created_at_ms: number;
        updated_at_ms: number;
      }>(
        "SELECT * FROM tenant_shard_sessions WHERE workspace_id = ? AND session_id = ?",
        bound,
        sessionId,
      )
      .toArray()[0];
    if (!row) return null;
    return {
      workspaceId: row.workspace_id,
      sessionId: row.session_id,
      agentId: row.agent_id,
      environmentId: row.environment_id,
      title: row.title,
      status: row.status,
      lastEventSeq: Number(row.last_event_seq),
      config: JSON.parse(row.config_json || "{}") as Record<string, unknown>,
      createdAtMs: Number(row.created_at_ms),
      updatedAtMs: Number(row.updated_at_ms),
    };
  }

  listSessions(workspaceId: string): TenantShardSessionRecord[] {
    const bound = this.assertTenantScope(workspaceId);
    const rows = this.ctx.storage.sql
      .exec<{
        workspace_id: string;
        session_id: string;
        agent_id: string;
        environment_id: string;
        title: string;
        status: string;
        last_event_seq: number;
        config_json: string;
        created_at_ms: number;
        updated_at_ms: number;
      }>(
        "SELECT * FROM tenant_shard_sessions WHERE workspace_id = ? ORDER BY updated_at_ms DESC",
        bound,
      )
      .toArray();
    return rows.map((row) => ({
      workspaceId: row.workspace_id,
      sessionId: row.session_id,
      agentId: row.agent_id,
      environmentId: row.environment_id,
      title: row.title,
      status: row.status,
      lastEventSeq: Number(row.last_event_seq),
      config: JSON.parse(row.config_json || "{}") as Record<string, unknown>,
      createdAtMs: Number(row.created_at_ms),
      updatedAtMs: Number(row.updated_at_ms),
    }));
  }

  /**
   * Commit one or more events to `managed_session_events` with strict monotonic
   * per-session `event_seq`, fold into `SqlSessionProjectionStore`, broadcast to
   * tagged Hibernatable WebSockets for that session, update/evict the hot cache,
   * and arm the fallback alarm when a thread becomes ready.
   */
  async commitEvents(input: {
    workspaceId: string;
    sessionId: string;
    events: readonly SessionEvent[];
    threadId?: string;
    processedAtMs?: number;
  }): Promise<{
    readonly committed: TenantShardEventRecord[];
    readonly projection: SessionProjectionState;
  }> {
    const workspaceId = this.assertTenantScope(input.workspaceId);
    const now = input.processedAtMs ?? Date.now();
    this.initSession({ workspaceId, sessionId: input.sessionId });

    const committed: TenantShardEventRecord[] = [];
    const projEventsByThread = new Map<string, SessionProjectionEvent[]>();

    // Atomic single-threaded DO SQLite commit assigns strict per-session monotonic seqs.
    this.ctx.storage.transactionSync(() => {
      const seqRow = this.ctx.storage.sql
        .exec<{ last_event_seq: number }>(
          "SELECT last_event_seq FROM tenant_shard_sessions WHERE workspace_id = ? AND session_id = ?",
          workspaceId,
          input.sessionId,
        )
        .one();
      let nextSeq = Number(seqRow.last_event_seq ?? 0);

      for (const rawEvent of input.events) {
        const eventId =
          typeof (rawEvent as { id?: unknown }).id === "string" &&
          (rawEvent as { id: string }).id.length > 0
            ? (rawEvent as { id: string }).id
            : `ev_${crypto.randomUUID()}`;

        // Idempotent deduplication by (workspace_id, session_id, id).
        const existing = this.ctx.storage.sql
          .exec<{ event_seq: number; type: string; thread_id: string | null; processed_at: number; document: string }>(
            `SELECT event_seq, type, thread_id, processed_at, document
             FROM managed_session_events
             WHERE workspace_id = ? AND session_id = ? AND id = ?`,
            workspaceId,
            input.sessionId,
            eventId,
          )
          .toArray()[0];

        if (existing) {
          const parsed = JSON.parse(existing.document) as SessionEvent;
          const tid = existing.thread_id || input.threadId || PRIMARY_SESSION_THREAD_ID;
          committed.push({
            seq: Number(existing.event_seq),
            id: eventId,
            type: existing.type,
            threadId: tid,
            processedAtMs: Number(existing.processed_at),
            event: parsed,
          });
          continue;
        }

        nextSeq += 1;
        const normalizedEvent: SessionEvent = {
          ...(rawEvent as unknown as Record<string, unknown>),
          id: eventId,
          ...(input.threadId && !(rawEvent as { session_thread_id?: unknown }).session_thread_id
            ? { session_thread_id: input.threadId }
            : {}),
        } as SessionEvent;
        const projEvent = normalizeEventForProjection(normalizedEvent, nextSeq, now);
        const tid = projectionEventThreadId(projEvent);

        this.ctx.storage.sql.exec(
          `INSERT INTO managed_session_events (
             workspace_id, session_id, id, type, thread_id, document, processed_at, event_seq
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          workspaceId,
          input.sessionId,
          eventId,
          projEvent.type,
          tid,
          JSON.stringify(normalizedEvent),
          now,
          nextSeq,
        );

        committed.push({
          seq: nextSeq,
          id: eventId,
          type: projEvent.type,
          threadId: tid,
          processedAtMs: now,
          event: normalizedEvent,
        });

        const bucket = projEventsByThread.get(tid);
        if (bucket) bucket.push(projEvent);
        else projEventsByThread.set(tid, [projEvent]);
      }

      this.ctx.storage.sql.exec(
        `UPDATE tenant_shard_sessions
         SET last_event_seq = ?, updated_at_ms = ?
         WHERE workspace_id = ? AND session_id = ?`,
        nextSeq,
        now,
        workspaceId,
        input.sessionId,
      );
    });

    const targetThreadId = input.threadId ?? PRIMARY_SESSION_THREAD_ID;
    let targetProjection: SessionProjectionState | null = null;
    let shouldArmAlarm = false;

    for (const [tid, events] of projEventsByThread) {
      const updated = await this.projectionStore.applyEvents(
        { workspaceId, sessionId: input.sessionId, threadId: tid },
        events,
      );
      if (tid === targetThreadId) {
        targetProjection = updated;
      }
      if (updated.thread.readyKind !== "none") {
        shouldArmAlarm = true;
      }

      // Free hot RAM immediately when a session parks on a long sandbox tool or client action.
      if (
        updated.thread.phase === "parked_worker" ||
        updated.thread.phase === "requires_action" ||
        updated.thread.phase === "terminated"
      ) {
        this.hotCache.evictThread(input.sessionId, tid);
      } else {
        this.hotCache.set({
          sessionId: input.sessionId,
          threadId: tid,
          projection: updated,
        });
      }
    }

    if (!targetProjection) {
      targetProjection = await this.getProjection(workspaceId, input.sessionId, targetThreadId);
    }

    // Mirror derived status onto session summary row for fast listing.
    const derivedStatus = deriveSessionStatusFromProjection(targetProjection);
    this.ctx.storage.sql.exec(
      `UPDATE tenant_shard_sessions SET status = ?, updated_at_ms = ?
       WHERE workspace_id = ? AND session_id = ?`,
      derivedStatus,
      now,
      workspaceId,
      input.sessionId,
    );

    // Fan out committed events directly to this session's Hibernatable WebSockets (0 cross-DO RPCs).
    for (const item of committed) {
      this.broadcastToSession(input.sessionId, item.event, { transient: false });
    }

    if (shouldArmAlarm && this.stepExecutor) {
      await this.ensureAlarmArmed(DEFAULT_BUSY_ALARM_MS);
    }

    return { committed, projection: targetProjection };
  }

  /** Read committed events for one session inside this tenant shard (`event_seq > afterSeq`). */
  listEvents(workspaceId: string, sessionId: string, afterSeq = 0): TenantShardEventRecord[] {
    const bound = this.assertTenantScope(workspaceId);
    const rows = this.ctx.storage.sql
      .exec<{
        event_seq: number;
        id: string;
        type: string;
        thread_id: string | null;
        processed_at: number;
        document: string;
      }>(
        `SELECT event_seq, id, type, thread_id, processed_at, document
         FROM managed_session_events
         WHERE workspace_id = ? AND session_id = ? AND event_seq > ?
         ORDER BY event_seq ASC`,
        bound,
        sessionId,
        afterSeq,
      )
      .toArray();
    return rows.map((row) => ({
      seq: Number(row.event_seq),
      id: row.id,
      type: row.type,
      threadId: row.thread_id || PRIMARY_SESSION_THREAD_ID,
      processedAtMs: Number(row.processed_at),
      event: JSON.parse(row.document) as SessionEvent,
    }));
  }

  /** Read one session thread projection (hot LRU first, fallback to SQLite). */
  async getProjection(
    workspaceId: string,
    sessionId: string,
    threadId = PRIMARY_SESSION_THREAD_ID,
  ): Promise<SessionProjectionState> {
    const bound = this.assertTenantScope(workspaceId);
    const cached = this.hotCache.get(sessionId, threadId);
    if (cached) return cached.projection;

    const loaded = await this.projectionStore.catchUpFromEventLog({
      workspaceId: bound,
      sessionId,
      threadId,
    });
    if (
      loaded.thread.phase !== "parked_worker" &&
      loaded.thread.phase !== "requires_action" &&
      loaded.thread.phase !== "terminated"
    ) {
      this.hotCache.set({ sessionId, threadId, projection: loaded });
    }
    return loaded;
  }

  /**
   * Enqueue durable tool requests (async sandbox tool Hold) into `managed_tool_requests`
   * and evict the session's hot cache entry while it waits for sandbox callbacks.
   */
  async enqueueToolRequests(input: {
    workspaceId: string;
    sessionId: string;
    requests: readonly (Omit<ToolRequestInput, "workspaceId" | "sessionId" | "id" | "createdAt"> & {
      id?: string;
      createdAt?: string;
    })[];
  }): Promise<ToolRequest[]> {
    const workspaceId = this.assertTenantScope(input.workspaceId);
    this.initSession({ workspaceId, sessionId: input.sessionId });
    const created: ToolRequest[] = [];
    const nowIso = new Date().toISOString();
    for (const req of input.requests) {
      const outcome = await this.toolRequestStore.enqueue({
        ...req,
        id: req.id ?? `trq_${crypto.randomUUID()}`,
        createdAt: req.createdAt ?? nowIso,
        availableAt: req.availableAt ?? req.createdAt ?? nowIso,
        workspaceId,
        sessionId: input.sessionId,
      });
      created.push(outcome.request);
    }
    // Park hot RAM immediately — sandbox executes asynchronously without holding a slot.
    this.hotCache.evictSession(input.sessionId);
    return created;
  }

  /**
   * Async sandbox/client completion callback: marks an optional durable tool
   * request completed, appends `user.tool_result` to the session event log,
   * folds projection (transitioning back to `readyKind = "model"` when the batch
   * closes), broadcasts to session WebSockets, and arms execution when ready.
   */
  async acceptToolResult(input: {
    workspaceId: string;
    sessionId: string;
    threadId?: string;
    toolUseId: string;
    content: unknown;
    isError?: boolean;
    eventId?: string;
    requestCompletion?: {
      readonly fence: ToolRequestFence;
      readonly result: Omit<
        ToolRequestResult,
        "idempotencyKey" | "completedByAttemptId" | "completedByGeneration" | "publishedAt"
      >;
    };
  }): Promise<{
    readonly projection: SessionProjectionState;
    readonly decision: ReturnType<typeof decideSessionStep>;
  }> {
    const workspaceId = this.assertTenantScope(input.workspaceId);
    if (input.requestCompletion) {
      await this.toolRequestStore.complete({
        fence: input.requestCompletion.fence,
        result: input.requestCompletion.result,
      });
    }

    const toolResultEvent = {
      id: input.eventId ?? `tr_${crypto.randomUUID()}`,
      type: "user.tool_result",
      tool_use_id: input.toolUseId,
      content: input.content,
      ...(input.isError ? { is_error: true } : {}),
      ...(input.threadId ? { session_thread_id: input.threadId } : {}),
    } as unknown as SessionEvent;

    const { projection } = await this.commitEvents({
      workspaceId,
      sessionId: input.sessionId,
      threadId: input.threadId,
      events: [toolResultEvent],
    });
    return {
      projection,
      decision: decideSessionStep(projection),
    };
  }

  /**
   * Broadcast a live event or transient token delta strictly to Hibernatable
   * WebSockets tagged for `sessionId` (0 cross-DO RPCs, $0 outgoing WS cost).
   */
  broadcastToSession(
    sessionId: string,
    event: SessionEvent,
    options: { readonly transient?: boolean } = {},
  ): number {
    const sockets = this.ctx.getWebSockets(wsSessionTag(sessionId));
    if (sockets.length === 0) return 0;

    const isExtension = options.transient === true || !isSpecEvent(event.type);
    const payload = JSON.stringify(event);
    let delivered = 0;

    for (const ws of sockets) {
      if (isExtension) {
        const tags = this.ctx.getTags(ws);
        if (!tags.includes("chunks")) continue;
      }
      try {
        ws.send(payload);
        delivered += 1;
      } catch {
        // Ignore closed socket — Hibernation API cleans it up on close/error.
      }
    }
    return delivered;
  }

  /**
   * Run one bounded multiplexed pass of `RuntimeSlotRunner` over ready threads
   * belonging to this tenant shard. Multiple sessions execute concurrently inside
   * the same 128 MB DO budget.
   */
  async pump(options: { maxSlots?: number } = {}): Promise<{ claimed: number; hasMoreHint: boolean }> {
    this.ensureSchema();
    if (!this.stepExecutor) {
      return { claimed: 0, hasMoreHint: false };
    }
    const runner = await this.getOrCreateRunner(options.maxSlots);
    const result = await runKernelEffect(
      runner.drainOnce(this.stopAbort.signal),
      this.stopAbort.signal,
    );
    if (result.hasMoreHint) {
      await this.ensureAlarmArmed(DEFAULT_BUSY_ALARM_MS);
    } else if (result.claimed > 0) {
      await this.ensureAlarmArmed(DEFAULT_IDLE_ALARM_MS);
    }
    return result;
  }

  async getRunnerMetrics(): Promise<SlotRunnerMetrics | null> {
    if (!this.runnerPromise) return null;
    const runner = await this.runnerPromise;
    return runKernelEffect(runner.getMetrics);
  }

  private async ensureAlarmArmed(delayMs: number): Promise<void> {
    const target = Date.now() + Math.max(25, delayMs);
    const existing = await this.ctx.storage.getAlarm();
    if (existing === null || existing > target) {
      await this.ctx.storage.setAlarm(target);
    }
  }

  private getOrCreateRunner(overrideMaxSlots?: number): Promise<RuntimeSlotRunner> {
    const effectiveSlots = Math.max(1, Math.floor(overrideMaxSlots ?? this.runnerMaxSlots));
    if (this.runnerPromise && overrideMaxSlots === undefined) {
      return this.runnerPromise;
    }

    const executor = this.stepExecutor!;
    const brainLayer = Layer.succeed(BrainStepExecutorPort, {
      executeStep: ({ claim, currentFence, signal }) =>
        Effect.gen(function* () {
          const fence = yield* currentFence;
          const outcome = yield* Effect.tryPromise({
            try: async () => {
              self.inFlightSlotCount += 1;
              try {
                return await executor(claim.projection, { shard: self, fence, signal });
              } finally {
                self.inFlightSlotCount = Math.max(0, self.inFlightSlotCount - 1);
              }
            },
            catch: (error) =>
              signal.aborted
                ? new BrainCancelledError({
                    workspaceId: fence.workspaceId,
                    sessionId: fence.sessionId,
                    threadId: fence.threadId,
                    reason: String(signal.reason ?? "aborted"),
                  })
                : new BrainStepError({
                    workspaceId: fence.workspaceId,
                    sessionId: fence.sessionId,
                    threadId: fence.threadId,
                    reason: error instanceof Error ? error.message : String(error),
                    cause: error,
                    retryable: false,
                  }),
          });
          return {
            nextReadyKind: outcome?.nextReadyKind,
            nextReadyAtMs: outcome?.nextReadyAtMs,
          };
        }),
    });
    const self = this;

    const layer = Layer.mergeAll(
      makeControlPlaneLayerFromProjectionStore(this.projectionStore),
      brainLayer,
      NoopEphemeralFanoutLayer,
    );

    const created = runKernelEffect(
      makeRuntimeSlotRunner({
        ownerId: `tenant-shard:${this.ctx.id.toString()}`,
        maxSlots: effectiveSlots,
        leaseTtlMs: 30_000,
      }).pipe(Effect.provide(layer)),
    );
    if (overrideMaxSlots === undefined) {
      this.runnerPromise = created;
    }
    return created;
  }

  override async alarm(): Promise<void> {
    this.ensureSchema();
    // Bound alarm-driven concurrency to stay safely under CF's 6 simultaneous outbound fetches/invocation.
    await this.pump({ maxSlots: Math.min(this.runnerMaxSlots, DEFAULT_ALARM_MAX_SLOTS) });
  }

  override async webSocketMessage(_ws: WebSocket, _message: string | ArrayBuffer): Promise<void> {
    // Hibernatable WebSockets are push-only subscriptions; no work needed on client keepalives.
  }

  override async webSocketClose(ws: WebSocket, code: number, reason: string): Promise<void> {
    try {
      ws.close(code, reason);
    } catch {
      // Socket already closed.
    }
  }

  private handleWebSocketUpgrade(
    request: Request,
    workspaceId: string,
    sessionId: string,
  ): Response {
    const bound = this.assertTenantScope(workspaceId);
    const url = new URL(request.url);
    const includes = (url.searchParams.get("include") ?? "")
      .split(",")
      .map((part) => part.trim())
      .filter(Boolean);
    const includeChunks = includes.includes("chunks");
    const lastEventIdRaw =
      request.headers.get("Last-Event-ID") ?? url.searchParams.get("after_seq");
    const lastEventId = lastEventIdRaw !== null ? Number.parseInt(lastEventIdRaw, 10) : NaN;
    const wantsReplay =
      request.headers.get("x-oma-replay") === "1" || Number.isFinite(lastEventId);

    const pair = new WebSocketPair();
    const tags = [wsTenantTag(bound), wsSessionTag(sessionId), ...(includeChunks ? ["chunks"] : [])];
    this.ctx.acceptWebSocket(pair[1], tags);

    if (wantsReplay) {
      const events = this.listEvents(
        bound,
        sessionId,
        Number.isFinite(lastEventId) ? lastEventId : 0,
      );
      for (const item of events) {
        if (!includeChunks && !isSpecEvent(item.event.type)) continue;
        pair[1].send(JSON.stringify(item.event));
      }
    }

    return new Response(null, { status: 101, webSocket: pair[0] });
  }

  override async fetch(request: Request): Promise<Response> {
    try {
      this.ensureSchema();
      const url = new URL(request.url);
      const workspaceId = request.headers.get("x-oma-workspace-id") ?? url.searchParams.get("workspace_id") ?? "";

      if (url.pathname === "/health" && request.method === "GET") {
        return jsonResponse({
          status: "ok",
          workspaceId: this.boundWorkspaceId,
          cache: this.hotCache.stats(),
          websocketCount: this.ctx.getWebSockets().length,
          load: this.getLoadSnapshot(),
        });
      }

      if (url.pathname === "/load" && request.method === "GET") {
        if (workspaceId) this.assertTenantScope(workspaceId);
        return jsonResponse({
          workspaceId: this.boundWorkspaceId,
          ...this.getLoadSnapshot(),
        });
      }

      if (url.pathname === "/__internal/shards" && request.method === "GET") {
        const shards = this.listRegisteredShards(workspaceId);
        return jsonResponse({ workspace_id: this.boundWorkspaceId, shards });
      }

      if (url.pathname === "/__internal/allocate-shard" && request.method === "POST") {
        const body = (await request.json().catch(() => ({}))) as {
          pinned_shard_key?: string;
          policy?: Partial<TenantShardAutoScalePolicy>;
        };
        const decision = this.allocateShard({
          workspaceId,
          pinnedShardKey: body.pinned_shard_key,
          policy: body.policy,
        });
        return jsonResponse(decision);
      }

      if (url.pathname === "/__internal/shard-load" && request.method === "POST") {
        const body = (await request.json()) as {
          shard_index?: number;
          load?: TenantShardLoadMetrics;
          policy?: Partial<TenantShardAutoScalePolicy>;
        };
        if (typeof body.shard_index !== "number" || !body.load) {
          return jsonResponse({ error: "shard_index_and_load_required" }, 400);
        }
        const updated = this.reportShardLoad({
          workspaceId,
          shardIndex: body.shard_index,
          load: body.load,
          policy: body.policy,
        });
        return jsonResponse({ shard: updated });
      }

      if (url.pathname === "/__internal/pump" && request.method === "POST") {
        if (workspaceId) this.assertTenantScope(workspaceId);
        const result = await this.pump();
        return jsonResponse(result);
      }

      if (url.pathname === "/sessions" && request.method === "GET") {
        const sessions = this.listSessions(workspaceId);
        return jsonResponse({ workspace_id: this.boundWorkspaceId, sessions });
      }

      const match = url.pathname.match(/^\/sessions\/([^/]+)(\/.*)?$/);
      if (!match) {
        return jsonResponse({ error: "not_found" }, 404);
      }

      const sessionId = decodeURIComponent(match[1]!);
      const subPath = match[2] ?? "/";

      if (
        (subPath === "/ws" || subPath === "/events/stream") &&
        request.headers.get("Upgrade")?.toLowerCase() === "websocket"
      ) {
        return this.handleWebSocketUpgrade(request, workspaceId, sessionId);
      }

      if (subPath === "/init" && request.method === "POST") {
        const body = (await request.json().catch(() => ({}))) as {
          agent_id?: string;
          environment_id?: string;
          title?: string;
          config?: Record<string, unknown>;
        };
        const session = this.initSession({
          workspaceId,
          sessionId,
          agentId: body.agent_id,
          environmentId: body.environment_id,
          title: body.title,
          config: body.config,
        });
        return jsonResponse({ session }, 200);
      }

      if (subPath === "/events" && request.method === "GET") {
        const afterSeqRaw = url.searchParams.get("after_seq");
        const afterSeq = afterSeqRaw ? Number.parseInt(afterSeqRaw, 10) || 0 : 0;
        const events = this.listEvents(workspaceId, sessionId, afterSeq);
        return jsonResponse({ events });
      }

      if (subPath === "/events" && request.method === "POST") {
        const body = (await request.json()) as {
          events?: SessionEvent[];
          event?: SessionEvent;
          thread_id?: string;
        };
        const events = Array.isArray(body.events)
          ? body.events
          : body.event
            ? [body.event]
            : [];
        if (events.length === 0) {
          return jsonResponse({ error: "events_required" }, 400);
        }
        const result = await this.commitEvents({
          workspaceId,
          sessionId,
          threadId: body.thread_id,
          events,
        });
        return jsonResponse({
          committed: result.committed.map((c) => ({ seq: c.seq, id: c.id, type: c.type })),
          projection: result.projection,
        });
      }

      if (subPath === "/projection" && request.method === "GET") {
        const threadId = url.searchParams.get("thread_id") ?? PRIMARY_SESSION_THREAD_ID;
        const projection = await this.getProjection(workspaceId, sessionId, threadId);
        return jsonResponse({ projection, cache: this.hotCache.stats() });
      }

      if (subPath === "/rebuild" && request.method === "POST") {
        const bound = this.assertTenantScope(workspaceId);
        const body = (await request.json().catch(() => ({}))) as { thread_id?: string };
        const threadId = body.thread_id ?? PRIMARY_SESSION_THREAD_ID;
        this.hotCache.evictSession(sessionId);
        const projection = await this.projectionStore.rebuildFromEventLog({
          workspaceId: bound,
          sessionId,
          threadId,
        });
        return jsonResponse({ projection });
      }

      if (subPath === "/tool-requests" && request.method === "POST") {
        const body = (await request.json()) as {
          requests?: Omit<ToolRequestInput, "workspaceId" | "sessionId">[];
        };
        if (!Array.isArray(body.requests) || body.requests.length === 0) {
          return jsonResponse({ error: "requests_required" }, 400);
        }
        const created = await this.enqueueToolRequests({
          workspaceId,
          sessionId,
          requests: body.requests,
        });
        return jsonResponse({ requests: created });
      }

      if (subPath === "/tool-result" && request.method === "POST") {
        const body = (await request.json()) as {
          tool_use_id?: string;
          content?: unknown;
          is_error?: boolean;
          thread_id?: string;
          event_id?: string;
          request_completion?: {
            fence: ToolRequestFence;
            result: Omit<
              ToolRequestResult,
              "idempotencyKey" | "completedByAttemptId" | "completedByGeneration" | "publishedAt"
            >;
          };
        };
        if (!body.tool_use_id) {
          return jsonResponse({ error: "tool_use_id_required" }, 400);
        }
        const outcome = await this.acceptToolResult({
          workspaceId,
          sessionId,
          threadId: body.thread_id,
          toolUseId: body.tool_use_id,
          content: body.content ?? [],
          isError: body.is_error,
          eventId: body.event_id,
          requestCompletion: body.request_completion,
        });
        return jsonResponse(outcome);
      }

      return jsonResponse({ error: "not_found" }, 404);
    } catch (error) {
      if (error instanceof TenantScopeError) {
        return jsonResponse({ error: error.message }, error.status);
      }
      return jsonResponse(
        { error: error instanceof Error ? error.message : String(error) },
        500,
      );
    }
  }
}

class TenantScopeError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = "TenantScopeError";
  }
}
