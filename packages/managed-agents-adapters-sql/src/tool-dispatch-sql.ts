import type { SqlClient, SqlTransaction } from "@open-managed-agents/sql-client";
import {
  canClaimToolRequest,
  compareToolRequestAdmissionOrder,
  decideExpiredToolRequest,
  DEFAULT_MAX_TOOL_REQUEST_ATTEMPTS,
  EXHAUSTED_TOOL_REQUEST_CONTENT,
  isSameCompletedToolRequestFence,
  matchesToolNameFilter,
  matchesToolRequestFence,
  PRIMARY_TOOL_THREAD_ID,
  selectPublishableItems,
  toToolRequestFenceRecord,
  toToolRequestRecord,
  UNKNOWN_LEASE_EXPIRED_CONTENT,
  type CancelToolRequestResult,
  type CompleteToolRequestResult,
  type PollToolRequests,
  type PollToolRequestsResult,
  type ReclaimExpiredToolRequests,
  type ReclaimExpiredToolRequestsResult,
  type RenewToolRequestResult,
  type ToolExecutionConcurrency,
  type ToolRequest,
  type ToolRequestClaim,
  type ToolRequestFence,
  type ToolRequestInput,
  type ToolRequestResult,
  type ToolRequestStorePort,
} from "@open-managed-agents/session-runtime-contract/tool-dispatch";

type SqlToolDispatchDialect = "sqlite" | "postgres" | "mysql";

export interface SqlToolRequestStoreOptions {
  dialect?: SqlToolDispatchDialect;
}

interface ToolRequestRow {
  id: string;
  idempotency_key: string;
  workspace_id: string;
  session_id: string;
  session_thread_id: string | null;
  tool_use_id: string;
  tool_name: string;
  args_json: string;
  concurrency: ToolExecutionConcurrency;
  resource_key: string | null;
  created_at_ms: number | string;
  available_at_ms: number | string;
  state: ToolRequest["state"];
  attempt_count: number | string;
  revision: number | string;
  owner_id: string | null;
  attempt_id: string | null;
  generation: number | string | null;
  claimed_at_ms: number | string | null;
  lease_expires_at_ms: number | string | null;
  result_json: string | null;
  published_at_ms?: number | string | null;
  sandbox_token_hashes?: string | null;
  sealed_egress_ca?: string | null;
  cancelled_at_ms: number | string | null;
}

function numberValue(value: number | string | null): number | null {
  if (value === null) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function iso(value: number | string | null): string | null {
  const milliseconds = numberValue(value);
  return milliseconds === null ? null : new Date(milliseconds).toISOString();
}

function parseJson<T>(value: string, field: string): T {
  try {
    return JSON.parse(value) as T;
  } catch (error) {
    throw new Error(`Invalid ${field} in managed_tool_requests`, { cause: error });
  }
}

function rowToRequest(row: ToolRequestRow): ToolRequest {
  const claim: ToolRequestClaim | null = row.owner_id && row.attempt_id && row.generation !== null &&
    row.claimed_at_ms !== null && row.lease_expires_at_ms !== null
    ? {
        ownerId: row.owner_id,
        attemptId: row.attempt_id,
        generation: Number(row.generation),
        claimedAt: iso(row.claimed_at_ms)!,
        leaseExpiresAt: iso(row.lease_expires_at_ms)!,
      }
    : null;
  const parsedResult = row.result_json === null
    ? null
    : parseJson<ToolRequestResult>(row.result_json, "result_json");
  const publishedAt = iso(row.published_at_ms ?? null);
  const result = parsedResult === null
    ? null
    : publishedAt !== null && !parsedResult.publishedAt
      ? { ...parsedResult, publishedAt }
      : parsedResult;
  return {
    id: row.id,
    idempotencyKey: row.idempotency_key,
    workspaceId: row.workspace_id,
    sessionId: row.session_id,
    ...(row.session_thread_id === null ? {} : { sessionThreadId: row.session_thread_id }),
    toolUseId: row.tool_use_id,
    toolName: row.tool_name,
    args: parseJson<unknown>(row.args_json, "args_json"),
    concurrency: row.concurrency,
    ...(row.resource_key === null ? {} : { resourceKey: row.resource_key }),
    createdAt: iso(row.created_at_ms)!,
    availableAt: iso(row.available_at_ms)!,
    state: row.state,
    attemptCount: Number(row.attempt_count),
    revision: Number(row.revision),
    claim,
    result,
    cancelledAt: iso(row.cancelled_at_ms),
  };
}

function fingerprint(input: Pick<ToolRequestInput, "workspaceId" | "sessionId" | "sessionThreadId" | "toolUseId" | "toolName" | "args" | "concurrency" | "resourceKey">): string {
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

function compareAdmissionOrder(left: ToolRequest, right: ToolRequest): number {
  return compareToolRequestAdmissionOrder(
    { createdAtMs: milliseconds(left.createdAt), id: left.id },
    { createdAtMs: milliseconds(right.createdAt), id: right.id },
  );
}

function ancestorDirKeys(path: string): string[] {
  const keys = ["dir:/"];
  if (path === "/") return keys;
  const parts = path.split("/").filter(Boolean);
  let current = "";
  for (const part of parts) {
    current += `/${part}`;
    keys.push(`dir:${current}`);
  }
  return keys;
}

function buildSqliteResourceOverlapSql(
  alias: string,
  resourceKey: string,
): { sql: string; params: unknown[] } {
  if (resourceKey.startsWith("file:")) {
    const path = resourceKey.slice(5);
    const keys = [resourceKey, ...ancestorDirKeys(path)];
    return {
      sql: `${alias}.resource_key IN (${keys.map(() => "?").join(",")})`,
      params: keys,
    };
  }
  if (resourceKey.startsWith("dir:")) {
    const path = resourceKey.slice(4);
    const exactAndAncestors = [...ancestorDirKeys(path), `file:${path}`];
    const filePrefix = path === "/" ? "file:/" : `file:${path}/`;
    const dirPrefix = path === "/" ? "dir:/" : `dir:${path}/`;
    return {
      sql: `(${alias}.resource_key IN (${exactAndAncestors.map(() => "?").join(",")}) OR SUBSTR(${alias}.resource_key, 1, ?) = ? OR SUBSTR(${alias}.resource_key, 1, ?) = ?)`,
      params: [...exactAndAncestors, filePrefix.length, filePrefix, dirPrefix.length, dirPrefix],
    };
  }
  return {
    sql: `${alias}.resource_key=?`,
    params: [resourceKey],
  };
}

function buildSqliteConflictClause(
  alias: string,
  candidate: ToolRequest,
  sessionScopeKey: string,
): { sql: string; params: unknown[] } {
  if (candidate.concurrency === "exclusive") {
    return { sql: "", params: [] };
  }
  const sessionWide = candidate.resourceKey === undefined || candidate.resourceKey === sessionScopeKey;
  if (candidate.concurrency === "parallel_safe") {
    if (sessionWide) {
      return {
        sql: `AND (${alias}.concurrency='exclusive' OR (${alias}.concurrency='resource_serial' AND (${alias}.resource_key IS NULL OR ${alias}.resource_key=?)))`,
        params: [sessionScopeKey],
      };
    }
    const overlap = buildSqliteResourceOverlapSql(alias, candidate.resourceKey!);
    return {
      sql: `AND (${alias}.concurrency='exclusive' OR (${alias}.concurrency='resource_serial' AND (${alias}.resource_key IS NULL OR ${alias}.resource_key=? OR ${overlap.sql})))`,
      params: [sessionScopeKey, ...overlap.params],
    };
  }
  // candidate.concurrency === "resource_serial"
  if (sessionWide) {
    return { sql: "", params: [] };
  }
  const overlap = buildSqliteResourceOverlapSql(alias, candidate.resourceKey!);
  return {
    sql: `AND (${alias}.concurrency='exclusive' OR (${alias}.concurrency='resource_serial' AND (${alias}.resource_key IS NULL OR ${alias}.resource_key=?)) OR (${alias}.resource_key IS NOT NULL AND ${overlap.sql}))`,
    params: [sessionScopeKey, ...overlap.params],
  };
}

function fenceMatches(request: ToolRequest, fence: ToolRequestFence): boolean {
  return matchesToolRequestFence(toToolRequestRecord(request), toToolRequestFenceRecord(fence));
}

function isSameCompletedFence(request: ToolRequest, fence: ToolRequestFence): boolean {
  return isSameCompletedToolRequestFence(toToolRequestRecord(request), toToolRequestFenceRecord(fence));
}

function fenceFrom(request: ToolRequest): ToolRequestFence {
  if (request.claim === null) throw new Error("Cannot create a fence for an unclaimed tool request");
  return {
    requestId: request.id,
    workspaceId: request.workspaceId,
    sessionId: request.sessionId,
    attemptId: request.claim.attemptId,
    ownerId: request.claim.ownerId,
    generation: request.claim.generation,
    expiresAt: request.claim.leaseExpiresAt,
  };
}

function milliseconds(value: string): number {
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) throw new Error(`Invalid timestamp ${value}`);
  return parsed;
}

function sqlNow(value: string): number {
  return milliseconds(value);
}

/**
 * SQL implementation of the durable tool-dispatch contract across Cloudflare D1
 * (SQLite), Node PostgreSQL, and Node MySQL.
 *
 * - SQLite/D1 uses per-session admission evaluation + atomic CAS updates.
 * - PostgreSQL serializes per-session claims with transaction-scoped advisory
 *   locks (`pg_advisory_xact_lock`) plus ordered row locks.
 * - MySQL serializes per-session claims with deterministic primary-key ordered
 *   `FOR UPDATE` over active/queued session rows (avoiding `SKIP LOCKED`
 *   cross-request race windows) and uses primary-key CAS for expiry/cancel to
 *   prevent secondary-index range-lock deadlocks.
 */
export class SqlToolRequestStore implements ToolRequestStorePort {
  private readonly dialect: SqlToolDispatchDialect;

  constructor(
    private readonly sql: SqlClient,
    options: SqlToolRequestStoreOptions = {},
  ) {
    this.dialect = options.dialect ?? "sqlite";
  }

  private exactEq(column: string): string {
    return this.dialect === "mysql" ? `BINARY ${column}=BINARY ?` : `${column}=?`;
  }

  private prefixEq(column: string, prefix: string): string {
    const expr = `SUBSTR(${column}, 1, ${prefix.length})`;
    return this.dialect === "mysql" ? `BINARY ${expr}=BINARY ?` : `${expr}=?`;
  }

  private buildToolNameFilterSql(
    input: PollToolRequests,
  ): { possible: false } | { possible: true; clauses: string[]; bindings: unknown[] } {
    const clauses: string[] = [];
    const bindings: unknown[] = [];
    const hasInclude = input.toolNames !== undefined || input.toolNamePrefixes !== undefined;
    if (hasInclude) {
      const includeParts: string[] = [];
      for (const name of input.toolNames ?? []) {
        includeParts.push(this.exactEq("tool_name"));
        bindings.push(name);
      }
      for (const prefix of input.toolNamePrefixes ?? []) {
        includeParts.push(this.prefixEq("tool_name", prefix));
        bindings.push(prefix);
      }
      if (includeParts.length === 0) return { possible: false };
      clauses.push(`(${includeParts.join(" OR ")})`);
    }
    const excludeParts: string[] = [];
    for (const name of input.excludeToolNames ?? []) {
      excludeParts.push(this.exactEq("tool_name"));
      bindings.push(name);
    }
    for (const prefix of input.excludeToolNamePrefixes ?? []) {
      excludeParts.push(this.prefixEq("tool_name", prefix));
      bindings.push(prefix);
    }
    if (excludeParts.length > 0) {
      clauses.push(`NOT (${excludeParts.join(" OR ")})`);
    }
    return { possible: true, clauses, bindings };
  }

  async enqueue(input: ToolRequestInput) {
    const createdAt = milliseconds(input.createdAt);
    const availableAt = milliseconds(input.availableAt ?? input.createdAt);
    const insert = this.dialect === "mysql"
      ? `INSERT IGNORE INTO managed_tool_requests
          (id,idempotency_key,workspace_id,session_id,session_thread_id,tool_use_id,tool_name,args_json,concurrency,resource_key,created_at_ms,available_at_ms,state,attempt_count,revision)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,'queued',0,1)`
      : `INSERT INTO managed_tool_requests
          (id,idempotency_key,workspace_id,session_id,session_thread_id,tool_use_id,tool_name,args_json,concurrency,resource_key,created_at_ms,available_at_ms,state,attempt_count,revision)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,'queued',0,1)
         ON CONFLICT DO NOTHING`;
    const inserted = await this.sql.prepare(insert).bind(
      input.id,
      input.idempotencyKey,
      input.workspaceId,
      input.sessionId,
      input.sessionThreadId ?? null,
      input.toolUseId,
      input.toolName,
      JSON.stringify(input.args),
      input.concurrency,
      input.resourceKey ?? null,
      createdAt,
      availableAt,
    ).run();
    const row = await this.sql.prepare(
      `SELECT * FROM managed_tool_requests WHERE ${this.exactEq("id")} OR ${this.exactEq("idempotency_key")} LIMIT 1`,
    ).bind(input.id, input.idempotencyKey).first<ToolRequestRow>();
    if (row === null) throw new Error("Tool request insert was not observable");
    const request = rowToRequest(row);
    if (request.id !== input.id || request.idempotencyKey !== input.idempotencyKey) {
      return { type: "conflict" as const, request };
    }
    if (fingerprint(request) !== fingerprint(input)) return { type: "conflict" as const, request };
    return inserted.meta.changes === 1
      ? { type: "enqueued" as const, request }
      : { type: "replayed" as const, request };
  }

  async reclaimExpired(input: ReclaimExpiredToolRequests): Promise<ReclaimExpiredToolRequestsResult> {
    const now = sqlNow(input.now);
    const nowIso = new Date(now).toISOString();
    const maxAttempts = input.maxAttempts ?? DEFAULT_MAX_TOOL_REQUEST_ATTEMPTS;
    if (!Number.isSafeInteger(maxAttempts) || maxAttempts <= 0) {
      throw new RangeError("maxAttempts must be a positive integer");
    }
    const conditions = ["state='claimed'", "lease_expires_at_ms<=?"];
    const bindings: unknown[] = [now];
    if (input.workspaceId !== undefined) {
      conditions.push(this.exactEq("workspace_id"));
      bindings.push(input.workspaceId);
    }
    if (input.sessionId !== undefined) {
      conditions.push(this.exactEq("session_id"));
      bindings.push(input.sessionId);
    }
    const expiredRows = await this.sql.prepare(
      `SELECT * FROM managed_tool_requests WHERE ${conditions.join(" AND ")} ORDER BY id LIMIT 200`,
    ).bind(...bindings).all<ToolRequestRow>();
    const expired = (expiredRows.results ?? []).map(rowToRequest).sort(compareAdmissionOrder);
    const requeued: ToolRequest[] = [];
    const unknownOutcome: ToolRequest[] = [];
    const exhausted: ToolRequest[] = [];

    // Update row-by-row using primary key + revision CAS so MySQL never takes
    // secondary-index range locks that can deadlock with renew/complete.
    for (const candidate of expired) {
      const expiryDecision = decideExpiredToolRequest(candidate, maxAttempts);
      if (expiryDecision === "dispatched_unknown") {
        const result: ToolRequestResult = {
          status: "failed",
          isError: true,
          outcome: "dispatched_unknown",
          content: UNKNOWN_LEASE_EXPIRED_CONTENT,
          completedAt: nowIso,
          idempotencyKey: candidate.idempotencyKey,
          publishedAt: null,
        };
        const updated = await this.sql.prepare(`
          UPDATE managed_tool_requests
          SET state='completed', revision=revision+1, owner_id=NULL, attempt_id=NULL,
              generation=NULL, claimed_at_ms=NULL, lease_expires_at_ms=NULL,
              sandbox_token_hashes=NULL, sealed_egress_ca=NULL, result_json=?, published_at_ms=NULL
          WHERE ${this.exactEq("id")} AND state='claimed' AND revision=? AND lease_expires_at_ms<=?
        `).bind(JSON.stringify(result), candidate.id, candidate.revision, now).run();
        if (updated.meta.changes === 1) {
          const settled = await this.find({ requestId: candidate.id });
          if (settled !== null) unknownOutcome.push(settled);
        }
      } else if (expiryDecision === "exhausted") {
        const result: ToolRequestResult = {
          status: "failed",
          isError: true,
          exhausted: true,
          content: EXHAUSTED_TOOL_REQUEST_CONTENT,
          completedAt: nowIso,
          idempotencyKey: candidate.idempotencyKey,
          publishedAt: null,
        };
        const updated = await this.sql.prepare(`
          UPDATE managed_tool_requests
          SET state='completed', revision=revision+1, owner_id=NULL, attempt_id=NULL,
              generation=NULL, claimed_at_ms=NULL, lease_expires_at_ms=NULL,
              sandbox_token_hashes=NULL, sealed_egress_ca=NULL, result_json=?, published_at_ms=NULL
          WHERE ${this.exactEq("id")} AND state='claimed' AND revision=? AND lease_expires_at_ms<=?
        `).bind(JSON.stringify(result), candidate.id, candidate.revision, now).run();
        if (updated.meta.changes === 1) {
          const settled = await this.find({ requestId: candidate.id });
          if (settled !== null) exhausted.push(settled);
        }
      } else {
        const updated = await this.sql.prepare(`
          UPDATE managed_tool_requests
          SET state='queued', revision=revision+1, owner_id=NULL, attempt_id=NULL,
              generation=NULL, claimed_at_ms=NULL, lease_expires_at_ms=NULL,
              sandbox_token_hashes=NULL, sealed_egress_ca=NULL, available_at_ms=?
          WHERE ${this.exactEq("id")} AND state='claimed' AND revision=? AND lease_expires_at_ms<=?
        `).bind(now, candidate.id, candidate.revision, now).run();
        if (updated.meta.changes === 1) {
          const refreshed = await this.find({ requestId: candidate.id });
          if (refreshed !== null) requeued.push(refreshed);
        }
      }
    }
    return { requeued, unknownOutcome, exhausted };
  }

  async poll(input: PollToolRequests): Promise<PollToolRequestsResult> {
    const now = sqlNow(input.now);
    if (!Number.isSafeInteger(input.leaseTtlMs) || input.leaseTtlMs <= 0) {
      throw new RangeError("leaseTtlMs must be a positive integer");
    }
    const limit = input.limit ?? 1;
    if (!Number.isSafeInteger(limit) || limit <= 0) throw new RangeError("limit must be a positive integer");
    if (input.maxSessionConcurrency !== undefined && (!Number.isSafeInteger(input.maxSessionConcurrency) || input.maxSessionConcurrency <= 0)) {
      throw new RangeError("maxSessionConcurrency must be a positive integer");
    }
    if (input.skipReclaim !== true) {
      await this.reclaimExpired({
        now: input.now,
        maxAttempts: input.maxAttempts,
        workspaceId: input.workspaceId,
        sessionId: input.sessionId,
      });
    }
    if (this.dialect !== "sqlite") {
      const transactions = this.sql.rowLockTransactions;
      if (!transactions) throw new Error("Tool request polling requires row-lock transactions for this SQL dialect");
      const lockTables = this.dialect === "mysql"
        ? ["managed_tool_requests", "managed_tool_request_locks"]
        : ["managed_tool_requests"];
      const capability = await transactions.capability(lockTables);
      if (!capability.supported) throw new Error(`Tool request row-lock authority unavailable: ${capability.reason}`);
      return this.pollWithRowLocks(transactions, input, now, limit);
    }
    return this.pollSqlite(input, now, limit);
  }

  async renew(input: { fence: ToolRequestFence; renewedAt: string; leaseTtlMs: number }): Promise<RenewToolRequestResult> {
    if (!Number.isSafeInteger(input.leaseTtlMs) || input.leaseTtlMs <= 0) {
      throw new RangeError("leaseTtlMs must be a positive integer");
    }
    const renewedAt = sqlNow(input.renewedAt);
    const expiresAt = renewedAt + input.leaseTtlMs;
    const result = await this.sql.prepare(`
      UPDATE managed_tool_requests
      SET lease_expires_at_ms=?, revision=revision+1
      WHERE ${this.exactEq("id")} AND state='claimed' AND ${this.exactEq("workspace_id")} AND ${this.exactEq("session_id")}
        AND ${this.exactEq("owner_id")} AND ${this.exactEq("attempt_id")} AND generation=? AND lease_expires_at_ms=?
        AND lease_expires_at_ms>?
    `).bind(
      expiresAt,
      input.fence.requestId,
      input.fence.workspaceId,
      input.fence.sessionId,
      input.fence.ownerId,
      input.fence.attemptId,
      input.fence.generation,
      milliseconds(input.fence.expiresAt),
      renewedAt,
    ).run();
    if (result.meta.changes !== 1) return { type: "lost" };
    return {
      type: "renewed",
      fence: { ...input.fence, expiresAt: new Date(expiresAt).toISOString() },
    };
  }

  async complete(input: {
    fence: ToolRequestFence;
    result: Omit<ToolRequestResult, "idempotencyKey" | "completedByAttemptId" | "completedByGeneration" | "publishedAt">;
  }): Promise<CompleteToolRequestResult> {
    const current = await this.find({ requestId: input.fence.requestId });
    if (current === null) return { type: "lost" };
    if (current.state === "completed" && current.result !== null) {
      return isSameCompletedFence(current, input.fence)
        ? { type: "replayed", request: current }
        : { type: "lost" };
    }
    const completedAt = sqlNow(input.result.completedAt);
    if (!fenceMatches(current, input.fence) || milliseconds(input.fence.expiresAt) <= completedAt) return { type: "lost" };
    const result: ToolRequestResult = {
      ...input.result,
      completedAt: new Date(completedAt).toISOString(),
      idempotencyKey: current.idempotencyKey,
      completedByAttemptId: input.fence.attemptId,
      completedByGeneration: input.fence.generation,
      publishedAt: null,
    };
    const written = await this.sql.prepare(`
      UPDATE managed_tool_requests
      SET state='completed', revision=revision+1, owner_id=NULL, attempt_id=NULL,
          generation=NULL, claimed_at_ms=NULL, lease_expires_at_ms=NULL,
          sandbox_token_hashes=NULL, sealed_egress_ca=NULL, result_json=?, published_at_ms=NULL
      WHERE ${this.exactEq("id")} AND state='claimed' AND ${this.exactEq("workspace_id")} AND ${this.exactEq("session_id")}
        AND ${this.exactEq("owner_id")} AND ${this.exactEq("attempt_id")} AND generation=? AND lease_expires_at_ms=?
        AND lease_expires_at_ms>?
    `).bind(
      JSON.stringify(result),
      input.fence.requestId,
      input.fence.workspaceId,
      input.fence.sessionId,
      input.fence.ownerId,
      input.fence.attemptId,
      input.fence.generation,
      milliseconds(input.fence.expiresAt),
      completedAt,
    ).run();
    if (written.meta.changes !== 1) {
      const after = await this.find({ requestId: input.fence.requestId });
      if (after !== null && isSameCompletedFence(after, input.fence)) {
        return { type: "replayed", request: after };
      }
      return { type: "lost" };
    }
    const settled = await this.find({ requestId: input.fence.requestId });
    return settled === null ? { type: "lost" } : { type: "completed", request: settled };
  }

  async cancel(input: { requestId: string; cancelledAt: string; fence?: ToolRequestFence }): Promise<CancelToolRequestResult> {
    const current = await this.find({ requestId: input.requestId });
    if (current === null) return { type: "lost" };
    if (current.state === "completed" || current.state === "cancelled") return { type: "already_settled", request: current };
    const cancelledAt = sqlNow(input.cancelledAt);
    if (current.state === "claimed") {
      if (!input.fence || !fenceMatches(current, input.fence) || milliseconds(input.fence.expiresAt) <= cancelledAt) return { type: "lost" };
    }
    const bindings: unknown[] = [cancelledAt, input.requestId, current.revision];
    let where = `${this.exactEq("id")} AND revision=? AND state IN ('queued','claimed')`;
    if (current.state === "claimed" && input.fence) {
      where += ` AND ${this.exactEq("owner_id")} AND ${this.exactEq("attempt_id")} AND generation=? AND lease_expires_at_ms=? AND lease_expires_at_ms>?`;
      bindings.push(input.fence.ownerId, input.fence.attemptId, input.fence.generation, milliseconds(input.fence.expiresAt), cancelledAt);
    }
    const result = await this.sql.prepare(`
      UPDATE managed_tool_requests
      SET state='cancelled', cancelled_at_ms=?, revision=revision+1, owner_id=NULL, attempt_id=NULL,
          generation=NULL, claimed_at_ms=NULL, lease_expires_at_ms=NULL, sandbox_token_hashes=NULL, sealed_egress_ca=NULL
      WHERE ${where}
    `).bind(...bindings).run();
    if (result.meta.changes !== 1) return { type: "lost" };
    const settled = await this.find({ requestId: input.requestId });
    return settled === null ? { type: "lost" } : { type: "cancelled", request: settled };
  }

  async cancelSession(input: {
    workspaceId: string;
    sessionId: string;
    sessionThreadId?: string;
    cancelledAt: string;
  }): Promise<ToolRequest[]> {
    const cancelledAt = sqlNow(input.cancelledAt);
    const rows = await this.sql.prepare(
      `SELECT * FROM managed_tool_requests WHERE ${this.exactEq("workspace_id")} AND ${this.exactEq("session_id")} AND state IN ('queued','claimed') ORDER BY id`,
    ).bind(input.workspaceId, input.sessionId).all<ToolRequestRow>();
    const targets = (rows.results ?? [])
      .map(rowToRequest)
      .filter((request) =>
        input.sessionThreadId === undefined || (request.sessionThreadId ?? PRIMARY_TOOL_THREAD_ID) === input.sessionThreadId,
      )
      .sort(compareAdmissionOrder);
    const cancelled: ToolRequest[] = [];
    for (const target of targets) {
      const updated = await this.sql.prepare(`
        UPDATE managed_tool_requests
        SET state='cancelled', cancelled_at_ms=?, revision=revision+1, owner_id=NULL, attempt_id=NULL,
            generation=NULL, claimed_at_ms=NULL, lease_expires_at_ms=NULL, sandbox_token_hashes=NULL, sealed_egress_ca=NULL
        WHERE ${this.exactEq("id")} AND revision=? AND state IN ('queued','claimed')
      `).bind(cancelledAt, target.id, target.revision).run();
      if (updated.meta.changes === 1) {
        const settled = await this.find({ requestId: target.id });
        if (settled !== null) cancelled.push(settled);
      }
    }
    return cancelled;
  }

  async listPublishable(input: {
    workspaceId?: string;
    sessionId?: string;
    limit?: number;
  } = {}): Promise<ToolRequest[]> {
    const conditions = ["state='completed'", "published_at_ms IS NULL", "result_json IS NOT NULL"];
    const bindings: unknown[] = [];
    if (input.workspaceId !== undefined) {
      conditions.push(this.exactEq("workspace_id"));
      bindings.push(input.workspaceId);
    }
    if (input.sessionId !== undefined) {
      conditions.push(this.exactEq("session_id"));
      bindings.push(input.sessionId);
    }
    const scopeRows = await this.sql.prepare(
      `SELECT DISTINCT workspace_id, session_id FROM managed_tool_requests WHERE ${conditions.join(" AND ")} ORDER BY workspace_id, session_id LIMIT 128`,
    ).bind(...bindings).all<{ workspace_id: string; session_id: string }>();
    const ready: ToolRequest[] = [];
    for (const scope of scopeRows.results ?? []) {
      const sessionRows = await this.sql.prepare(
        `SELECT * FROM managed_tool_requests
         WHERE ${this.exactEq("workspace_id")} AND ${this.exactEq("session_id")}
           AND (state IN ('queued','claimed') OR (state='completed' AND published_at_ms IS NULL))
         ORDER BY created_at_ms, id`,
      ).bind(scope.workspace_id, scope.session_id).all<ToolRequestRow>();
      const wrapped = (sessionRows.results ?? []).map((row) => {
        const item = rowToRequest(row);
        return {
          item,
          id: item.id,
          workspaceId: item.workspaceId,
          sessionId: item.sessionId,
          ...(item.sessionThreadId !== undefined ? { sessionThreadId: item.sessionThreadId } : {}),
          state: item.state,
          createdAtMs: milliseconds(item.createdAt),
        };
      });
      const selected = selectPublishableItems(
        wrapped,
        (entry) => entry.item.state === "completed" && entry.item.result !== null && !entry.item.result.publishedAt,
        input.limit === undefined ? {} : { limit: input.limit - ready.length },
      );
      ready.push(...selected.map((entry) => entry.item));
      if (input.limit !== undefined && ready.length >= input.limit) return ready;
    }
    return ready;
  }

  async markPublished(input: { requestId: string; publishedAt: string }): Promise<boolean> {
    const publishedAtMs = milliseconds(input.publishedAt);
    const canonicalPublishedAt = new Date(publishedAtMs).toISOString();
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const current = await this.find({ requestId: input.requestId });
      if (current === null || current.state !== "completed" || current.result === null) return false;
      if (current.result.publishedAt) return true;
      const nextResult: ToolRequestResult = {
        ...current.result,
        publishedAt: canonicalPublishedAt,
      };
      const updated = await this.sql.prepare(
        `UPDATE managed_tool_requests SET result_json=?, published_at_ms=?, revision=revision+1 WHERE ${this.exactEq("id")} AND revision=? AND state='completed'`,
      ).bind(JSON.stringify(nextResult), publishedAtMs, current.id, current.revision).run();
      if (updated.meta.changes === 1) return true;
    }
    return false;
  }

  async find(input: { requestId: string }): Promise<ToolRequest | null> {
    const row = await this.sql.prepare(
      `SELECT * FROM managed_tool_requests WHERE ${this.exactEq("id")}`,
    ).bind(input.requestId).first<ToolRequestRow>();
    return row === null ? null : rowToRequest(row);
  }

  private async selectCandidateScopes(
    input: PollToolRequests,
    now: number,
    limit: number,
  ): Promise<Array<{ workspaceId: string; sessionId: string }>> {
    const toolFilter = this.buildToolNameFilterSql(input);
    if (!toolFilter.possible) return [];
    const conditions = ["state='queued'", "available_at_ms<=?"];
    const bindings: unknown[] = [now];
    if (input.workspaceId !== undefined) { conditions.push(this.exactEq("workspace_id")); bindings.push(input.workspaceId); }
    if (input.sessionId !== undefined) { conditions.push(this.exactEq("session_id")); bindings.push(input.sessionId); }
    conditions.push(...toolFilter.clauses);
    bindings.push(...toolFilter.bindings);
    const rows = await this.sql.prepare(
      `SELECT workspace_id, session_id, MIN(created_at_ms) AS earliest_ms
       FROM managed_tool_requests
       WHERE ${conditions.join(" AND ")}
       GROUP BY workspace_id, session_id
       ORDER BY earliest_ms, workspace_id, session_id
       LIMIT ?`,
    ).bind(...bindings, Math.max(limit * 4, 32)).all<{ workspace_id: string; session_id: string }>();
    return (rows.results ?? []).map((row) => ({
      workspaceId: row.workspace_id,
      sessionId: row.session_id,
    }));
  }

  private async pollSqlite(input: PollToolRequests, now: number, limit: number): Promise<PollToolRequestsResult> {
    const scopes = await this.selectCandidateScopes(input, now, limit);
    const leases: Array<{ request: ToolRequest; fence: ToolRequestFence }> = [];
    for (const scope of scopes) {
      if (leases.length >= limit) break;
      const rows = await this.sql.prepare(
        "SELECT * FROM managed_tool_requests WHERE workspace_id=? AND session_id=? AND state IN ('queued','claimed') ORDER BY created_at_ms, id",
      ).bind(scope.workspaceId, scope.sessionId).all<ToolRequestRow>();
      const ordered = (rows.results ?? []).map(rowToRequest).sort(compareAdmissionOrder);
      const active = ordered.filter((row) => row.state === "claimed");
      const queued = ordered.filter((row) => row.state === "queued");
      const earlierQueued: ToolRequest[] = [];
      for (const candidate of queued) {
        const eligible =
          matchesToolNameFilter(candidate.toolName, input) &&
          milliseconds(candidate.availableAt ?? candidate.createdAt) <= now;
        if (
          !eligible ||
          leases.length >= limit ||
          !canClaimToolRequest(candidate, active, earlierQueued, input.maxSessionConcurrency)
        ) {
          earlierQueued.push(candidate);
          continue;
        }
        const generation = candidate.attemptCount + 1;
        const leaseExpires = now + input.leaseTtlMs;
        const candidateCreatedAtMs = milliseconds(candidate.createdAt);
        const sessionScopeKey = `${candidate.workspaceId}/${candidate.sessionId}`;
        const activeConflict = buildSqliteConflictClause("active", candidate, sessionScopeKey);
        const earlierConflict = buildSqliteConflictClause("earlier", candidate, sessionScopeKey);
        const concurrencyCapSql = input.maxSessionConcurrency === undefined
          ? ""
          : `AND (
              SELECT COUNT(*) FROM managed_tool_requests active_cap
              WHERE active_cap.state='claimed' AND active_cap.workspace_id=? AND active_cap.session_id=?
            ) < ?`;
        const concurrencyCapParams: unknown[] = input.maxSessionConcurrency === undefined
          ? []
          : [candidate.workspaceId, candidate.sessionId, input.maxSessionConcurrency];
        const updated = await this.sql.prepare(`
          UPDATE managed_tool_requests
          SET state='claimed', attempt_count=attempt_count+1, revision=revision+1,
              owner_id=?, attempt_id=?, generation=?, claimed_at_ms=?, lease_expires_at_ms=?,
              sandbox_token_hashes=NULL, sealed_egress_ca=NULL
          WHERE id=? AND state='queued' AND revision=? AND available_at_ms<=?
            ${concurrencyCapSql}
            AND NOT EXISTS (
              SELECT 1 FROM managed_tool_requests active
              WHERE active.state='claimed' AND active.workspace_id=? AND active.session_id=?
                ${activeConflict.sql}
            )
            AND NOT EXISTS (
              SELECT 1 FROM managed_tool_requests earlier
              WHERE earlier.state='queued' AND earlier.workspace_id=? AND earlier.session_id=?
                AND (earlier.created_at_ms < ? OR (earlier.created_at_ms = ? AND earlier.id < ?))
                ${earlierConflict.sql}
            )
        `).bind(
          input.workerId,
          `${input.workerId}:${candidate.id}:${generation}`,
          generation,
          now,
          leaseExpires,
          candidate.id,
          candidate.revision,
          now,
          ...concurrencyCapParams,
          candidate.workspaceId,
          candidate.sessionId,
          ...activeConflict.params,
          candidate.workspaceId,
          candidate.sessionId,
          candidateCreatedAtMs,
          candidateCreatedAtMs,
          candidate.id,
          ...earlierConflict.params,
        ).run();
        if (updated.meta.changes !== 1) {
          earlierQueued.push(candidate);
          continue;
        }
        const claimed = await this.find({ requestId: candidate.id });
        if (claimed?.claim) {
          active.push(claimed);
          leases.push({ request: claimed, fence: fenceFrom(claimed) });
        }
      }
    }
    return leases.length === 0 ? { type: "empty" } : { type: "claimed", leases };
  }

  private async pollWithRowLocks(
    transactions: NonNullable<SqlClient["rowLockTransactions"]>,
    input: PollToolRequests,
    now: number,
    limit: number,
  ): Promise<PollToolRequestsResult> {
    const scopes = await this.selectCandidateScopes(input, now, limit);
    const leases: Array<{ request: ToolRequest; fence: ToolRequestFence }> = [];
    for (const scope of scopes) {
      if (leases.length >= limit) break;
      const remaining = limit - leases.length;
      const sessionLeases = await transactions.run((tx) =>
        this.pollSessionLocked(tx, scope, input, now, remaining),
      );
      leases.push(...sessionLeases);
    }
    return leases.length === 0 ? { type: "empty" } : { type: "claimed", leases };
  }

  private async pollSessionLocked(
    tx: SqlTransaction,
    scope: { workspaceId: string; sessionId: string },
    input: PollToolRequests,
    now: number,
    limit: number,
  ): Promise<Array<{ request: ToolRequest; fence: ToolRequestFence }>> {
    if (this.dialect === "postgres") {
      // Serialize concurrent pollers targeting the same Session even when zero
      // claimed rows exist yet (prevents phantom-read double exclusive claims).
      await tx.prepare(
        "SELECT pg_advisory_xact_lock(hashtextextended(?, 0))",
      ).bind(`openma:tool_dispatch:${scope.workspaceId}/${scope.sessionId}`).first();
    } else if (this.dialect === "mysql") {
      // Under MySQL READ COMMITTED, scanning state IN ('queued','claimed') on
      // a secondary index has no gap locks and can miss a moving row. Serialize
      // per-session claims on a single InnoDB PK row lock released on COMMIT.
      await tx.prepare(
        "INSERT IGNORE INTO managed_tool_request_locks (workspace_id, session_id) VALUES (?, ?)",
      ).bind(scope.workspaceId, scope.sessionId).run();
      await tx.prepare(
        `SELECT workspace_id FROM managed_tool_request_locks WHERE ${this.exactEq("workspace_id")} AND ${this.exactEq("session_id")} FOR UPDATE`,
      ).bind(scope.workspaceId, scope.sessionId).first();
    }
    // Lock ALL non-terminal rows for this session in primary-key order so two
    // concurrent MySQL/PG workers strictly serialize on the session without
    // SKIP LOCKED jumping over earlier queued exclusive/resource_serial work.
    const rows = await tx.prepare(
      `SELECT * FROM managed_tool_requests WHERE ${this.exactEq("workspace_id")} AND ${this.exactEq("session_id")} AND state IN ('queued','claimed') ORDER BY id FOR UPDATE`,
    ).bind(scope.workspaceId, scope.sessionId).all<ToolRequestRow>();
    const ordered = (rows.results ?? []).map(rowToRequest).sort(compareAdmissionOrder);
    const active = ordered.filter((row) => row.state === "claimed");
    const queued = ordered.filter((row) => row.state === "queued");
    const earlierQueued: ToolRequest[] = [];
    const leases: Array<{ request: ToolRequest; fence: ToolRequestFence }> = [];

    for (const candidate of queued) {
      const eligible =
        matchesToolNameFilter(candidate.toolName, input) &&
        milliseconds(candidate.availableAt ?? candidate.createdAt) <= now;
      if (
        !eligible ||
        leases.length >= limit ||
        !canClaimToolRequest(candidate, active, earlierQueued, input.maxSessionConcurrency)
      ) {
        earlierQueued.push(candidate);
        continue;
      }
      const generation = candidate.attemptCount + 1;
      const leaseExpires = now + input.leaseTtlMs;
      const updated = await tx.prepare(`
        UPDATE managed_tool_requests
        SET state='claimed', attempt_count=attempt_count+1, revision=revision+1,
            owner_id=?, attempt_id=?, generation=?, claimed_at_ms=?, lease_expires_at_ms=?,
            sandbox_token_hashes=NULL, sealed_egress_ca=NULL
        WHERE ${this.exactEq("id")} AND state='queued' AND revision=?
      `).bind(
        input.workerId,
        `${input.workerId}:${candidate.id}:${generation}`,
        generation,
        now,
        leaseExpires,
        candidate.id,
        candidate.revision,
      ).run();
      if (updated.meta.changes !== 1) {
        earlierQueued.push(candidate);
        continue;
      }
      const row = await tx.prepare(`SELECT * FROM managed_tool_requests WHERE ${this.exactEq("id")}`).bind(candidate.id).first<ToolRequestRow>();
      if (row !== null) {
        const claimed = rowToRequest(row);
        if (claimed.claim) {
          active.push(claimed);
          leases.push({ request: claimed, fence: fenceFrom(claimed) });
        }
      }
    }
    return leases;
  }
}

export const managedToolRequestSchema = `
CREATE TABLE IF NOT EXISTS managed_tool_requests (
  id TEXT PRIMARY KEY NOT NULL,
  idempotency_key TEXT NOT NULL UNIQUE,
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
  sealed_egress_ca TEXT,
  cancelled_at_ms INTEGER
);
CREATE INDEX IF NOT EXISTS managed_tool_requests_poll_idx ON managed_tool_requests(state, available_at_ms, created_at_ms, id);
CREATE INDEX IF NOT EXISTS managed_tool_requests_scope_idx ON managed_tool_requests(workspace_id, session_id, state, lease_expires_at_ms);
CREATE INDEX IF NOT EXISTS managed_tool_requests_publish_idx ON managed_tool_requests(state, published_at_ms, workspace_id, session_id);
CREATE TABLE IF NOT EXISTS managed_tool_request_locks (
  workspace_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  PRIMARY KEY (workspace_id, session_id)
);
`;
