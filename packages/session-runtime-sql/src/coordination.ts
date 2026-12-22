import { decodeSessionEventDocument, encodeSessionEventDocument } from "@open-managed-agents/session-runtime-contract/history";
import type {
  AdmitSessionExecution,
  AdmitSessionExecutionResult,
  ClaimSessionExecution,
  ClaimSessionExecutionResult,
  ReleaseSessionExecutionResult,
  RenewSessionExecutionResult,
  SessionExecution,
  SessionExecutionStorePort,
  SessionExecutionFence,
  SettleSessionExecutionResult,
} from "@open-managed-agents/session-runtime-contract/coordination";
import {
  decideClaim,
  decideExpiredExecution,
  decideLeaseRenewal,
  type CoordinationAction,
  type ExecutionLeaseRecord,
} from "@open-managed-agents/session-runtime";
import {
  annotateDbBoundary,
  CasConflict,
  isCasConflict,
  withDbBoundary,
} from "@open-managed-agents/sql-client/db-errors";
import type { SqlClient, SqlTransaction } from "@open-managed-agents/sql-client";
import { Cause, Effect, Exit, Option } from "effect";

/** Row is a turn continuation (client or worker answer to a paused tool call). */
const CONTINUATION_SQL = (alias: string) =>
  `${alias}.events_json LIKE '%"type":"user.custom_tool_result"%' OR ` +
  `${alias}.events_json LIKE '%"type":"user.tool_confirmation"%' OR ` +
  `${alias}.events_json LIKE '%"type":"user.tool_result"%'`;

/** Promise port over an Effect program. FiberFailure stays inside. */
function runCoordinatorPort<A>(effect: Effect.Effect<A, unknown>): Promise<A> {
  return Effect.runPromiseExit(effect).then((exit) => {
    if (Exit.isSuccess(exit)) return exit.value;
    const failure = Cause.failureOption(exit.cause);
    if (Option.isSome(failure)) throw failure.value;
    throw Cause.squash(exit.cause);
  });
}

class SteeringCasLostError extends Error {
  constructor() {
    super("queued steering CAS lost");
    this.name = "SteeringCasLostError";
  }
}

const schemaStatements = [
  `CREATE TABLE IF NOT EXISTS managed_session_executions (
    workspace_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    lane_id TEXT NOT NULL,
    id TEXT NOT NULL,
    admitted_at_ms BIGINT NOT NULL,
    events_json TEXT NOT NULL,
    events_fingerprint TEXT NOT NULL,
    state TEXT NOT NULL,
    attempt_id TEXT,
    owner_id TEXT,
    generation BIGINT NOT NULL DEFAULT 0,
    attempt_count BIGINT NOT NULL DEFAULT 0,
    max_attempts BIGINT NOT NULL DEFAULT 10,
    deadline_at_ms BIGINT NOT NULL,
    claimed_at_ms BIGINT,
    lease_expires_at_ms BIGINT,
    interrupt_requested_at_ms BIGINT,
    settled_at_ms BIGINT,
    failure TEXT,
    held_after_exhausted_ms BIGINT,
    sandbox_token_hashes TEXT,
    sealed_egress_ca TEXT,
    revision BIGINT NOT NULL DEFAULT 1,
    PRIMARY KEY (workspace_id, id)
  )`,
  `CREATE INDEX IF NOT EXISTS managed_session_executions_claim_idx
    ON managed_session_executions
      (state, lease_expires_at_ms, admitted_at_ms, id)`,
  `CREATE INDEX IF NOT EXISTS managed_session_executions_session_idx
    ON managed_session_executions
      (workspace_id, session_id, lane_id, admitted_at_ms, id)`,
  `CREATE TABLE IF NOT EXISTS managed_session_claim_locks (
    workspace_id VARCHAR(191) NOT NULL, session_id VARCHAR(191) NOT NULL,
    claim_token VARCHAR(191) NOT NULL,
    version BIGINT NOT NULL DEFAULT 0,
    holder_execution_id VARCHAR(191),
    PRIMARY KEY (workspace_id, session_id)
  )`,
] as const;

export const sessionExecutionCoordinatorSqlSchema =
  `${schemaStatements.join(";\n")};`;

/** Node migrations already created the execution table. This additive lock
 * table is needed only when checkpoint_restore selects cross-lane serial mode. */
export async function ensureSessionExecutionClaimLockSchema(
  sql: SqlClient,
  dialect?: "sqlite" | "mysql" | "postgres",
): Promise<void> {
  // Node's consolidated MySQL baseline uses utf8mb4_unicode_ci even when
  // the database default differs. Cross-table lock comparisons must use the
  // same collation as managed_session_executions.
  await sql.exec(schemaStatements[3] + (dialect === "mysql"
    ? " ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci"
    : ""));
  await upgradeSessionClaimLockColumns(sql, dialect);
}

/**
 * Additive columns for the per-session CAS mutex. Old replicas ignore them
 * (`claim_token` stays NOT NULL). New replicas compare `version`.
 */
export async function upgradeSessionClaimLockColumns(
  sql: SqlClient,
  dialect?: "sqlite" | "mysql" | "postgres",
): Promise<void> {
  const names = await claimLockColumnNames(sql, dialect);
  if (names === null || names.size === 0) return;
  if (!names.has("version")) {
    await sql.exec(
      "ALTER TABLE managed_session_claim_locks ADD COLUMN version BIGINT NOT NULL DEFAULT 0",
    );
  }
  if (!names.has("holder_execution_id")) {
    await sql.exec(
      "ALTER TABLE managed_session_claim_locks ADD COLUMN holder_execution_id VARCHAR(191)",
    );
  }
}

function columnNameSet(rows: Array<{ name?: string }> | undefined): Set<string> {
  return new Set(
    (rows ?? [])
      .map((row) => row.name?.toLowerCase())
      .filter((name): name is string => typeof name === "string"),
  );
}

async function claimLockColumnNames(
  sql: SqlClient,
  dialect?: "sqlite" | "mysql" | "postgres",
): Promise<Set<string> | null> {
  if (dialect === "postgres") {
    const rows = await sql.prepare(
      `SELECT column_name AS name FROM information_schema.columns
        WHERE table_name = 'managed_session_claim_locks'`,
    ).all<{ name?: string }>();
    return columnNameSet(rows.results);
  }
  if (dialect === "mysql") {
    const rows = await sql.prepare(
      `SELECT COLUMN_NAME AS name FROM information_schema.COLUMNS
        WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'managed_session_claim_locks'`,
    ).all<{ name?: string }>();
    return columnNameSet(rows.results);
  }
  try {
    const rows = await sql.prepare(
      "PRAGMA table_info(managed_session_claim_locks)",
    ).all<{ name?: string }>();
    return columnNameSet(rows.results);
  } catch {
    try {
      const rows = await sql.prepare(
        `SELECT COLUMN_NAME AS name FROM information_schema.COLUMNS
          WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'managed_session_claim_locks'`,
      ).all<{ name?: string }>();
      return columnNameSet(rows.results);
    } catch {
      return null;
    }
  }
}

export async function ensureSessionExecutionCoordinatorSchema(
  sql: SqlClient,
  dialect?: "sqlite" | "mysql" | "postgres",
): Promise<void> {
  // Create the table first.  Index DDL is deferred until after the additive
  // upgrade below so an old SQLite table without `lane_id` can be upgraded
  // without failing on the new session index.
  await sql.exec(schemaStatements[0]);

  // A few self-host installations created the execution table from an
  // earlier preview of this contract.  `CREATE TABLE IF NOT EXISTS` quite
  // correctly leaves those tables untouched, but a subsequent INSERT would
  // then fail on the newly required lease columns.  SQLite/D1 expose
  // `PRAGMA table_info`; MySQL uses information_schema; PostgreSQL does not
  // need the probe here, so it is intentionally best-effort and the real PG
  // migrations remain the source of truth there.
  let existing: Set<string> | null = null;
  try {
    const result = dialect === "mysql"
      ? await sql.prepare(
        `SELECT COLUMN_NAME AS name FROM information_schema.COLUMNS
          WHERE TABLE_SCHEMA = DATABASE()
            AND TABLE_NAME = 'managed_session_executions'`,
      ).all<{ name?: string }>()
      : await sql
        .prepare("PRAGMA table_info(managed_session_executions)")
        .all<{ name?: string }>();
    existing = columnNameSet(result.results);
  } catch {
    // Non-SQLite adapters that cannot probe fall through to migrations.
  }
  if (existing !== null && existing.size > 0) {
    const additions: Array<[string, string]> = [
      ["lane_id", "TEXT NOT NULL DEFAULT 'sthr_primary'"],
      ["events_fingerprint", "TEXT NOT NULL DEFAULT ''"],
      ["generation", "BIGINT NOT NULL DEFAULT 0"],
      ["attempt_count", "BIGINT NOT NULL DEFAULT 0"],
      ["max_attempts", "BIGINT NOT NULL DEFAULT 10"],
      ["deadline_at_ms", "BIGINT NOT NULL DEFAULT 253402300799999"],
      ["claimed_at_ms", "BIGINT"],
      ["lease_expires_at_ms", "BIGINT"],
      ["interrupt_requested_at_ms", "BIGINT"],
      ["settled_at_ms", "BIGINT"],
      ["failure", "TEXT"],
      ["held_after_exhausted_ms", "BIGINT"],
      ["sandbox_token_hashes", "TEXT"],
      ["sealed_egress_ca", "TEXT"],
      ["revision", "BIGINT NOT NULL DEFAULT 1"],
    ];
    for (const [name, definition] of additions) {
      if (!existing.has(name)) {
        await sql.exec(
          `ALTER TABLE managed_session_executions ADD COLUMN ${name} ${definition}`,
        );
      }
    }
  }
  for (const statement of schemaStatements.slice(1)) {
    await ensureIndex(sql, statement, dialect);
  }
  await upgradeSessionClaimLockColumns(sql, dialect);
}

/** MySQL has no `CREATE INDEX IF NOT EXISTS`; probe the catalog and emit a
 * plain CREATE INDEX only when the index is missing. SQLite/Postgres keep
 * the idempotent DDL used by their migration paths. */
async function ensureIndex(
  sql: SqlClient,
  statement: string,
  dialect?: "sqlite" | "mysql" | "postgres",
): Promise<void> {
  if (dialect !== "mysql" || !statement.startsWith("CREATE INDEX IF NOT EXISTS ")) {
    await sql.exec(statement);
    return;
  }
  const match = /^CREATE INDEX IF NOT EXISTS (\S+)\s+ON\s+(\S+)/.exec(statement);
  if (match === null) {
    await sql.exec(statement);
    return;
  }
  const [, indexName, tableName] = match;
  const existing = await sql.prepare(
    `SELECT 1 AS present FROM information_schema.statistics
      WHERE table_schema = DATABASE()
        AND table_name = ?
        AND index_name = ?
      LIMIT 1`,
  ).bind(tableName, indexName).first<{ present?: number }>();
  if (existing !== null) return;
  await sql.exec(statement.replace("CREATE INDEX IF NOT EXISTS", "CREATE INDEX"));
}

interface ExecutionRow {
  workspace_id: string;
  session_id: string;
  lane_id: string;
  id: string;
  admitted_at_ms: number | string;
  events_json: string;
  events_fingerprint: string;
  state: SessionExecution["state"];
  attempt_id: string | null;
  owner_id: string | null;
  generation: number | string;
  attempt_count: number | string;
  max_attempts: number | string;
  deadline_at_ms: number | string;
  claimed_at_ms: number | string | null;
  lease_expires_at_ms: number | string | null;
  interrupt_requested_at_ms: number | string | null;
  settled_at_ms: number | string | null;
  failure: string | null;
  held_after_exhausted_ms: number | string | null;
  revision: number | string;
}

function timestamp(value: string, name: string): number {
  const milliseconds = Date.parse(value);
  if (!Number.isSafeInteger(milliseconds)) {
    throw new Error(`Invalid ${name} timestamp`);
  }
  return milliseconds;
}

function safeInteger(value: number | string, name: string): number {
  const parsed = typeof value === "number" ? value : Number(value);
  if (!Number.isSafeInteger(parsed)) throw new Error(`Invalid ${name}`);
  return parsed;
}

function optionalDate(value: number | string | null | undefined, name: string): string | null {
  return value === null || value === undefined
    ? null
    : new Date(safeInteger(value, name)).toISOString();
}

function normalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(normalize);
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(
      Object.entries(value)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, child]) => [key, normalize(child)]),
    );
  }
  return value;
}

function stableJson(value: unknown): string {
  return JSON.stringify(normalize(value));
}

function columns(): string {
  return `workspace_id, session_id, lane_id, id, admitted_at_ms, events_json,
    events_fingerprint, state, attempt_id, owner_id, generation,
    attempt_count, max_attempts, deadline_at_ms,
    claimed_at_ms, lease_expires_at_ms, interrupt_requested_at_ms,
    settled_at_ms, failure, held_after_exhausted_ms, revision`;
}

function toExecution(row: ExecutionRow): SessionExecution {
  const generation = safeInteger(row.generation, "execution generation");
  const claimedAt = optionalDate(row.claimed_at_ms, "claim time");
  const leaseExpiresAt = optionalDate(row.lease_expires_at_ms, "lease expiry");
  const attempt = row.attempt_id === null || row.owner_id === null ||
      claimedAt === null || leaseExpiresAt === null
    ? null
    : {
        id: row.attempt_id,
        ownerId: row.owner_id,
        generation,
        claimedAt,
        leaseExpiresAt,
      };
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    sessionId: row.session_id,
    laneId: row.lane_id,
    admittedAt: new Date(
      safeInteger(row.admitted_at_ms, "admission time"),
    ).toISOString(),
    events: JSON.parse(row.events_json) as SessionExecution["events"],
    state: row.state,
    attempt,
    attemptCount: safeInteger(row.attempt_count, "execution attempt count"),
    maxAttempts: safeInteger(row.max_attempts, "execution max attempts"),
    deadlineAt: new Date(
      safeInteger(row.deadline_at_ms, "execution deadline"),
    ).toISOString(),
    interruptRequestedAt: optionalDate(
      row.interrupt_requested_at_ms,
      "interrupt time",
    ),
    settledAt: optionalDate(row.settled_at_ms, "settlement time"),
    failure: row.failure,
    heldAfterExhaustedAt: optionalDate(row.held_after_exhausted_ms, "exhausted hold time"),
    revision: safeInteger(row.revision, "execution revision"),
  };
}

function toLeaseRecord(row: ExecutionRow): ExecutionLeaseRecord {
  return {
    workspaceId: row.workspace_id,
    sessionId: row.session_id,
    executionId: row.id,
    laneId: row.lane_id,
    state: row.state,
    attemptId: row.attempt_id, interruptRequested: row.interrupt_requested_at_ms !== null,
    attemptCount: safeInteger(row.attempt_count, "execution attempt count"),
    maxAttempts: safeInteger(row.max_attempts, "execution max attempts"),
    admittedAtMs: safeInteger(row.admitted_at_ms, "execution admitted at"),
    leaseExpiresAtMs: row.lease_expires_at_ms === null
      ? null
      : safeInteger(row.lease_expires_at_ms, "lease expiry"),
    deadlineAtMs: safeInteger(row.deadline_at_ms, "execution deadline"),
    ownerId: row.owner_id,
    heldAfterExhausted: row.held_after_exhausted_ms !== null,
  };
}

function toLeaseRecordFromExecution(execution: SessionExecution): ExecutionLeaseRecord {
  return {
    workspaceId: execution.workspaceId,
    sessionId: execution.sessionId,
    executionId: execution.id,
    laneId: execution.laneId,
    state: execution.state,
    attemptId: execution.attempt?.id ?? null,
    interruptRequested: execution.interruptRequestedAt !== null,
    attemptCount: execution.attemptCount,
    maxAttempts: execution.maxAttempts,
    admittedAtMs: Date.parse(execution.admittedAt),
    leaseExpiresAtMs:
      execution.attempt === null ? null : Date.parse(execution.attempt.leaseExpiresAt),
    deadlineAtMs: Date.parse(execution.deadlineAt),
    ownerId: execution.attempt?.ownerId ?? null,
    heldAfterExhausted: execution.heldAfterExhaustedAt !== null,
  };
}

function toFence(row: ExecutionRow): SessionExecutionFence {
  const execution = toExecution(row);
  if (execution.attempt === null) {
    throw new Error("Claimed Session Execution has no attempt");
  }
  return {
    executionId: execution.id,
    workspaceId: execution.workspaceId,
    sessionId: execution.sessionId,
    attemptId: execution.attempt.id,
    ownerId: execution.attempt.ownerId,
    generation: execution.attempt.generation,
    expiresAt: execution.attempt.leaseExpiresAt,
  };
}

function validateTtl(ttlMs: number): void {
  if (!Number.isSafeInteger(ttlMs) || ttlMs <= 0) {
    throw new Error("Session Execution leaseTtlMs must be a positive integer");
  }
}

export interface SqlSessionExecutionStoreOptions {
  /** A host with local recovery evidence must not sweep other Sessions or
   * take over expired work before its explicit recovery pass has decided. */
  recoveryScope?: { workspaceId: string; sessionId: string };
  /** Only checkpoint_restore enables this: all lanes of a Session share /workspace. */
  serializeSessionClaims?: boolean;
  /**
   * Minimum gap between expiry sweeps, measured on the caller clock.
   * `0` (tests, default) sweeps on every claim and renew. Production uses
   * 5s plus up to 10s of jitter so replicas do not scan in lockstep.
   */
  sweepIntervalMs?: number;
  onError?(error: unknown, op: string): void;
  /** Retry public settlement of failed executions still leaving a running Session. */
  onFailedExecution?(execution: SessionExecution): Promise<void>;
  /**
   * Optional default canonical-stream redelivery decider used during expiry
   * sweeps and before claiming an expired running row. Allows Node to inspect
   * persisted turn events and finalize applied-but-unfinished turns as
   * interrupted instead of re-running side-effecting tools.
   */
  decideForRecord?(
    record: ExecutionLeaseRecord,
    nowMs: number,
  ): CoordinationAction | null | Promise<CoordinationAction | null>;
}

export interface SweepExpiredOptions {
  /**
   * Exclude attempts still executing in this process, not the whole owner.
   * Once stopped, the same owner may reclaim with a fresh attempt identity.
   */
  excludeAttemptIds?: readonly string[];
  /**
   * Override the default lease-only decision for one row. The CF adapter
   * supplies canonical-stream evidence here so an applied-but-unfinished
   * turn is finalized as interrupted instead of re-dispatched. Return null
   * to leave the row alone.
   */
  decideForRecord?(
    record: ExecutionLeaseRecord,
    nowMs?: number,
  ): CoordinationAction | null | Promise<CoordinationAction | null>;
  /** Observe each policy decision (CF logs one line per transition). */
  onDecision?(action: CoordinationAction): void;
}

export class SqlSessionExecutionStore
  implements SessionExecutionStorePort
{
  #nextSweepAt = Number.NEGATIVE_INFINITY;

  constructor(private readonly sql: SqlClient, private readonly options: SqlSessionExecutionStoreOptions = {}) {}

  async admit(
    input: AdmitSessionExecution,
  ): Promise<AdmitSessionExecutionResult> {
    if (input.execution.events.length === 0) {
      throw new Error("A Session Execution requires at least one event");
    }
    const maxAttempts = input.policy?.maxAttempts ?? 10;
    const timeoutMs = input.policy?.timeoutMs ?? 60 * 60 * 1_000;
    if (!Number.isSafeInteger(maxAttempts) || maxAttempts <= 0) {
      throw new Error("Session Execution maxAttempts must be a positive integer");
    }
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) {
      throw new Error("Session Execution timeoutMs must be a positive integer");
    }
    const admittedAt = timestamp(input.execution.admittedAt, "admission");
    const deadlineAt = admittedAt + timeoutMs;
    if (!Number.isSafeInteger(deadlineAt)) {
      throw new Error("Session Execution deadline exceeds safe timestamp range");
    }
    const eventsJson = stableJson(input.execution.events);
    const inserted = await this.sql.prepare(`
      INSERT INTO managed_session_executions (
        workspace_id, session_id, lane_id, id, admitted_at_ms, events_json,
        events_fingerprint, state, generation, attempt_count, max_attempts,
        deadline_at_ms, revision
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 'queued', 0, 0, ?, ?, 1)
      ON CONFLICT (workspace_id, id) DO NOTHING
    `).bind(
      input.execution.workspaceId,
      input.execution.sessionId,
      input.execution.laneId ?? "sthr_primary",
      input.execution.id,
      admittedAt,
      eventsJson,
      eventsJson,
      maxAttempts,
      deadlineAt,
    ).run();
    const execution = await this.find({
      workspaceId: input.execution.workspaceId,
      executionId: input.execution.id,
    });
    if (execution === null) {
      throw new Error("Session Execution vanished after admission");
    }
    if (inserted.meta.changes === 1) return { type: "admitted", execution };
    const sameIdentity = execution.sessionId === input.execution.sessionId &&
      execution.laneId === (input.execution.laneId ?? "sthr_primary") &&
      execution.admittedAt === input.execution.admittedAt &&
      stableJson(execution.events) === eventsJson;
    return sameIdentity
      ? { type: "replayed", execution }
      : { type: "conflict", execution };
  }

  claim(
    input: ClaimSessionExecution,
  ): Promise<ClaimSessionExecutionResult> {
    return runCoordinatorPort(Effect.tryPromise({
      try: () => withDbBoundary({
        op: "session_execution.claim",
        ...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
      }, () => this.claimWithCasRetries(input)),
      catch: (error: unknown) => error,
    }));
  }

  /**
   * Optimistic retries when another replica won the same candidate.
   * Transient driver failures are already tagged and retried inside the
   * SQL adapter. This loop only repeats a CasConflict.
   * A per-execution CAS is not enough for serial mode: the versioned
   * session lock row is the mutex, so two lanes cannot both commit.
   */
  private async claimWithCasRetries(
    input: ClaimSessionExecution,
  ): Promise<ClaimSessionExecutionResult> {
    for (let attempt = 0; attempt < 8; attempt++) {
      try {
        return await this.claimOnce(input);
      } catch (error) {
        if (!isCasConflict(error)) throw error;
      }
    }
    const already = await this.findOwnedAttempt(input.ownerId, input.attemptId, input.workspaceId, input.sessionId);
    return already ?? { type: "empty" };
  }

  private async claimOnce(input: ClaimSessionExecution): Promise<ClaimSessionExecutionResult> {
    validateTtl(input.leaseTtlMs);
    const claimedAt = timestamp(input.claimedAt, "claim");
    await this.sweepExpired(claimedAt, { excludeAttemptIds: input.excludeAttemptIds });
    // Exhausted hold: fold held queued rows into the next unheld admission on
    // the same lane so they never run alone and advance in enqueue order.
    await this.absorbHeldIntoUnheldAdmissions(input, claimedAt);
    const serial = this.options.serializeSessionClaims === true;
    const transactions = this.sql.rowLockTransactions;
    if (transactions && (await transactions.capability([
      "managed_session_executions", ...(serial ? ["managed_session_claim_locks"] : []),
    ])).supported) {
      return this.claimSkipLocked(input, claimedAt, serial);
    }
    const excluded: Array<{ workspace_id: string; session_id: string }> = [];
    for (let scan = 0; scan < 64; scan++) {
      const candidate = await this.selectCandidate(
        input,
        claimedAt,
        serial,
        this.sql,
        excluded.length === 0 ? {} : { excluded },
      );
      if (candidate === null) return { type: "empty" };
      // Shared policy is the final gate: a candidate that is still leased,
      // held, over-budget, or past its deadline is never claimable even if a
      // future SQL predicate regresses.
      if (!decideClaim(candidate.lease, claimedAt).claim) return { type: "empty" };
      if (candidate.lease.state === "running" && this.options.decideForRecord !== undefined) {
        const verdict = await this.evaluateExpiredCandidateForClaim(candidate, claimedAt);
        if (verdict === "handled") continue;
        if (verdict === "skip") {
          excluded.push(candidate);
          continue;
        }
      }
      annotateDbBoundary({ sessionId: candidate.session_id });
      const claimed = serial
        ? await this.claimSerial(input, claimedAt, candidate)
        : await this.claimByRevision(input, claimedAt, candidate);
      if (claimed !== null) return claimed;
      const already = await this.findOwnedAttempt(input.ownerId, input.attemptId, input.workspaceId, input.sessionId);
      if (already !== null) return already;
      throw new CasConflict({
        op: "session_execution.claim",
        sessionId: candidate.session_id,
        cause: "conditional update matched no row",
      });
    }
    return { type: "empty" };
  }

  private async evaluateExpiredCandidateForClaim(
    candidate: {
      workspace_id: string;
      session_id: string;
      id: string;
      revision: number | string;
      lease: ExecutionLeaseRecord;
    },
    claimedAt: number,
  ): Promise<"allow" | "handled" | "skip"> {
    const decision = await this.options.decideForRecord!(candidate.lease, claimedAt);
    if (decision === null) return "skip";
    if (decision.type === "requeue") return "allow";
    const changed = await this.applySweepDecision(
      {
        workspace_id: candidate.workspace_id,
        id: candidate.id,
        revision: candidate.revision,
      } as ExecutionRow,
      decision,
      claimedAt,
    );
    if (changed && this.options.onFailedExecution !== undefined) {
      const finalized = await this.find({
        workspaceId: candidate.workspace_id,
        executionId: candidate.id,
      });
      if (finalized !== null && finalized.state === "failed") {
        try {
          await this.options.onFailedExecution(finalized);
        } catch (error) {
          this.options.onError?.(error, "session_execution.finalize_dead");
        }
      }
    }
    return "handled";
  }

  /** Discovery is nonlocking; only the PK read inside run grants authority. */
  private async claimSkipLocked(
    input: ClaimSessionExecution, claimedAt: number, serial: boolean,
  ): Promise<ClaimSessionExecutionResult> {
    const transactions = this.sql.rowLockTransactions!;
    const already = await this.findOwnedAttempt(input.ownerId, input.attemptId, input.workspaceId, input.sessionId);
    if (already?.type === "claimed" && already.execution.attempt !== null
      && Date.parse(already.execution.attempt.leaseExpiresAt) > claimedAt
      && Date.parse(already.execution.deadlineAt) > claimedAt
      && !(input.excludeAttemptIds ?? []).includes(input.attemptId)) return already;
    const excluded: Array<{ workspace_id: string; session_id: string }> = [];
    for (let scan = 0; scan < 64; scan++) {
      const candidate = await this.selectCandidate(input, claimedAt, serial, this.sql, { excluded, sessionOrder: serial });
      if (!candidate) return { type: "empty" };
      if (candidate.lease.state === "running" && this.options.decideForRecord !== undefined) {
        const verdict = await this.evaluateExpiredCandidateForClaim(candidate, claimedAt);
        if (verdict === "handled") continue;
        if (verdict === "skip") {
          excluded.push(candidate);
          continue;
        }
      }
      if (serial) {
        // Avoid duplicate-key INSERT locking an existing session mutex before
        // we can SKIP it. Admission of a new session may race initialization.
        const exists = await this.sql.prepare(`SELECT version FROM managed_session_claim_locks
          WHERE workspace_id = ? AND session_id = ?`)
          .bind(candidate.workspace_id, candidate.session_id).first();
        if (!exists) await this.sql.prepare(`INSERT INTO managed_session_claim_locks
          (workspace_id, session_id, claim_token, version) VALUES (?, ?, ?, 0)
          ON CONFLICT (workspace_id, session_id) DO NOTHING`)
          .bind(candidate.workspace_id, candidate.session_id, crypto.randomUUID()).run();
      }
      const result = await transactions.run(async (tx) => {
        let lock: { workspaceId: string; sessionId: string; version: number; holderId: string } | undefined;
        if (serial) {
          // Contract: session mutex FIRST, execution primary key SECOND.
          const row = await tx.prepare(`SELECT version FROM managed_session_claim_locks
            WHERE workspace_id = ? AND session_id = ? FOR UPDATE SKIP LOCKED`)
            .bind(candidate.workspace_id, candidate.session_id).first<{ version: number | string }>();
          if (!row) return null;
          lock = { workspaceId: candidate.workspace_id, sessionId: candidate.session_id,
            version: safeInteger(row.version, "claim lock version") + 1, holderId: candidate.id };
        }
        const authoritative = await this.selectCandidate(input, claimedAt, serial, tx,
          { exact: candidate, sessionOrder: serial, lock: true });
        if (!authoritative || !decideClaim(authoritative.lease, claimedAt).claim) return null;
        if (lock) {
          const updated = await tx.prepare(`UPDATE managed_session_claim_locks
            SET version = version + 1, holder_execution_id = ?, claim_token = ?
            WHERE workspace_id = ? AND session_id = ? AND version = ?`)
            .bind(candidate.id, crypto.randomUUID(), lock.workspaceId, lock.sessionId, lock.version - 1).run();
          if (updated.meta.changes !== 1) throw new CasConflict({ op: "session_execution.claim", cause: "session lock changed" });
        }
        const row = await this.executionClaimStatement(input, claimedAt, authoritative,
          safeInteger(authoritative.revision, "execution revision"), lock, tx).first<ExecutionRow>();
        if (!row) throw new CasConflict({ op: "session_execution.claim", cause: "locked conditional claim rejected" });
        // Decode/validate BEFORE COMMIT so corrupt state rolls back the mutex too.
        return this.claimedResult(row);
      });
      if (result) { annotateDbBoundary({ sessionId: candidate.session_id }); return result; }
      excluded.push(candidate);
    }
    return { type: "empty" };
  }

  /**
   * After retries_exhausted, mid-run queued rows are held. When a later
   * unheld admission exists on the same lane, fold every held row's events
   * into that admission (enqueue order) and complete the held rows so they
   * never claim alone. See cma-steer-coherent-turn.md / exhausted retain.
   */
  private async absorbHeldIntoUnheldAdmissions(
    input: ClaimSessionExecution,
    absorbedAt: number,
  ): Promise<void> {
    const lanes = await this.sql.prepare(`
      SELECT DISTINCT held.workspace_id, held.session_id, held.lane_id
        FROM managed_session_executions AS held
       WHERE held.state = 'queued'
         AND held.held_after_exhausted_ms IS NOT NULL
         AND (? = 1 OR held.workspace_id = ?)
         AND (? = 1 OR held.session_id = ?)
         AND (? = 1 OR held.lane_id = ?)
         AND EXISTS (
           SELECT 1 FROM managed_session_executions AS next
            WHERE next.workspace_id = held.workspace_id
              AND next.session_id = held.session_id
              AND next.lane_id = held.lane_id
              AND next.state = 'queued'
              AND next.held_after_exhausted_ms IS NULL
         )
    `).bind(
      input.workspaceId === undefined ? 1 : 0, input.workspaceId ?? null,
      input.sessionId === undefined ? 1 : 0, input.sessionId ?? null,
      input.laneId === undefined ? 1 : 0, input.laneId ?? null,
    ).all<{ workspace_id: string; session_id: string; lane_id: string }>();
    for (const lane of lanes.results ?? []) {
      await this.absorbHeldOnLane({
        workspaceId: lane.workspace_id,
        sessionId: lane.session_id,
        laneId: lane.lane_id,
        absorbedAt,
      });
    }
  }

  private async absorbHeldOnLane(input: {
    workspaceId: string;
    sessionId: string;
    laneId: string;
    absorbedAt: number;
  }): Promise<void> {
    const held = await this.sql.prepare(`
      SELECT ${columns()} FROM managed_session_executions
       WHERE workspace_id = ? AND session_id = ? AND lane_id = ?
         AND state = 'queued' AND held_after_exhausted_ms IS NOT NULL
       ORDER BY admitted_at_ms ASC, id ASC
    `).bind(input.workspaceId, input.sessionId, input.laneId)
      .all<ExecutionRow>();
    const heldRows = held.results ?? [];
    if (heldRows.length === 0) return;
    const next = await this.sql.prepare(`
      SELECT ${columns()} FROM managed_session_executions
       WHERE workspace_id = ? AND session_id = ? AND lane_id = ?
         AND state = 'queued' AND held_after_exhausted_ms IS NULL
       ORDER BY admitted_at_ms ASC, id ASC
       LIMIT 1
    `).bind(input.workspaceId, input.sessionId, input.laneId)
      .first<ExecutionRow>();
    if (next === null) return;
    const heldEvents = heldRows.flatMap((row) =>
      JSON.parse(row.events_json) as SessionExecution["events"],
    );
    const nextEvents = JSON.parse(next.events_json) as SessionExecution["events"];
    const merged = [...heldEvents, ...nextEvents];
    const mergedJson = stableJson(merged);
    await this.sql.prepare(`
      UPDATE managed_session_executions
         SET events_json = ?, events_fingerprint = ?, revision = revision + 1
       WHERE workspace_id = ? AND id = ? AND state = 'queued'
         AND held_after_exhausted_ms IS NULL AND revision = ?
    `).bind(
      mergedJson, mergedJson,
      input.workspaceId, next.id, next.revision,
    ).run();
    for (const row of heldRows) {
      await this.sql.prepare(`
        UPDATE managed_session_executions
           SET state = 'completed', settled_at_ms = ?,
               held_after_exhausted_ms = NULL, failure = NULL,
               revision = revision + 1
         WHERE workspace_id = ? AND id = ? AND state = 'queued'
           AND held_after_exhausted_ms IS NOT NULL
      `).bind(input.absorbedAt, input.workspaceId, row.id).run();
      await this.clearHeldAfterExhaustedOnEvents(
        input.workspaceId, input.sessionId,
        (JSON.parse(row.events_json) as SessionExecution["events"]).map((e) => e.id),
      );
    }
  }

  /** Best-effort: surface/clear hold on events.list documents (same DB). */
  private async markHeldAfterExhaustedOnEvents(
    workspaceId: string,
    sessionId: string,
    eventIds: readonly string[],
  ): Promise<void> {
    for (const eventId of eventIds) {
      try {
        const row = await this.sql.prepare(`
          SELECT document FROM managed_session_events
           WHERE workspace_id = ? AND session_id = ? AND id = ?
        `).bind(workspaceId, sessionId, eventId)
          .first<{ document: string }>();
        if (row === null) continue;
        const doc = JSON.parse(row.document) as Record<string, unknown>;
        if (doc.processedAt != null) continue;
        if (doc.heldAfterExhausted === true) continue;
        const next = { ...doc, heldAfterExhausted: true };
        await this.sql.prepare(`
          UPDATE managed_session_events SET document = ?
           WHERE workspace_id = ? AND session_id = ? AND id = ? AND document = ?
        `).bind(JSON.stringify(next), workspaceId, sessionId, eventId, row.document).run();
      } catch {
        // Event table may be absent in unit fixtures that only exercise the
        // execution store; hold on the execution row is authoritative.
      }
    }
  }

  private async clearHeldAfterExhaustedOnEvents(
    workspaceId: string,
    sessionId: string,
    eventIds: readonly string[],
  ): Promise<void> {
    for (const eventId of eventIds) {
      try {
        const row = await this.sql.prepare(`
          SELECT document FROM managed_session_events
           WHERE workspace_id = ? AND session_id = ? AND id = ?
        `).bind(workspaceId, sessionId, eventId)
          .first<{ document: string }>();
        if (row === null) continue;
        const doc = JSON.parse(row.document) as Record<string, unknown>;
        if (doc.heldAfterExhausted !== true) continue;
        const { heldAfterExhausted: _drop, ...rest } = doc;
        await this.sql.prepare(`
          UPDATE managed_session_events SET document = ?
           WHERE workspace_id = ? AND session_id = ? AND id = ? AND document = ?
        `).bind(JSON.stringify(rest), workspaceId, sessionId, eventId, row.document).run();
      } catch {
        // Same as mark: fixtures without the events table are fine.
      }
    }
  }

  private async selectCandidate(
    input: ClaimSessionExecution,
    claimedAt: number,
    serial: boolean,
    sql: SqlTransaction = this.sql,
    selection: {
      exact?: { workspace_id: string; id: string };
      excluded?: Array<{ workspace_id: string; session_id: string }>;
      sessionOrder?: boolean;
      lock?: boolean;
    } = {},
  ): Promise<{
    workspace_id: string;
    session_id: string;
    id: string;
    revision: number | string;
    lease: ExecutionLeaseRecord;
  } | null> {
    const continuations = input.continuationsOnly === true;
    const row = await sql.prepare(`
      SELECT candidate.workspace_id, candidate.session_id, candidate.lane_id,
             candidate.id, candidate.revision, candidate.state,
             candidate.admitted_at_ms, candidate.attempt_id,
             candidate.interrupt_requested_at_ms,
             candidate.attempt_count, candidate.max_attempts,
             candidate.deadline_at_ms, candidate.lease_expires_at_ms,
             candidate.owner_id, candidate.held_after_exhausted_ms
        FROM managed_session_executions AS candidate
       WHERE ${selection.exact ? "candidate.workspace_id = ? AND candidate.id = ? AND" : ""}
         ${(selection.excluded ?? []).map(() => "NOT (candidate.workspace_id = ? AND candidate.session_id = ?) AND").join(" ")}
         (? = 1 OR candidate.workspace_id = ?)
         AND (? = 1 OR candidate.session_id = ?)
         AND (? = 1 OR candidate.lane_id = ?)
         AND (candidate.state = 'queued' OR (${this.options.recoveryScope ? '0 = 1' : '1 = 1'} AND candidate.state = 'running'
           AND candidate.lease_expires_at_ms <= ?))
         AND (candidate.attempt_id IS NULL OR candidate.attempt_id NOT IN (${(input.excludeAttemptIds ?? []).map(() => "?").join(",") || "''"}))
         AND candidate.held_after_exhausted_ms IS NULL
         AND candidate.attempt_count < candidate.max_attempts
         AND candidate.deadline_at_ms > ?
         ${continuations ? `AND (${CONTINUATION_SQL("candidate")})` : ""}
         AND NOT EXISTS (
           SELECT 1 FROM managed_session_executions AS earlier
            WHERE earlier.workspace_id = candidate.workspace_id
              AND earlier.session_id = candidate.session_id
              ${selection.sessionOrder ? "" : "AND earlier.lane_id = candidate.lane_id"}
              AND earlier.state IN ('queued', 'running')
              AND earlier.held_after_exhausted_ms IS NULL
              ${continuations ? `AND NOT (earlier.state = 'queued' AND NOT (${CONTINUATION_SQL("earlier")}))` : ""}
              AND (earlier.admitted_at_ms < candidate.admitted_at_ms
                OR (earlier.admitted_at_ms = candidate.admitted_at_ms AND earlier.id < candidate.id))
         )
         ${serial ? `AND NOT EXISTS (
           SELECT 1 FROM managed_session_executions AS active
            WHERE active.workspace_id = candidate.workspace_id
              AND active.session_id = candidate.session_id
              AND active.id <> candidate.id AND active.state = 'running'
              AND active.lease_expires_at_ms > ?
         )` : ""}
       ORDER BY candidate.admitted_at_ms ASC, candidate.id ASC
       LIMIT 1
       ${selection.lock ? "FOR UPDATE SKIP LOCKED" : ""}
    `).bind(
      ...(selection.exact ? [selection.exact.workspace_id, selection.exact.id] : []),
      ...(selection.excluded ?? []).flatMap((session) => [session.workspace_id, session.session_id]),
      input.workspaceId === undefined ? 1 : 0, input.workspaceId ?? null,
      input.sessionId === undefined ? 1 : 0, input.sessionId ?? null,
      input.laneId === undefined ? 1 : 0, input.laneId ?? null,
      claimedAt, ...(input.excludeAttemptIds ?? []), claimedAt,
      ...(serial ? [claimedAt] : []),
    ).first<{
      workspace_id: string;
      session_id: string;
      lane_id: string;
      id: string;
      revision: number | string;
      state: SessionExecution["state"];
      admitted_at_ms?: number | string | null;
      attempt_id?: string | null;
      interrupt_requested_at_ms?: number | string | null;
      attempt_count: number | string;
      max_attempts: number | string;
      deadline_at_ms: number | string;
      lease_expires_at_ms: number | string | null;
      owner_id: string | null;
      held_after_exhausted_ms: number | string | null;
    }>();
    if (row === null) return null;
    return {
      workspace_id: row.workspace_id,
      session_id: row.session_id,
      id: row.id,
      revision: row.revision,
      lease: {
        workspaceId: row.workspace_id,
        sessionId: row.session_id,
        executionId: row.id,
        laneId: row.lane_id,
        state: row.state,
        ...(row.admitted_at_ms != null
          ? { admittedAtMs: safeInteger(row.admitted_at_ms, "execution admitted at") }
          : {}),
        attemptId: row.attempt_id ?? null,
        interruptRequested: row.interrupt_requested_at_ms != null,
        attemptCount: safeInteger(row.attempt_count, "execution attempt count"),
        maxAttempts: safeInteger(row.max_attempts, "execution max attempts"),
        leaseExpiresAtMs: row.lease_expires_at_ms === null
          ? null
          : safeInteger(row.lease_expires_at_ms, "lease expiry"),
        deadlineAtMs: safeInteger(row.deadline_at_ms, "execution deadline"),
        ownerId: row.owner_id,
        heldAfterExhausted: row.held_after_exhausted_ms !== null,
      },
    };
  }

  /**
   * Lock order inside the short transaction: session claim-lock row, then
   * the execution primary key. No claim_idx range scan.
   */
  private async claimSerial(
    input: ClaimSessionExecution,
    claimedAt: number,
    candidate: { workspace_id: string; session_id: string; id: string; revision: number | string },
  ): Promise<ClaimSessionExecutionResult | null> {
    const claimToken = crypto.randomUUID();
    await this.sql.prepare(`
      INSERT INTO managed_session_claim_locks (
        workspace_id, session_id, claim_token, version
      ) VALUES (?, ?, ?, 0)
      ON CONFLICT (workspace_id, session_id) DO NOTHING
    `).bind(candidate.workspace_id, candidate.session_id, claimToken).run();
    const lock = await this.sql.prepare(`
      SELECT version FROM managed_session_claim_locks
       WHERE workspace_id = ? AND session_id = ?
    `).bind(candidate.workspace_id, candidate.session_id).first<{ version: number | string }>();
    if (lock === null) {
      throw new Error("Session claim lock row vanished");
    }
    const version = safeInteger(lock.version, "claim lock version");
    const nextVersion = version + 1;
    const revision = safeInteger(candidate.revision, "execution revision");
    const results = await this.sql.batch<ExecutionRow>([
      this.sql.prepare(`
        UPDATE managed_session_claim_locks
           SET version = version + 1, holder_execution_id = ?, claim_token = ?
         WHERE workspace_id = ? AND session_id = ? AND version = ?
      `).bind(
        candidate.id,
        claimToken,
        candidate.workspace_id,
        candidate.session_id,
        version,
      ),
      this.executionClaimStatement(input, claimedAt, candidate, revision, {
        workspaceId: candidate.workspace_id,
        sessionId: candidate.session_id,
        version: nextVersion,
        holderId: candidate.id,
      }),
    ]);
    if ((results[0]?.meta.changes ?? 0) !== 1) return null;
    const row = results[1]?.results?.[0] ?? null;
    return row === null ? null : this.claimedResult(row);
  }

  private async claimByRevision(
    input: ClaimSessionExecution,
    claimedAt: number,
    candidate: { workspace_id: string; session_id: string; id: string; revision: number | string },
  ): Promise<ClaimSessionExecutionResult | null> {
    const revision = safeInteger(candidate.revision, "execution revision");
    const row = await this.executionClaimStatement(
      input, claimedAt, candidate, revision,
    ).first<ExecutionRow>();
    return row === null ? null : this.claimedResult(row);
  }

  private executionClaimStatement(
    input: ClaimSessionExecution,
    claimedAt: number,
    candidate: { workspace_id: string; id: string },
    revision: number,
    lock?: {
      workspaceId: string;
      sessionId: string;
      version: number;
      holderId: string;
    },
    sql: SqlTransaction = this.sql,
  ) {
    const leaseEnd = claimedAt + input.leaseTtlMs;
    return sql.prepare(`
      UPDATE managed_session_executions
         SET state = 'running', attempt_id = ?, owner_id = ?,
             generation = generation + 1, attempt_count = attempt_count + 1,
             claimed_at_ms = ?,
             lease_expires_at_ms = CASE
               WHEN ? < deadline_at_ms THEN ? ELSE deadline_at_ms END,
             settled_at_ms = NULL, failure = NULL, sandbox_token_hashes = NULL, sealed_egress_ca = NULL,
             revision = revision + 1
       WHERE workspace_id = ? AND id = ? AND revision = ?
         AND (state = 'queued' OR (${this.options.recoveryScope ? '0 = 1' : '1 = 1'} AND state = 'running'
           AND lease_expires_at_ms <= ?))
         AND (attempt_id IS NULL OR attempt_id NOT IN (${(input.excludeAttemptIds ?? []).map(() => "?").join(",") || "''"}))
         AND held_after_exhausted_ms IS NULL
         AND attempt_count < max_attempts
         AND deadline_at_ms > ?
         ${lock ? `AND EXISTS (
           SELECT 1 FROM managed_session_claim_locks AS session_lock
            WHERE session_lock.workspace_id = ?
              AND session_lock.session_id = ?
              AND session_lock.version = ?
              AND session_lock.holder_execution_id = ?
         )` : ""}
      RETURNING ${columns()}
    `).bind(
      input.attemptId,
      input.ownerId,
      claimedAt,
      leaseEnd,
      leaseEnd,
      candidate.workspace_id,
      candidate.id,
      revision,
      claimedAt,
      ...(input.excludeAttemptIds ?? []),
      claimedAt,
      ...(lock ? [lock.workspaceId, lock.sessionId, lock.version, lock.holderId] : []),
    );
  }

  private claimedResult(row: ExecutionRow): ClaimSessionExecutionResult {
    return { type: "claimed", execution: toExecution(row), fence: toFence(row) };
  }

  private async findOwnedAttempt(
    ownerId: string,
    attemptId: string,
    workspaceId?: string,
    sessionId?: string,
  ): Promise<ClaimSessionExecutionResult | null> {
    const row = await this.sql.prepare(`
      SELECT ${columns()} FROM managed_session_executions
       WHERE owner_id = ? AND attempt_id = ? AND state = 'running'
         AND (? = 1 OR workspace_id = ?)
         AND (? = 1 OR session_id = ?)
    `).bind(ownerId, attemptId,
      workspaceId === undefined ? 1 : 0, workspaceId ?? null,
      sessionId === undefined ? 1 : 0, sessionId ?? null,
    ).first<ExecutionRow>();
    return row === null ? null : this.claimedResult(row);
  }

  renew(input: {
    fence: SessionExecutionFence;
    renewedAt: string;
    leaseTtlMs: number;
  }): Promise<RenewSessionExecutionResult> {
    return runCoordinatorPort(Effect.tryPromise({
      try: () => withDbBoundary({
      op: "session_execution.renew",
      sessionId: input.fence.sessionId,
    }, async () => {
      validateTtl(input.leaseTtlMs);
      const renewedAt = timestamp(input.renewedAt, "renewal");
      // Never sweep the caller's own lease out from under an in-flight
      // renewal; a live owner may only extend, and the policy rejects an
      // already-expired lease below.
      await this.sweepExpired(renewedAt, { excludeAttemptIds: [input.fence.attemptId] });
      const current = await this.find({
        workspaceId: input.fence.workspaceId,
        executionId: input.fence.executionId,
      });
      if (current === null) return { type: "lost" as const };
      const renewal = decideLeaseRenewal(
        toLeaseRecordFromExecution(current),
        renewedAt,
        { leaseTtlMs: input.leaseTtlMs },
      );
      if (renewal === null) return { type: "lost" as const };
      const row = await this.sql.prepare(`
        UPDATE managed_session_executions
           SET lease_expires_at_ms = ?, revision = revision + 1
         WHERE workspace_id = ? AND id = ? AND session_id = ?
           AND state = 'running' AND attempt_id = ? AND owner_id = ?
           AND generation = ? AND lease_expires_at_ms > ?
           AND deadline_at_ms > ?
        RETURNING ${columns()}
      `).bind(
        renewal.leaseExpiresAtMs,
        input.fence.workspaceId,
        input.fence.executionId,
        input.fence.sessionId,
        input.fence.attemptId,
        input.fence.ownerId,
        input.fence.generation,
        renewedAt,
        renewedAt,
      ).first<ExecutionRow>();
      return row === null
        ? { type: "lost" as const }
        : {
            type: "renewed" as const,
            fence: toFence(row),
            interruptRequestedAt: toExecution(row).interruptRequestedAt,
          };
    }),
      catch: (error: unknown) => error,
    }));
  }

  /**
   * Proactively expire a running attempt's lease so another owner can claim
   * immediately instead of waiting for lease TTL. Fenced on attempt identity,
   * owner, and generation so a stale or already-settled attempt returns lost.
   */
  release(input: {
    fence: SessionExecutionFence;
    releasedAt: string;
  }): Promise<ReleaseSessionExecutionResult> {
    return runCoordinatorPort(Effect.tryPromise({
      try: () => withDbBoundary({
        op: "session_execution.release",
        sessionId: input.fence.sessionId,
      }, async () => {
        const releasedAt = timestamp(input.releasedAt, "release");
        const row = await this.sql.prepare(`
          UPDATE managed_session_executions
             SET lease_expires_at_ms = ?,
                 sandbox_token_hashes = NULL,
                 sealed_egress_ca = NULL,
                 revision = revision + 1
           WHERE workspace_id = ? AND id = ? AND session_id = ?
             AND state = 'running' AND attempt_id = ? AND owner_id = ?
             AND generation = ?
          RETURNING ${columns()}
        `).bind(
          releasedAt,
          input.fence.workspaceId,
          input.fence.executionId,
          input.fence.sessionId,
          input.fence.attemptId,
          input.fence.ownerId,
          input.fence.generation,
        ).first<ExecutionRow>();
        return row === null
          ? { type: "lost" as const }
          : { type: "released" as const, execution: toExecution(row) };
      }),
      catch: (error: unknown) => error,
    }));
  }

  settle(input: {
    fence: SessionExecutionFence;
    settledAt: string;
    outcome: "completed" | "failed" | "cancelled";
    failure?: string;
    holdQueuedOnLane?: boolean;
  }): Promise<SettleSessionExecutionResult> {
    return runCoordinatorPort(Effect.tryPromise({
      try: () => withDbBoundary({
      op: "session_execution.settle",
      sessionId: input.fence.sessionId,
    }, async () => {
      const settledAt = timestamp(input.settledAt, "settlement");
      const row = await this.sql.prepare(`
        UPDATE managed_session_executions
           SET state = CASE
                 WHEN interrupt_requested_at_ms IS NOT NULL THEN 'cancelled'
                 ELSE ?
               END,
               settled_at_ms = ?,
               failure = CASE
                 WHEN interrupt_requested_at_ms IS NOT NULL
                   THEN COALESCE(failure, 'interrupted during execution')
                 ELSE ?
               END,
               sandbox_token_hashes = NULL,
               sealed_egress_ca = NULL,
               revision = revision + 1
         WHERE workspace_id = ? AND id = ? AND session_id = ?
           AND state = 'running' AND attempt_id = ? AND owner_id = ?
           AND generation = ? AND lease_expires_at_ms > ?
        RETURNING ${columns()}
      `).bind(
        input.outcome,
        settledAt,
        input.failure?.slice(0, 4_096) ?? null,
        input.fence.workspaceId,
        input.fence.executionId,
        input.fence.sessionId,
        input.fence.attemptId,
        input.fence.ownerId,
        input.fence.generation,
        settledAt,
      ).first<ExecutionRow>();
      if (row !== null) {
        if (input.holdQueuedOnLane === true) {
          await this.holdQueuedOnLane({
            workspaceId: row.workspace_id,
            sessionId: row.session_id,
            laneId: row.lane_id,
            heldAt: settledAt,
          });
        }
        return { type: "settled" as const, execution: toExecution(row) };
      }
      // A retried settle can observe its own commit: the row is already terminal
      // for this attempt. That is success, not a lost lease.
      const current = await this.find({
        workspaceId: input.fence.workspaceId,
        executionId: input.fence.executionId,
      });
      const settledAtIso = new Date(settledAt).toISOString();
      if (current !== null &&
        current.state !== "queued" && current.state !== "running" &&
        current.settledAt === settledAtIso &&
        current.attempt?.id === input.fence.attemptId &&
        current.attempt.ownerId === input.fence.ownerId &&
        current.attempt.generation === input.fence.generation) {
        return { type: "settled" as const, execution: current };
      }
      return { type: "lost" as const };
    }),
      catch: (error: unknown) => error,
    }));
  }


  private async holdQueuedOnLane(input: {
    workspaceId: string;
    sessionId: string;
    laneId: string;
    heldAt: number;
  }): Promise<void> {
    const rows = await this.sql.prepare(`
      UPDATE managed_session_executions
         SET held_after_exhausted_ms = COALESCE(held_after_exhausted_ms, ?),
             revision = revision + 1
       WHERE workspace_id = ? AND session_id = ? AND lane_id = ?
         AND state = 'queued'
      RETURNING ${columns()}
    `).bind(
      input.heldAt, input.workspaceId, input.sessionId, input.laneId,
    ).all<ExecutionRow>();
    const eventIds = (rows.results ?? []).flatMap((row) =>
      (JSON.parse(row.events_json) as SessionExecution["events"]).map((e) => e.id),
    );
    await this.markHeldAfterExhaustedOnEvents(
      input.workspaceId, input.sessionId, eventIds,
    );
  }

  async steerPendingExecution(input: {
    workspaceId: string;
    sessionId: string;
    executionId: string;
    steeredAt: string;
    consumer: SessionExecutionFence;
  }): Promise<{ type: "steered"; execution: SessionExecution } | { type: "not_steerable" }> {
    const steeredAt = timestamp(input.steeredAt, "queued steering");
    const fence = input.consumer;
    if (fence.workspaceId !== input.workspaceId || fence.sessionId !== input.sessionId || fence.executionId === input.executionId) return { type: "not_steerable" };
    const candidate = await this.find({ workspaceId: input.workspaceId, executionId: input.executionId });
    if (!candidate || candidate.sessionId !== input.sessionId || candidate.state !== "queued" || candidate.heldAfterExhaustedAt !== null) return { type: "not_steerable" };
    // Consumer authority is a separate admission check. The CAS below only
    // consumes the queued execution; it deliberately does not embed consumer
    // lease predicates or touch the consumer row.
    if (!(await this.consumerFenceIsActive(fence, candidate.laneId, steeredAt))) return { type: "not_steerable" };
    const documents = [];
    for (const id of new Set(candidate.events.map(event => event.id))) {
      const row = await this.sql.prepare(`SELECT document FROM managed_session_events
        WHERE workspace_id = ? AND session_id = ? AND id = ?`)
        .bind(input.workspaceId, input.sessionId, id).first<{ document: string }>();
      if (!row) throw new Error(`Steering input ${id} has no persisted event`);
      const decoded = decodeSessionEventDocument(row.document);
      if (decoded.consumedByExecutionId && decoded.consumedByExecutionId !== fence.executionId) return { type: "not_steerable" };
      const event = { ...decoded.event, processedAt: decoded.event.processedAt ?? input.steeredAt };
      const document = decoded.position
        ? encodeSessionEventDocument(event, decoded.position, decoded.executionId, fence.executionId)
        : JSON.stringify(event);
      documents.push({ id, previous: row.document, document, consumed: decoded.consumedByExecutionId !== undefined });
    }
    // Consume with optimistic CAS. Every event update is guarded by its
    // document snapshot, and the queued execution update repeats those guards
    // plus the queued revision. Adapters with batchChecked validate all row
    // counts before commit, so a competing edit rolls back the whole batch;
    // the fallback still has one atomic batch for D1/DO.
    const eventStatements = documents.filter(row => !row.consumed).map(row => this.sql.prepare(`UPDATE managed_session_events
      SET document = ?, processed_at = ?
      WHERE workspace_id = ? AND session_id = ? AND id = ? AND document = ?`)
      .bind(row.document, steeredAt, input.workspaceId, input.sessionId, row.id, row.previous));
    const eventGuards = documents.map(row => `AND EXISTS (SELECT 1 FROM managed_session_events
      WHERE workspace_id = ? AND session_id = ? AND id = ? AND document = ?)`).join("\n");
    const eventGuardArgs = documents.flatMap(row => [input.workspaceId, input.sessionId, row.id, row.consumed ? row.previous : row.document]);
    const statements = [
      ...eventStatements,
      this.sql.prepare(`UPDATE managed_session_executions
        SET state = 'completed', settled_at_ms = ?, failure = NULL, revision = revision + 1
        WHERE workspace_id = ? AND id = ? AND session_id = ? AND state = 'queued'
          AND held_after_exhausted_ms IS NULL AND revision = ?
          ${eventGuards}`)
        .bind(steeredAt, input.workspaceId, input.executionId, input.sessionId, candidate.revision, ...eventGuardArgs),
    ];
    const validate = (results: Array<{ meta: { changes: number } }>) => {
      if (results.length !== statements.length || results.some(result => result.meta.changes !== 1)) throw new SteeringCasLostError();
    };
    let results: Array<{ meta: { changes: number } }>;
    try {
      results = this.sql.batchChecked
        ? await this.sql.batchChecked(statements, validate)
        : await this.sql.batch(statements);
    } catch (error) {
      if (error instanceof SteeringCasLostError) return { type: "not_steerable" };
      throw error;
    }
    if (results.length !== statements.length || results.some(result => result.meta.changes !== 1)) return { type: "not_steerable" };
    // Return the facts committed by the consumption CAS, not the admission
    // snapshot (whose explicit null stamp is excluded from model context).
    const consumed = new Map(documents.map(row => [row.id, decodeSessionEventDocument(row.document).event]));
    const events = candidate.events.map(event => ({ ...event, processedAt: consumed.get(event.id)!.processedAt ?? input.steeredAt }));
    return { type: "steered", execution: { ...candidate, events, state: "completed", settledAt: input.steeredAt, revision: candidate.revision + 1 } };
  }

  private async consumerFenceIsActive(
    fence: SessionExecutionFence,
    laneId: string,
    atMs: number,
  ): Promise<boolean> {
    const consumer = await this.find({
      workspaceId: fence.workspaceId,
      executionId: fence.executionId,
    });
    const attempt = consumer?.attempt;
    return consumer !== null && consumer !== undefined && consumer.state === "running"
      && consumer.sessionId === fence.sessionId && consumer.laneId === laneId
      && attempt !== null && attempt !== undefined
      && attempt.id === fence.attemptId && attempt.ownerId === fence.ownerId
      && attempt.generation === fence.generation
      && Date.parse(attempt.leaseExpiresAt) > atMs;
  }

  async listQueued(input: {
    workspaceId: string;
    sessionId: string;
    laneId: string;
  }): Promise<SessionExecution[]> {
    const rows = await this.sql.prepare(`
      SELECT ${columns()} FROM managed_session_executions
       WHERE workspace_id = ? AND session_id = ? AND lane_id = ? AND state = 'queued'
         AND held_after_exhausted_ms IS NULL
       ORDER BY admitted_at_ms ASC, id ASC
    `).bind(input.workspaceId, input.sessionId, input.laneId)
      .all<ExecutionRow>();
    return (rows.results ?? []).map(toExecution);
  }

  /** Owner lock (exhausted retain): mark one queued row held after
   *  retries_exhausted. Used by hosts that admit a mid-run input only after
   *  the exhausted settle (CF SessionDO local-pending fallback). */
  async markHeldAfterExhausted(input: {
    workspaceId: string;
    sessionId: string;
    executionId: string;
    heldAt: Date;
  }): Promise<void> {
    const res = await this.sql.prepare(`
      UPDATE managed_session_executions
         SET held_after_exhausted_ms = ?, revision = revision + 1
       WHERE workspace_id = ? AND id = ? AND state = 'queued'
         AND held_after_exhausted_ms IS NULL
    `).bind(input.heldAt.getTime(), input.workspaceId, input.executionId).run();
    if (res.meta.changes === 1) {
      const row = await this.find({ workspaceId: input.workspaceId, executionId: input.executionId });
      if (row !== null) {
        await this.markHeldAfterExhaustedOnEvents(
          input.workspaceId, input.sessionId, row.events.map((ev) => ev.id),
        );
      }
    }
  }

  async requestInterrupt(input: {
    workspaceId: string;
    sessionId: string;
    laneId?: string;
    requestedAt: string;
  }): Promise<{ type: "requested" | "idle" }> {
    const requestedAt = timestamp(input.requestedAt, "interrupt request");
    // Queued executions survive an interrupt (Backchat policy): only the
    // running turn is cancelled, and the lane drains the queue next.
    const expired = this.sql.prepare(`
      UPDATE managed_session_executions
         SET state = 'cancelled', settled_at_ms = ?,
             interrupt_requested_at_ms = COALESCE(interrupt_requested_at_ms, ?),
             failure = 'interrupted after owner lease expired',
             sandbox_token_hashes = NULL,
             sealed_egress_ca = NULL,
             revision = revision + 1
       WHERE workspace_id = ? AND session_id = ?
         AND ((state = 'running' AND lease_expires_at_ms <= ?) OR (state = 'queued' AND attempt_count > 0))
         AND (? = 1 OR lane_id = ?)
    `).bind(
      requestedAt,
      requestedAt,
      input.workspaceId,
      input.sessionId,
      requestedAt,
      input.laneId === undefined ? 1 : 0,
      input.laneId ?? null,
    );
    const active = this.sql.prepare(`
      UPDATE managed_session_executions
         SET interrupt_requested_at_ms = COALESCE(interrupt_requested_at_ms, ?),
             revision = revision + 1
       WHERE workspace_id = ? AND session_id = ? AND state = 'running'
         AND lease_expires_at_ms > ?
         AND (? = 1 OR lane_id = ?)
    `).bind(
      requestedAt,
      input.workspaceId,
      input.sessionId,
      requestedAt,
      input.laneId === undefined ? 1 : 0,
      input.laneId ?? null,
    );
    const results = await this.sql.batch([expired, active]);
    return results.reduce((total, result) => total + result.meta.changes, 0) === 0
      ? { type: "idle" }
      : { type: "requested" };
  }

  async cancelSession(input: {
    workspaceId: string;
    sessionId: string;
    cancelledAt: string;
    reason: string;
  }): Promise<{ queued: number; running: number }> {
    const cancelledAt = timestamp(input.cancelledAt, "session cancellation");
    const queued = this.sql.prepare(`
      UPDATE managed_session_executions
         SET state = 'cancelled', settled_at_ms = ?, failure = ?,
             sandbox_token_hashes = NULL,
             sealed_egress_ca = NULL,
             revision = revision + 1
       WHERE workspace_id = ? AND session_id = ? AND state = 'queued'
    `).bind(
      cancelledAt,
      input.reason.slice(0, 4_096),
      input.workspaceId,
      input.sessionId,
    );
    const running = this.sql.prepare(`
      UPDATE managed_session_executions
         SET state = 'cancelled', settled_at_ms = ?,
             interrupt_requested_at_ms = COALESCE(interrupt_requested_at_ms, ?),
             failure = ?,
             sandbox_token_hashes = NULL,
             sealed_egress_ca = NULL,
             revision = revision + 1
       WHERE workspace_id = ? AND session_id = ? AND state = 'running'
    `).bind(
      cancelledAt,
      cancelledAt,
      input.reason.slice(0, 4_096),
      input.workspaceId,
      input.sessionId,
    );
    const results = await this.sql.batch([queued, running]);
    const queuedResult = results[0];
    const runningResult = results[1];
    if (queuedResult === undefined || runningResult === undefined) {
      throw new Error("Session cancellation SQL batch must return two results");
    }
    return {
      queued: queuedResult.meta.changes,
      running: runningResult.meta.changes,
    };
  }

  async find(input: {
    workspaceId: string;
    executionId: string;
  }): Promise<SessionExecution | null> {
    const row = await this.sql.prepare(`
      SELECT ${columns()}
        FROM managed_session_executions
       WHERE workspace_id = ? AND id = ?
    `).bind(input.workspaceId, input.executionId).first<ExecutionRow>();
    return row === null ? null : toExecution(row);
  }


  /** The Session's most recently settled execution: what a recovery pass
   * reads when the owner that ran it is gone and left no terminal event. */
  async latestSettled(input: {
    workspaceId: string;
    sessionId: string;
  }): Promise<SessionExecution | null> {
    const row = await this.sql.prepare(`
      SELECT ${columns()}
        FROM managed_session_executions
       WHERE workspace_id = ? AND session_id = ?
         AND settled_at_ms IS NOT NULL
       ORDER BY settled_at_ms DESC, id DESC
       LIMIT 1
    `).bind(input.workspaceId, input.sessionId).first<ExecutionRow>();
    return row === null ? null : toExecution(row);
  }

  /** Durable work the lease policy can see: queued and running executions. */
  async listActive(input: {
    workspaceId: string;
    sessionId: string;
  }): Promise<SessionExecution[]> {
    const rows = await this.sql.prepare(`
      SELECT ${columns()}
        FROM managed_session_executions
       WHERE workspace_id = ? AND session_id = ?
         AND state IN ('queued', 'running')
       ORDER BY admitted_at_ms ASC, id ASC
    `).bind(input.workspaceId, input.sessionId).all<ExecutionRow>();
    return (rows.results ?? []).map(toExecution);
  }

  /** Active running rows currently owned by `ownerId` with an unexpired lease. */
  async listOwnedRunning(input: {
    ownerId: string;
    now: string;
  }): Promise<SessionExecution[]> {
    const nowMs = timestamp(input.now, "reconcile");
    const rows = await this.sql.prepare(`
      SELECT ${columns()}
        FROM managed_session_executions
       WHERE state = 'running'
         AND owner_id = ?
         AND lease_expires_at_ms > ?
       ORDER BY admitted_at_ms ASC, id ASC
    `).bind(input.ownerId, nowMs).all<ExecutionRow>();
    return (rows.results ?? []).map(toExecution);
  }

  /** Distinct sessions that currently have any unexpired running execution (any owner). */
  async listRunningSessionKeys(input: {
    now: string;
  }): Promise<Array<{ workspaceId: string; sessionId: string }>> {
    const nowMs = timestamp(input.now, "reconcile");
    const rows = await this.sql.prepare(`
      SELECT DISTINCT workspace_id, session_id
        FROM managed_session_executions
       WHERE state = 'running'
         AND lease_expires_at_ms > ?
    `).bind(nowMs).all<{ workspace_id: string; session_id: string }>();
    return (rows.results ?? []).map((row) => ({
      workspaceId: row.workspace_id,
      sessionId: row.session_id,
    }));
  }

  /**
   * Apply the shared lease policy to every expired/deadline-missed execution.
   * Public so the CF alarm can use the exact same sweep as Node's claim/renew
   * paths instead of reimplementing expiry rules in the DO adapter.
   */
  async sweepExpired(
    now: number,
    options: SweepExpiredOptions = {},
  ): Promise<void> {
    const interval = this.options.sweepIntervalMs ?? 0;
    if (interval > 0 && now < this.#nextSweepAt) return;
    if (interval > 0) {
      this.#nextSweepAt = now + interval + Math.floor(Math.random() * interval * 2);
    }
    try {
      await withDbBoundary({ op: "session_execution.sweep_expired" }, async () => {
        for (let batch = 0; batch < 20; batch++) {
          const selected = await this.sql.prepare(`
            SELECT ${columns()}
              FROM managed_session_executions
             WHERE state IN ('queued', 'running')
               ${this.options.recoveryScope ? 'AND workspace_id = ? AND session_id = ?' : ''}
               AND (deadline_at_ms <= ?
                 OR (state = 'running'
                   AND (lease_expires_at_ms IS NULL OR lease_expires_at_ms <= ?)))
             ORDER BY admitted_at_ms ASC, id ASC
             LIMIT 100
          `).bind(
            ...(this.options.recoveryScope
              ? [this.options.recoveryScope.workspaceId, this.options.recoveryScope.sessionId]
              : []),
            now, now,
          ).all<ExecutionRow>();
          const rows = selected.results ?? [];
          if (rows.length === 0) break;
          let changed = 0;
          for (const row of rows) {
            const lease = toLeaseRecord(row);
            const decider = options.decideForRecord ?? this.options.decideForRecord;
            const decision = decider
              ? await decider(lease, now)
              : decideExpiredExecution(lease, now);
            if (decision === null) continue;
            // Only the explicit, evidence-aware recovery pass may requeue
            // expired work in a locally recovered Session.
            if (this.options.recoveryScope && !options.decideForRecord && decision.type === "requeue") continue;
            if (
              decision.type === "requeue" &&
              row.attempt_id !== null &&
              options.excludeAttemptIds?.includes(row.attempt_id)
            ) {
              // Local liveness protects this attempt, never the whole process.
              continue;
            }
            if (await this.applySweepDecision(row, decision, now)) {
              changed++;
              options.onDecision?.(decision);
            }
          }
          if (rows.length < 100) break;
          if (changed === 0) break;
        }
      });
      if (this.options.onFailedExecution) {
        // Persisted failed rows remain candidates after projection failure or
        // process death. Never settle over a newer/active execution.
        const pending = await this.sql.prepare(`
          SELECT ${columns()}
            FROM managed_session_executions
           WHERE state = 'failed'
             AND EXISTS (SELECT 1 FROM managed_sessions s
               WHERE s.workspace_id = managed_session_executions.workspace_id
                 AND s.id = managed_session_executions.session_id AND s.status = 'running')
             AND NOT EXISTS (SELECT 1 FROM managed_session_executions newer
               WHERE newer.workspace_id = managed_session_executions.workspace_id
                 AND newer.session_id = managed_session_executions.session_id
                 AND (newer.state IN ('queued', 'running')
                   OR newer.settled_at_ms > managed_session_executions.settled_at_ms))
           ORDER BY settled_at_ms ASC LIMIT 100
        `).all<ExecutionRow>();
        for (const row of pending.results ?? []) await this.options.onFailedExecution(toExecution(row));
      }
    } catch (error) {
      if (this.options.onError === undefined) throw error;
      this.options.onError(error, "session_execution.sweep_expired");
    }
  }

  private async applySweepDecision(
    row: ExecutionRow,
    decision: CoordinationAction,
    now: number,
  ): Promise<boolean> {
    const revision = safeInteger(row.revision, "execution revision");
    if (decision.type === "finalize-interrupted" && decision.reason === "user_cancelled") {
      const result = await this.sql.prepare(
        "UPDATE managed_session_executions SET state = 'cancelled', settled_at_ms = ?, failure = 'user_cancelled', sandbox_token_hashes = NULL, sealed_egress_ca = NULL, revision = revision + 1 WHERE workspace_id = ? AND id = ? AND revision = ? AND state IN ('queued', 'running') AND interrupt_requested_at_ms IS NOT NULL",
      ).bind(now, row.workspace_id, row.id, revision).run();
      return result.meta.changes === 1;
    }
    if (decision.type === "requeue") {
      const result = await this.sql.prepare(`
        UPDATE managed_session_executions
           SET state = 'queued', attempt_id = NULL, owner_id = NULL,
               claimed_at_ms = NULL, lease_expires_at_ms = NULL,
               settled_at_ms = NULL,
               failure = 'requeued after owner lease expired',
               sandbox_token_hashes = NULL,
               sealed_egress_ca = NULL,
               revision = revision + 1
         WHERE workspace_id = ? AND id = ? AND revision = ?
           AND state = 'running'
           AND (lease_expires_at_ms IS NULL OR lease_expires_at_ms <= ?)
           AND attempt_count < max_attempts
      `).bind(row.workspace_id, row.id, revision, now).run();
      return result.meta.changes === 1;
    }
    if (decision.type === "finalize-interrupted") {
      const deadline = decision.reason === "deadline_exceeded";
      const exhausted = decision.reason === "lease_expired_attempts_exhausted" || decision.reason === "retries_exhausted";
      // Stream-decided interrupts (`input_applied` / `unpaired_tool_call` /
      // `redispatch_exhausted`) finalize a still-running, expired owner even
      // when attempt budget remains: rerunning applied work would duplicate
      // provider output or an unpaired tool call.
      const condition = deadline
        ? "state IN ('queued', 'running') AND deadline_at_ms <= ?"
        : exhausted
          ? "state = 'running' AND (lease_expires_at_ms IS NULL OR lease_expires_at_ms <= ?) AND attempt_count >= max_attempts"
          : "state = 'running' AND (lease_expires_at_ms IS NULL OR lease_expires_at_ms <= ?)";
      const failure = deadline
        ? "execution deadline exceeded"
        : exhausted
          ? "execution attempt limit exhausted"
          : decision.reason === "unpaired_tool_call"
            ? "execution interrupted on unpaired tool call"
            : decision.reason === "redispatch_exhausted"
              ? "execution redispatch limit exhausted"
              : "execution interrupted after applied input";
      const result = await this.sql.prepare(`
        UPDATE managed_session_executions
           SET state = 'failed', settled_at_ms = ?, failure = ?,
               sandbox_token_hashes = NULL,
               sealed_egress_ca = NULL,
               revision = revision + 1
         WHERE workspace_id = ? AND id = ? AND revision = ?
           AND ${condition}
      `).bind(
        now,
        failure,
        row.workspace_id,
        row.id,
        revision,
        now,
      ).run();
      return result.meta.changes === 1;
    }
    return false;
  }
}

/** @deprecated Use SqlSessionExecutionStore. */
export const SqlSessionExecutionCoordinator = SqlSessionExecutionStore;
