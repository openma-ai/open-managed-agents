// Authoritative Environment Work opaque token lookup & positive-only in-process
// cache on Cloudflare tenant D1 (#561).
//
// Follows the exact multi-shard tenant routing pattern proven by
// cfSandboxTokenStore: verification knows only the opaque `sk-ant-req-v2_`
// token (no embedded workspace claim), so `cfWorkTokenLookup` fans out an
// indexed `work_token_hash` lookup across `cfTenantDatabases(env)` in parallel
// (`MAIN_DB` alone on single-D1 deployments, `MAIN_DB` + `AUTH_DB_*` shards
// otherwise). Any shard failure propagates so the HTTP layer returns 503
// (never downgrading DB unavailability into a 401); >1 shard match is also
// treated as an error.
//
// Hot-path Session/resource requests share a bounded positive-only LRU cache
// (`cfWorkTokenCache`, 30s default TTL) keyed by SHA-256 token hash. Mutations
// observed by this isolate (Work claim/ack/stop/rotation, Session archive/
// delete/resource attach/detach) invalidate affected entries immediately;
// cross-isolate revocations are bounded by the 30s cache TTL. Control and
// finalization paths bypass the cache and always read live D1 state.

import type { Env } from "@open-managed-agents/shared";
import type { ResolvedEnvironmentWorkTokenRecord } from "@open-managed-agents/domain/environment-work";
import { findEnvironmentWorkByTokenHash } from "@open-managed-agents/environment-work-store-sql";
import { EnvironmentWorkTokenCache } from "@open-managed-agents/managed-agents-adapters-runtime";
import { CfD1SqlClient } from "@open-managed-agents/sql-client/adapters/cf-d1";
import { cfTenantDatabases } from "./cf-sandbox-token-store";

export const cfWorkTokenCache = new EnvironmentWorkTokenCache();

export function invalidateCfWorkTokenForWork(
  workspaceId: string,
  workId: string,
  sessionId?: string,
): void {
  cfWorkTokenCache.invalidateWork(workspaceId, workId);
  if (sessionId !== undefined) {
    cfWorkTokenCache.invalidateSession(workspaceId, sessionId);
  }
}

export function invalidateCfWorkTokenForSession(
  workspaceId: string,
  sessionId: string,
): void {
  cfWorkTokenCache.invalidateSession(workspaceId, sessionId);
}

export function resetCfWorkTokenCacheForTest(): void {
  cfWorkTokenCache.clear();
}

export function cfWorkTokenLookup(
  env: Env,
): (tokenHash: string) => Promise<ResolvedEnvironmentWorkTokenRecord | null> {
  return async (tokenHash: string) => {
    const databases = cfTenantDatabases(env);
    const results = await Promise.all(
      databases.map((db) => findEnvironmentWorkByTokenHash(new CfD1SqlClient(db), tokenHash)),
    );
    const matches = results.filter(
      (record): record is ResolvedEnvironmentWorkTokenRecord => record !== null,
    );
    if (matches.length > 1) {
      throw new Error("Environment Work token hash matched more than one tenant database");
    }
    return matches[0] ?? null;
  };
}
