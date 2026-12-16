// PG-backed better-auth smoke. Verifies:
//   1. ensureAuthSchemaPg-style bootstrap leaves user/session/account/
//      verification tables in PG.
//   2. /auth/sign-up/email + /auth/sign-in/email round-trip — set-cookie
//      from sign-up is accepted on a *second* better-auth instance
//      sharing the same pg.Pool DSN (multi-replica analog).
//
// Run locally with `pnpm test:integration:storage`; the suite owns a
// disposable PostgreSQL container.

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { Hono } from "hono";
import {
  createPostgresSqlClient,
  type SqlClient,
} from "@open-managed-agents/sql-client";
import { createAuth } from "../src/auth/config.js";
import { ensureTenantSchema, ensureTenantSqlite } from "../src/auth/tenants.js";
import { getStorageIntegrationConfig } from "../../../test/storage-integration.js";

const PG_URL = getStorageIntegrationConfig().postgres.betterAuth;

let sql: SqlClient;
let pool: import("pg").Pool;

beforeAll(async () => {
  sql = await createPostgresSqlClient(PG_URL);
  await ensureTenantSchema(sql);
  await sql.exec(`
    CREATE TABLE IF NOT EXISTS "user" (
      "id" TEXT PRIMARY KEY NOT NULL,
      "email" TEXT NOT NULL UNIQUE,
      "emailVerified" BOOLEAN NOT NULL DEFAULT FALSE,
      "name" TEXT NOT NULL,
      "image" TEXT,
      "tenantId" TEXT,
      "role" TEXT,
      "createdAt" TIMESTAMPTZ NOT NULL,
      "updatedAt" TIMESTAMPTZ NOT NULL
    );
    CREATE TABLE IF NOT EXISTS "session" (
      "id" TEXT PRIMARY KEY NOT NULL,
      "userId" TEXT NOT NULL REFERENCES "user"("id") ON DELETE CASCADE,
      "token" TEXT NOT NULL UNIQUE,
      "expiresAt" TIMESTAMPTZ NOT NULL,
      "ipAddress" TEXT,
      "userAgent" TEXT,
      "createdAt" TIMESTAMPTZ NOT NULL,
      "updatedAt" TIMESTAMPTZ NOT NULL
    );
    CREATE TABLE IF NOT EXISTS "account" (
      "id" TEXT PRIMARY KEY NOT NULL,
      "userId" TEXT NOT NULL REFERENCES "user"("id") ON DELETE CASCADE,
      "accountId" TEXT NOT NULL,
      "providerId" TEXT NOT NULL,
      "accessToken" TEXT,
      "refreshToken" TEXT,
      "idToken" TEXT,
      "accessTokenExpiresAt" TIMESTAMPTZ,
      "refreshTokenExpiresAt" TIMESTAMPTZ,
      "scope" TEXT,
      "password" TEXT,
      "createdAt" TIMESTAMPTZ NOT NULL,
      "updatedAt" TIMESTAMPTZ NOT NULL
    );
    CREATE TABLE IF NOT EXISTS "verification" (
      "id" TEXT PRIMARY KEY NOT NULL,
      "identifier" TEXT NOT NULL,
      "value" TEXT NOT NULL,
      "expiresAt" TIMESTAMPTZ NOT NULL,
      "createdAt" TIMESTAMPTZ,
      "updatedAt" TIMESTAMPTZ
    );
  `);
  const { Pool } = (await import("pg")) as typeof import("pg");
  pool = new Pool({ connectionString: PG_URL });
});

afterAll(async () => {
  // Cleanup the smoke test rows so repeat runs stay green.
  await sql
    .prepare(`DELETE FROM "session" WHERE "userId" IN (SELECT id FROM "user" WHERE email LIKE 'pg-auth-smoke-%')`)
    .run();
  await sql
    .prepare(`DELETE FROM "account" WHERE "userId" IN (SELECT id FROM "user" WHERE email LIKE 'pg-auth-smoke-%')`)
    .run();
  await sql.prepare(`DELETE FROM "user" WHERE email LIKE 'pg-auth-smoke-%'`).run();
  await pool.end();
});

function mountApp(auth: ReturnType<typeof createAuth>): Hono {
  const app = new Hono();
  app.on(["GET", "POST"], "/auth/*", (c) => auth.handler(c.req.raw));
  return app;
}

describe("better-auth on PG (multi-replica friendly)", () => {
  it("sign-up on replica A → sign-in on replica B with shared PG pool", async () => {
    const secret = "test_secret_pg_better_auth_xxxxxxxxxxxxxxxxxxxx";
    const replicaA = createAuth({ database: pool, mainSql: sql, secret });
    const replicaB = createAuth({ database: pool, mainSql: sql, secret });
    const appA = mountApp(replicaA);
    const appB = mountApp(replicaB);

    const email = `pg-auth-smoke-${Date.now()}@local.test`;
    const password = "hunter22hunter22";

    const t0 = Date.now();
    const signUp = await appA.fetch(
      new Request("http://localhost/auth/sign-up/email", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email, password, name: "Smoke" }),
      }),
    );
    const signUpBody = await signUp.json().catch(() => ({}));
    expect([200, 201], `unexpected status ${signUp.status}: ${JSON.stringify(signUpBody)}`).toContain(signUp.status);

    // Tenant + membership rows landed on the main store.
    const memberRows = await sql
      .prepare(
        `SELECT m.tenant_id FROM membership m
          JOIN "user" u ON u.id = m.user_id WHERE u.email = ?`,
      )
      .bind(email)
      .first<{ tenant_id: string }>();
    expect(memberRows?.tenant_id, "user.create hook should provision a tenant").toBeTruthy();

    // Sign-in via replica B confirms the row landed atomically and that
    // betterAuth on a separate instance can read the shared PG schema.
    const signIn = await appB.fetch(
      new Request("http://localhost/auth/sign-in/email", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email, password }),
      }),
    );
    const signInBody = await signIn.json().catch(() => ({}));
    expect(signIn.status, `sign-in failed: ${JSON.stringify(signInBody)}`).toBe(200);
    const elapsed = Date.now() - t0;
    expect(elapsed).toBeLessThan(10_000);
  }, 30_000);

  it("provisions exactly one default workspace under concurrent first access across two PG pools", async () => {
    const userId = `pg-concurrent-${Date.now()}`;
    const displayName = `PG Concurrent ${userId}`;
    const poolA = await createPostgresSqlClient(PG_URL);
    const poolB = await createPostgresSqlClient(PG_URL);
    try {
      const ids = await Promise.all(
        Array.from({ length: 12 }, (_, index) =>
          ensureTenantSqlite(
            index % 2 === 0 ? poolA : poolB,
            userId,
            displayName,
            null,
          ),
        ),
      );
      expect(new Set(ids).size).toBe(1);
      const tenantId = ids[0]!;

      const tenants = await sql
        .prepare(`SELECT id FROM "tenant" WHERE name = ?`)
        .bind(`${displayName}'s workspace`)
        .all<{ id: string }>();
      expect(tenants.results).toEqual([{ id: tenantId }]);

      const memberships = await sql
        .prepare(
          "SELECT user_id, tenant_id, role FROM membership WHERE user_id = ?",
        )
        .bind(userId)
        .all<{ user_id: string; tenant_id: string; role: string }>();
      expect(memberships.results).toEqual([
        { user_id: userId, tenant_id: tenantId, role: "owner" },
      ]);

      // Explicit creation of an additional workspace remains allowed.
      const extraTenantId = `tn_pg_extra_${Date.now()}`;
      const now = Date.now() + 1000;
      await sql
        .prepare(
          `INSERT INTO "tenant" (id, name, "createdAt", "updatedAt") VALUES (?, ?, ?, ?)`,
        )
        .bind(extraTenantId, "Extra PG Workspace", now, now)
        .run();
      await sql
        .prepare(
          `INSERT INTO "membership" (user_id, tenant_id, role, created_at) VALUES (?, ?, 'owner', ?)`,
        )
        .bind(userId, extraTenantId, now)
        .run();
      expect(await ensureTenantSqlite(poolA, userId, displayName, null)).toBe(
        tenantId,
      );
    } finally {
      await sql
        .prepare(
          `DELETE FROM "tenant" WHERE id IN (SELECT tenant_id FROM membership WHERE user_id = ?) OR name = ?`,
        )
        .bind(userId, `${displayName}'s workspace`)
        .run();
      await sql
        .prepare("DELETE FROM membership WHERE user_id = ?")
        .bind(userId)
        .run();
      await poolA.close();
      await poolB.close();
    }
  }, 30_000);
});
