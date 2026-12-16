// Workspace provisioning for a newly signed-in user: one tenant and an owner
// membership, created once. Pure SQL against the control plane's database,
// so any auth component (and the request-time self-heal) can call it.

import type { SqlClient, SqlTransaction } from "@open-managed-agents/sql-client";

/** Run an idempotent ensure-tenant against an arbitrary SqlClient (the
 *  Node-style flow). Used by both apps/main-node's auth-config hook and
 *  the auth-middleware self-heal path. CF runs an analogous helper that
 *  also assigns a shard — see apps/main/src/auth-config.ts:ensureTenant. */
export async function ensureTenantSqlite(
  sql: SqlClient,
  userId: string,
  userName: string | null | undefined,
  userEmail: string | null | undefined,
): Promise<string> {
  const firstMembership = (db: SqlTransaction) =>
    db
      .prepare(
        `SELECT tenant_id FROM membership WHERE user_id = ? ORDER BY created_at ASC, tenant_id ASC LIMIT 1`,
      )
      .bind(userId)
      .first<{ tenant_id: string }>();

  const existing = await firstMembership(sql);
  if (existing) return existing.tenant_id;

  const tenantId = `tn_${randomHex(16)}`;
  const now = Date.now();
  const trimmedName = (userName ?? "").trim();
  const emailPrefix = (userEmail ?? "").split("@")[0]?.trim() ?? "";
  const display = trimmedName || emailPrefix || "User";
  const tenantName = `${display}'s workspace`;

  if (sql.rowLockTransactions) {
    // PostgreSQL and MySQL: no membership row exists to lock yet, so serialize
    // first-time provisioning per user across replicas with a 64-char advisory
    // lock (matching MySQL's GET_LOCK name limit) and commit tenant + owner
    // membership in one READ COMMITTED transaction.
    const lockKey = await tenantProvisionLockKey(userId);
    return sql.rowLockTransactions.run(
      async (tx) => {
        const winner = await firstMembership(tx);
        if (winner) return winner.tenant_id;
        await tx
          .prepare(
            `INSERT INTO "tenant" (id, name, "createdAt", "updatedAt") VALUES (?, ?, ?, ?)`,
          )
          .bind(tenantId, tenantName, now, now)
          .run();
        await tx
          .prepare(
            `INSERT INTO "membership" (user_id, tenant_id, role, created_at) VALUES (?, ?, 'owner', ?)`,
          )
          .bind(userId, tenantId, now)
          .run();
        return tenantId;
      },
      { lockKey },
    );
  }

  // SQLite serializes writers. Recheck membership inside the first write of an
  // atomic batch so concurrent first-time callers create at most one workspace
  // and a membership insert failure rolls back the tenant row.
  await sql.batch([
    sql
      .prepare(
        `INSERT INTO "tenant" (id, name, "createdAt", "updatedAt")
         SELECT ?, ?, ?, ?
         WHERE NOT EXISTS (SELECT 1 FROM membership WHERE user_id = ?)`,
      )
      .bind(tenantId, tenantName, now, now, userId),
    sql
      .prepare(
        `INSERT INTO "membership" (user_id, tenant_id, role, created_at)
         SELECT ?, id, 'owner', ?
         FROM "tenant"
         WHERE id = ?`,
      )
      .bind(userId, now, tenantId),
  ]);

  const final = await firstMembership(sql);
  if (!final) {
    throw new Error("Workspace provisioning did not create a membership");
  }
  return final.tenant_id;
}

async function tenantProvisionLockKey(userId: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(`tenant-provision:${userId}`),
  );
  return Array.from(new Uint8Array(digest), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");
}

function randomHex(bytes: number): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(bytes)))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}
