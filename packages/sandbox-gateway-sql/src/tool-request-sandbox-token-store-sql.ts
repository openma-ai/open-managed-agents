// SandboxTokenStore over an active durable tool-request lease (#615): when a
// model turn parks on the durable tool worker, the model turn's execution row
// settles before the tool executes. Tool-worker sandboxes hold a token bound
// to the claimed `managed_tool_requests` lease (`sandbox_token_hashes`), using
// the same `{h, s}` JSON format as `managed_session_executions` and
// `managed_environment_work`. Claim, complete, reclaim, and cancel all clear
// `sandbox_token_hashes = NULL` in the same statement so a token never
// outlives its tool-request lease.

import type { SqlClient } from "@open-managed-agents/sql-client";
import type {
  SandboxTokenAttempt,
  SandboxTokenStore,
  SessionExecutionAttemptRef,
} from "@open-managed-agents/sandbox-gateway";
import {
  entries,
  replacementTokenHashes,
  sessionOf,
  type SessionRow,
} from "./sandbox-token-store-sql";

const REPLACE_RETRIES = 8;
const ATTEMPT_PREFIX = "tool-request-claim:";
const HELD_CLAIM = `workspace_id = ? AND id = ? AND session_id = ? AND state = 'claimed'
              AND attempt_id = ? AND owner_id = ? AND generation = ?
              AND lease_expires_at_ms > ?`;

/** The active tool-request claim a sandbox egress token belongs to. */
export interface ToolRequestTokenClaim {
  workspaceId: string;
  sessionId: string;
  requestId: string;
  attemptId: string;
  ownerId: string;
  generation: number;
}

/** Encode a durable tool-request claim as a `SessionExecutionAttemptRef` for
 * `issueSandboxToken` and `SessionSandbox` fences. */
export function toolRequestSandboxTokenRef(
  claim: ToolRequestTokenClaim,
): SessionExecutionAttemptRef {
  return {
    workspaceId: claim.workspaceId,
    sessionId: claim.sessionId,
    executionId: claim.requestId,
    attemptId: `${ATTEMPT_PREFIX}${claim.attemptId}`,
    ownerId: claim.ownerId,
    generation: claim.generation,
  };
}

/** Decode a tool-request attempt ref, or return null for ordinary execution/work refs. */
export function parseToolRequestSandboxTokenRef(
  fence: SessionExecutionAttemptRef | null | undefined,
): ToolRequestTokenClaim | null {
  if (
    !fence
    || !fence.workspaceId
    || !fence.sessionId
    || !fence.executionId
    || !fence.ownerId
    || !Number.isSafeInteger(fence.generation)
    || fence.generation < 1
    || !fence.attemptId.startsWith(ATTEMPT_PREFIX)
  ) {
    return null;
  }
  const attemptId = fence.attemptId.slice(ATTEMPT_PREFIX.length);
  if (attemptId === "") return null;
  return {
    workspaceId: fence.workspaceId,
    sessionId: fence.sessionId,
    requestId: fence.executionId,
    attemptId,
    ownerId: fence.ownerId,
    generation: fence.generation,
  };
}

/** Whether `fence` names a durable tool-request claim rather than a model execution attempt. */
export function isToolRequestSandboxTokenRef(
  fence: SessionExecutionAttemptRef | null | undefined,
): boolean {
  return parseToolRequestSandboxTokenRef(fence) !== null;
}

/** Verify whether the durable tool-request lease named by `fence` is still claimed and unexpired. */
export async function isToolRequestSandboxFenceActive(
  sql: SqlClient,
  fence: SessionExecutionAttemptRef,
  nowMs: number = Date.now(),
): Promise<boolean> {
  const claim = parseToolRequestSandboxTokenRef(fence);
  if (claim === null) return false;
  const row = await sql
    .prepare(`SELECT 1 AS present FROM managed_tool_requests WHERE ${HELD_CLAIM}`)
    .bind(
      claim.workspaceId,
      claim.requestId,
      claim.sessionId,
      claim.attemptId,
      claim.ownerId,
      claim.generation,
      nowMs,
    )
    .first<{ present?: number }>();
  return row !== null;
}

interface FoundRow extends SessionRow {
  request_id: string | null;
  attempt_id: string | null;
  owner_id: string | null;
  generation: number | string | null;
  claimed_at_ms: number | string | null;
  lease_expires_at_ms: number | string | null;
  sandbox_token_hashes: string | null;
  sealed_egress_ca: string | null;
}

export function createSqlToolRequestSandboxTokenStore(
  sql: SqlClient,
): SandboxTokenStore {
  return {
    // One statement: Session row + its claimed tool request holding the hash.
    async find({ sessionId, tokenSha256 }) {
      const row = await sql
        .prepare(
          `SELECT s.id, s.workspace_id, s.document, s.archived_at, s.environment_id, s.agent_id, s.agent_version,
                  t.id AS request_id, t.attempt_id, t.owner_id, t.generation,
                  t.claimed_at_ms, t.lease_expires_at_ms, t.sandbox_token_hashes, t.sealed_egress_ca
             FROM managed_sessions s
             LEFT JOIN managed_tool_requests t
               ON t.workspace_id = s.workspace_id AND t.session_id = s.id
              AND t.state = 'claimed' AND t.sandbox_token_hashes LIKE ?
            WHERE s.id = ?`,
        )
        .bind(`%"${tokenSha256.slice(0, 32)}%`, sessionId)
        .first<FoundRow>();
      if (row === null) return null;
      const session = sessionOf(row);
      const entry = entries(row.sandbox_token_hashes).find(
        (candidate) => candidate.hash === tokenSha256,
      );
      const attempt: SandboxTokenAttempt | null =
        row.request_id !== null
        && row.attempt_id !== null
        && row.owner_id !== null
        && row.generation !== null
        && row.claimed_at_ms !== null
        && row.lease_expires_at_ms !== null
        && entry !== undefined
          ? {
              executionId: row.request_id,
              attemptId: `${ATTEMPT_PREFIX}${row.attempt_id}`,
              ownerId: row.owner_id,
              generation: Number(row.generation),
              claimedAtMs: Number(row.claimed_at_ms),
              leaseExpiresAtMs: Number(row.lease_expires_at_ms),
              tokenScope: entry.scope,
              sealedEgressCa: row.sealed_egress_ca ?? null,
            }
          : null;
      return { session, attempt };
    },
    async findSession({ workspaceId, sessionId }) {
      const row = await sql
        .prepare(
          "SELECT id, workspace_id, document, archived_at, environment_id, agent_id, agent_version FROM managed_sessions WHERE workspace_id = ? AND id = ?",
        )
        .bind(workspaceId, sessionId)
        .first<SessionRow>();
      return row === null ? null : sessionOf(row);
    },
    // Compare-and-set on the tool request row while its lease holds.
    async replaceTokenHash({ fence, tokenSha256, scope, nowMs, egressCa }) {
      const claim = parseToolRequestSandboxTokenRef(fence);
      if (claim === null) return "stale";
      // Durable tool-worker tokens are strictly egress-only; never admit `all`.
      if (scope !== "egress") return "scope_mismatch";
      const heldParameters = [
        claim.workspaceId,
        claim.requestId,
        claim.sessionId,
        claim.attemptId,
        claim.ownerId,
        claim.generation,
        nowMs,
      ];
      let pendingSealedCa: string | null = null;
      for (let attempt = 0; attempt < REPLACE_RETRIES; attempt++) {
        const current = await sql
          .prepare(`SELECT sandbox_token_hashes, sealed_egress_ca FROM managed_tool_requests WHERE ${HELD_CLAIM}`)
          .bind(...heldParameters)
          .first<{ sandbox_token_hashes: string | null; sealed_egress_ca: string | null }>();
        if (current === null) return "stale";
        const set = entries(current.sandbox_token_hashes);
        if (set.some((entry) => entry.scope !== scope)) return "scope_mismatch";
        let nextSealedCa = current.sealed_egress_ca ?? null;
        if (nextSealedCa === null && egressCa !== undefined) {
          pendingSealedCa ??= await egressCa.create();
          nextSealedCa = pendingSealedCa;
        }
        if (set.some((entry) => entry.hash === tokenSha256) && (current.sealed_egress_ca != null || nextSealedCa === null)) {
          egressCa?.observe(current.sealed_egress_ca ?? null);
          return "replaced";
        }
        const result = await sql
          .prepare(
            `UPDATE managed_tool_requests SET sandbox_token_hashes = ?, sealed_egress_ca = COALESCE(sealed_egress_ca, ?)
              WHERE ${HELD_CLAIM} AND COALESCE(sandbox_token_hashes, '') = ? AND COALESCE(sealed_egress_ca, '') = ?`,
          )
          .bind(
            replacementTokenHashes(tokenSha256, scope),
            nextSealedCa,
            ...heldParameters,
            current.sandbox_token_hashes ?? "",
            current.sealed_egress_ca ?? "",
          )
          .run();
        if (result.meta.changes === 1) {
          egressCa?.observe(nextSealedCa);
          return "replaced";
        }
      }
      throw new Error("Tool-request sandbox token replacement kept conflicting");
    },
  };
}
