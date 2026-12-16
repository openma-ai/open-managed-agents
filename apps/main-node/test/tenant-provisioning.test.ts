import { describe, expect, it } from "vitest";
import { ensureTenantSqlite } from "@open-managed-agents/control-plane-node";
import { applyTenantSchema } from "@open-managed-agents/schema";
import { createBetterSqlite3SqlClient } from "@open-managed-agents/sql-client";

describe("main-node tenant provisioning", () => {
  it("provisions a workspace against the canonical camelCase tenant schema", async () => {
    const sql = await createBetterSqlite3SqlClient(":memory:");
    await applyTenantSchema(sql);

    const tenantId = await ensureTenantSqlite(
      sql,
      "user_demo",
      "OpenMA Demo",
      "demo@openma.local",
    );

    expect(tenantId).toMatch(/^tn_[0-9a-f]{32}$/);
    expect(
      await sql
        .prepare(`SELECT name, createdAt, updatedAt FROM tenant WHERE id = ?`)
        .bind(tenantId)
        .first(),
    ).toMatchObject({
      name: "OpenMA Demo's workspace",
      createdAt: expect.any(Number),
      updatedAt: expect.any(Number),
    });
    expect(
      await sql
        .prepare(
          `SELECT user_id, tenant_id, role FROM membership WHERE tenant_id = ?`,
        )
        .bind(tenantId)
        .first(),
    ).toEqual({
      user_id: "user_demo",
      tenant_id: tenantId,
      role: "owner",
    });
  });
});

it("creates one tenant and one owner under concurrent first access", async () => {
  const sql = await createBetterSqlite3SqlClient(":memory:");
  await applyTenantSchema(sql);
  const ensure = () => ensureTenantSqlite(sql, "new-user", "Pat", null);
  const ids = await Promise.all(Array.from({ length: 8 }, ensure));
  expect(new Set(ids).size).toBe(1);
  expect((await sql.prepare("SELECT id FROM tenant").all()).results).toEqual([{ id: ids[0] }]);
  expect((await sql.prepare("SELECT user_id, tenant_id, role FROM membership").all()).results)
    .toEqual([{ user_id: "new-user", tenant_id: ids[0], role: "owner" }]);
  expect(await ensure()).toBe(ids[0]);
});

it("rolls back the tenant if adding its owner fails", async () => {
  const sql = await createBetterSqlite3SqlClient(":memory:");
  await applyTenantSchema(sql);
  await sql.exec(`CREATE TRIGGER fail_owner BEFORE INSERT ON membership
    BEGIN SELECT RAISE(ABORT, 'owner rejected'); END`);
  await expect(ensureTenantSqlite(sql, "new-user", "Pat", null)).rejects.toThrow(/owner rejected/);
  expect((await sql.prepare("SELECT id FROM tenant").all()).results).toEqual([]);
});

it("keeps the earliest membership, including a workspace the user joined", async () => {
  const sql = await createBetterSqlite3SqlClient(":memory:");
  await applyTenantSchema(sql);
  const a = await ensureTenantSqlite(sql, "alice", null, null);
  const b = await ensureTenantSqlite(sql, "bob", null, null);
  expect(a).not.toBe(b);
  for (const [index, id] of [a, b].entries()) {
    await sql.prepare("INSERT INTO membership (user_id, tenant_id, role, created_at) VALUES (?, ?, ?, ?)")
      .bind("member", id, "member", index).run();
  }
  expect(await ensureTenantSqlite(sql, "member", null, null)).toBe(a);
  expect((await sql.prepare("SELECT id FROM tenant").all()).results).toHaveLength(2);
});
