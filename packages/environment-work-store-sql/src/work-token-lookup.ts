import {
  constantTimeEqualHex,
  type ResolvedEnvironmentWorkSessionResources,
  type ResolvedEnvironmentWorkTokenRecord,
} from "@open-managed-agents/domain/environment-work";
import type { SqlClient } from "@open-managed-agents/sql-client";

const SHA256_HEX = /^[0-9a-f]{64}$/u;

interface WorkTokenLookupRow {
  workspace_id: string;
  environment_id: string;
  work_id: string;
  session_id: string;
  state: ResolvedEnvironmentWorkTokenRecord["state"];
  claim_at: number | string | null;
  claim_worker_id: string | null;
  claim_generation: number | string;
  heartbeat_ttl_seconds: number | string;
  work_token_hash: string | null;
  work_token_expires_at: number | string | null;
  session_document: string;
  session_archived_at: number | string | null;
  session_environment_id: string | null;
}

function parseLiveSessionResources(
  row: WorkTokenLookupRow,
): ResolvedEnvironmentWorkSessionResources {
  const document = JSON.parse(row.session_document) as {
    environmentId?: string;
    archivedAt?: string | null;
    agent?: {
      skills?: Array<{ skillId?: unknown; version?: unknown }>;
    };
    resources?: Array<{
      type?: unknown;
      fileId?: unknown;
      memoryStoreId?: unknown;
      access?: unknown;
    }>;
  };
  const resources = Array.isArray(document.resources) ? document.resources : [];
  const skills: Array<{ skillId: string; version: string }> = [];
  for (const skill of document.agent?.skills ?? []) {
    if (typeof skill?.skillId === "string" && typeof skill?.version === "string") {
      skills.push({ skillId: skill.skillId, version: skill.version });
    }
  }
  const files: Array<{ fileId: string }> = [];
  const memoryStores: Array<{ memoryStoreId: string; access: "read_only" | "read_write" }> = [];
  for (const resource of resources) {
    if (resource?.type === "file" && typeof resource.fileId === "string" && resource.fileId.length > 0) {
      files.push({ fileId: resource.fileId });
    } else if (
      resource?.type === "memory_store"
      && typeof resource.memoryStoreId === "string"
      && resource.memoryStoreId.length > 0
    ) {
      memoryStores.push({
        memoryStoreId: resource.memoryStoreId,
        access: resource.access === "read_only" ? "read_only" : "read_write",
      });
    }
  }
  const archivedAt = row.session_archived_at !== null
    ? new Date(Number(row.session_archived_at)).toISOString()
    : typeof document.archivedAt === "string" && document.archivedAt.length > 0
      ? document.archivedAt
      : null;
  return {
    archivedAt,
    environmentId: row.session_environment_id ?? document.environmentId ?? "",
    skills,
    files,
    memoryStores,
  };
}

/**
 * Resolve an opaque Environment Work `sessions_token` by its SHA-256 hex digest
 * in a single indexed SQL query joining `managed_environment_work` with the
 * live `managed_sessions` row. Works identically across Cloudflare D1, Node
 * SQLite, PostgreSQL, and MySQL.
 */
export async function findEnvironmentWorkByTokenHash(
  sql: SqlClient,
  tokenHash: string,
): Promise<ResolvedEnvironmentWorkTokenRecord | null> {
  if (!SHA256_HEX.test(tokenHash)) return null;
  const result = await sql
    .prepare(
      `SELECT w.workspace_id, w.environment_id, w.id AS work_id, w.session_id,
              w.state, w.claim_at, w.claim_worker_id, w.claim_generation,
              w.heartbeat_ttl_seconds, w.work_token_hash, w.work_token_expires_at,
              s.document AS session_document, s.archived_at AS session_archived_at,
              s.environment_id AS session_environment_id
         FROM managed_environment_work w
         JOIN managed_sessions s
           ON s.workspace_id = w.workspace_id
          AND s.id = w.session_id
        WHERE w.work_token_hash = ?
        LIMIT 2`,
    )
    .bind(tokenHash)
    .all<WorkTokenLookupRow>();
  const rows = result.results ?? [];
  if (rows.length > 1) {
    throw new Error("Environment Work token hash matched more than one row");
  }
  const row = rows[0];
  if (row === undefined) return null;
  if (
    row.work_token_hash === null
    || !constantTimeEqualHex(row.work_token_hash, tokenHash)
    || row.work_token_expires_at === null
  ) {
    return null;
  }
  const expiresAtMs = Number(row.work_token_expires_at);
  if (!Number.isFinite(expiresAtMs)) return null;
  return {
    workspaceId: row.workspace_id,
    environmentId: row.environment_id,
    sessionId: row.session_id,
    workId: row.work_id,
    state: row.state,
    claim:
      row.claim_at === null
        ? null
        : {
            claimedAt: new Date(Number(row.claim_at)).toISOString(),
            workerId: row.claim_worker_id,
            generation: Number(row.claim_generation),
          },
    heartbeatTtlSeconds: Number(row.heartbeat_ttl_seconds),
    tokenHash: row.work_token_hash,
    expiresAt: new Date(expiresAtMs).toISOString(),
    session: parseLiveSessionResources(row),
  };
}
