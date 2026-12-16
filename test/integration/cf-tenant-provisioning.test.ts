import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import type { Env } from "../../packages/shared/src/env";
import {
  ensureTenant,
  listMemberships,
} from "../../apps/main/src/auth-config";

const cfEnv = () => env as unknown as Env;

async function insertUser(userId: string, name = "Pat") {
  const now = Math.floor(Date.now() / 1000);
  await env.MAIN_DB.prepare(
    `INSERT INTO "user" (id, name, email, emailVerified, tenantId, role, createdAt, updatedAt)
     VALUES (?, ?, ?, 0, NULL, 'member', ?, ?)`,
  )
    .bind(userId, name, `${userId}@example.test`, now, now)
    .run();
}

beforeAll(async () => {
  // Boot the worker once so production D1 migrations apply cleanly.
  await exports.default.fetch(new Request("http://localhost/health"));
});

describe("CF D1 tenant provisioning", () => {
  it("provisions just one workspace under concurrent first access in single-D1 mode", async () => {
    const serialUser = `cf-serial-${crypto.randomUUID()}`;
    const parallelUser = `cf-parallel-${crypto.randomUUID()}`;
    await insertUser(serialUser, "Serial");
    await insertUser(parallelUser, "Parallel");

    const ownerCount = async (userId: string) =>
      (
        await env.MAIN_DB.prepare(
          "SELECT count(*) AS n FROM membership WHERE user_id = ? AND role = 'owner'",
        )
          .bind(userId)
          .first<{ n: number }>()
      )!.n;

    const s1 = await ensureTenant(cfEnv(), serialUser, "Serial", null);
    const s2 = await ensureTenant(cfEnv(), serialUser, "Serial", null);
    expect(s2).toBe(s1);

    const parallelIds = await Promise.all(
      Array.from({ length: 8 }, () =>
        ensureTenant(cfEnv(), parallelUser, "Parallel", null),
      ),
    );
    expect(new Set(parallelIds).size).toBe(1);
    const parallelId = parallelIds[0]!;

    expect([await ownerCount(serialUser), await ownerCount(parallelUser)]).toEqual([
      1,
      1,
    ]);

    const userRow = await env.MAIN_DB.prepare(
      `SELECT tenantId, role FROM "user" WHERE id = ?`,
    )
      .bind(parallelUser)
      .first<{ tenantId: string | null; role: string }>();
    expect(userRow).toEqual({ tenantId: parallelId, role: "owner" });

    const memberships = await listMemberships(env.MAIN_DB, parallelUser);
    expect(memberships).toHaveLength(1);
    expect(memberships[0]).toMatchObject({
      id: parallelId,
      name: "Parallel's workspace",
      role: "owner",
    });

    const shardRows = await env.MAIN_DB.prepare(
      "SELECT tenant_id, binding_name FROM tenant_shard WHERE tenant_id = ?",
    )
      .bind(parallelId)
      .all<{ tenant_id: string; binding_name: string }>();
    expect(shardRows.results).toEqual([
      { tenant_id: parallelId, binding_name: "MAIN_DB" },
    ]);
  });

  it("provisions one workspace and increments shard_pool once under multi-shard concurrency", async () => {
    const userId = `cf-sharded-${crypto.randomUUID()}`;
    await insertUser(userId, "Sharded");

    const bindingName = `AUTH_DB_TEST_${crypto.randomUUID().slice(0, 8)}`;
    // Ensure a unique lowest-count open shard is picked deterministically.
    await env.MAIN_DB.prepare(
      `INSERT INTO shard_pool (binding_name, status, tenant_count, size_bytes)
       VALUES (?, 'open', -1000, 0)`,
    )
      .bind(bindingName)
      .run();

    const multiShardEnv = {
      ...cfEnv(),
      AUTH_DB_01: env.MAIN_DB,
      ROUTER_DB: env.MAIN_DB,
    } as unknown as Env;

    const beforeTenants = (
      await env.MAIN_DB.prepare("SELECT count(*) AS n FROM tenant").first<{
        n: number;
      }>()
    )!.n;

    try {
      const ids = await Promise.all(
        Array.from({ length: 6 }, () =>
          ensureTenant(multiShardEnv, userId, "Sharded", null),
        ),
      );
      expect(new Set(ids).size).toBe(1);
      const tenantId = ids[0]!;

      const afterTenants = (
        await env.MAIN_DB.prepare("SELECT count(*) AS n FROM tenant").first<{
          n: number;
        }>()
      )!.n;
      expect(afterTenants - beforeTenants).toBe(1);

      const memberships = await env.MAIN_DB.prepare(
        "SELECT tenant_id, role FROM membership WHERE user_id = ?",
      )
        .bind(userId)
        .all<{ tenant_id: string; role: string }>();
      expect(memberships.results).toEqual([
        { tenant_id: tenantId, role: "owner" },
      ]);

      const shard = await env.MAIN_DB.prepare(
        "SELECT binding_name FROM tenant_shard WHERE tenant_id = ?",
      )
        .bind(tenantId)
        .first<{ binding_name: string }>();
      expect(shard).toEqual({ binding_name: bindingName });

      const poolRow = await env.MAIN_DB.prepare(
        "SELECT tenant_count FROM shard_pool WHERE binding_name = ?",
      )
        .bind(bindingName)
        .first<{ tenant_count: number }>();
      expect(poolRow?.tenant_count).toBe(-999);
    } finally {
      await env.MAIN_DB.prepare(
        "DELETE FROM shard_pool WHERE binding_name = ?",
      )
        .bind(bindingName)
        .run();
    }
  });

  it("rolls back tenant and shard rows when membership insert fails", async () => {
    const userId = `cf-rollback-${crypto.randomUUID()}`;
    await insertUser(userId, "Rollback");
    const beforeTenants = (
      await env.MAIN_DB.prepare("SELECT count(*) AS n FROM tenant").first<{
        n: number;
      }>()
    )!.n;
    const beforeShards = (
      await env.MAIN_DB.prepare("SELECT count(*) AS n FROM tenant_shard").first<{
        n: number;
      }>()
    )!.n;

    await env.MAIN_DB.prepare(
      `CREATE TRIGGER fail_cf_membership BEFORE INSERT ON membership
       WHEN NEW.user_id = '${userId}'
       BEGIN SELECT RAISE(ABORT, 'cf membership rejected'); END`,
    ).run();
    try {
      await expect(
        ensureTenant(cfEnv(), userId, "Rollback", null),
      ).rejects.toThrow(/cf membership rejected/);

      expect(
        (
          await env.MAIN_DB.prepare("SELECT count(*) AS n FROM tenant").first<{
            n: number;
          }>()
        )!.n,
      ).toBe(beforeTenants);
      expect(
        (
          await env.MAIN_DB.prepare(
            "SELECT count(*) AS n FROM tenant_shard",
          ).first<{ n: number }>()
        )!.n,
      ).toBe(beforeShards);
      expect(
        await env.MAIN_DB.prepare(
          `SELECT tenantId FROM "user" WHERE id = ?`,
        )
          .bind(userId)
          .first<{ tenantId: string | null }>(),
      ).toEqual({ tenantId: null });
    } finally {
      await env.MAIN_DB.prepare(
        "DROP TRIGGER IF EXISTS fail_cf_membership",
      ).run();
    }
  });

  it("binds existing membership without minting a duplicate and allows creating extra workspaces", async () => {
    const ownerUser = `cf-owner-${crypto.randomUUID()}`;
    const invitedUser = `cf-invited-${crypto.randomUUID()}`;
    await insertUser(ownerUser, "Owner");
    await insertUser(invitedUser, "Invited");

    const ownerTenant = await ensureTenant(cfEnv(), ownerUser, "Owner", null);
    const now = Math.floor(Date.now() / 1000);

    // Invited user joins owner's workspace before their first ensureTenant call.
    await env.MAIN_DB.prepare(
      "INSERT INTO membership (user_id, tenant_id, role, created_at) VALUES (?, ?, 'member', ?)",
    )
      .bind(invitedUser, ownerTenant, now)
      .run();

    const resolved = await ensureTenant(cfEnv(), invitedUser, "Invited", null);
    expect(resolved).toBe(ownerTenant);
    expect(
      await env.MAIN_DB.prepare(
        `SELECT tenantId, role FROM "user" WHERE id = ?`,
      )
        .bind(invitedUser)
        .first<{ tenantId: string | null; role: string }>(),
    ).toEqual({ tenantId: ownerTenant, role: "member" });
    expect(await listMemberships(env.MAIN_DB, invitedUser)).toHaveLength(1);

    // Owner explicitly creates an additional workspace later.
    const secondTenant = `tn_extra_${crypto.randomUUID().slice(0, 12)}`;
    await env.MAIN_DB.batch([
      env.MAIN_DB.prepare(
        "INSERT INTO tenant (id, name, createdAt, updatedAt) VALUES (?, ?, ?, ?)",
      ).bind(secondTenant, "Second Workspace", now + 1, now + 1),
      env.MAIN_DB.prepare(
        "INSERT INTO membership (user_id, tenant_id, role, created_at) VALUES (?, ?, 'owner', ?)",
      ).bind(ownerUser, secondTenant, now + 1),
    ]);

    expect(await ensureTenant(cfEnv(), ownerUser, "Owner", null)).toBe(
      ownerTenant,
    );
    const ownerMemberships = await listMemberships(env.MAIN_DB, ownerUser);
    expect(ownerMemberships.map((m) => m.id)).toEqual([
      ownerTenant,
      secondTenant,
    ]);
  });
});
