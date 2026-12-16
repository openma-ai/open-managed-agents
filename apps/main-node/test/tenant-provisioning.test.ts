import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ensureTenantSqlite } from "@open-managed-agents/control-plane-node";
import { applyTenantSchema } from "@open-managed-agents/schema";
import {
  createBetterSqlite3SqlClient,
  Mysql2SqlClient,
} from "@open-managed-agents/sql-client";
import { PostgresSqlClient } from "@open-managed-agents/sql-client/adapters/postgres";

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

  it("provisions just one workspace under concurrent first access", async () => {
    const db = await createBetterSqlite3SqlClient(":memory:");
    await applyTenantSchema(db);
    const ensure = (id: string) => ensureTenantSqlite(db, id, "Pat", null);
    const count = async (id: string) =>
      (
        await db
          .prepare(
            "SELECT count(*) AS n FROM membership WHERE user_id = ? AND role = 'owner'",
          )
          .bind(id)
          .first<{ n: number }>()
      )!.n;

    const serialFirst = await ensure("serial");
    const serialSecond = await ensure("serial");
    expect(serialSecond).toBe(serialFirst);

    const [parallelFirst, parallelSecond] = await Promise.all([
      ensure("parallel"),
      ensure("parallel"),
    ]);
    expect(parallelSecond).toBe(parallelFirst);

    const counts = [await count("serial"), await count("parallel")];
    expect(counts).toEqual([1, 1]);
    expect(
      (await db.prepare("SELECT id FROM tenant ORDER BY id").all()).results,
    ).toHaveLength(2);
  });

  it("creates one tenant and one owner across many concurrent callers", async () => {
    const sql = await createBetterSqlite3SqlClient(":memory:");
    await applyTenantSchema(sql);

    const ids = await Promise.all(
      Array.from({ length: 8 }, () =>
        ensureTenantSqlite(sql, "burst-user", "Burst", null),
      ),
    );
    expect(new Set(ids).size).toBe(1);
    expect((await sql.prepare("SELECT id FROM tenant").all()).results).toEqual([
      { id: ids[0] },
    ]);
    expect(
      (
        await sql
          .prepare("SELECT user_id, tenant_id, role FROM membership")
          .all()
      ).results,
    ).toEqual([{ user_id: "burst-user", tenant_id: ids[0], role: "owner" }]);
    expect(await ensureTenantSqlite(sql, "burst-user", "Burst", null)).toBe(
      ids[0],
    );
  });

  it("provisions one workspace across separate SQLite connections to the same file", async () => {
    const dir = await mkdtemp(join(tmpdir(), "oma-tenant-prov-"));
    try {
      const dbPath = join(dir, "main.db");
      const connA = await createBetterSqlite3SqlClient(dbPath);
      const connB = await createBetterSqlite3SqlClient(dbPath);
      await connA.exec("PRAGMA journal_mode = WAL");
      await applyTenantSchema(connA);

      const ids = await Promise.all([
        ensureTenantSqlite(connA, "shared-file-user", "Shared", null),
        ensureTenantSqlite(connB, "shared-file-user", "Shared", null),
        ensureTenantSqlite(connA, "shared-file-user", "Shared", null),
        ensureTenantSqlite(connB, "shared-file-user", "Shared", null),
      ]);

      expect(new Set(ids).size).toBe(1);
      expect(
        (await connA.prepare("SELECT id FROM tenant").all()).results,
      ).toEqual([{ id: ids[0] }]);
      expect(
        (
          await connB
            .prepare("SELECT user_id, tenant_id, role FROM membership")
            .all()
        ).results,
      ).toEqual([
        { user_id: "shared-file-user", tenant_id: ids[0], role: "owner" },
      ]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("rolls back the tenant if adding its owner membership fails", async () => {
    const sql = await createBetterSqlite3SqlClient(":memory:");
    await applyTenantSchema(sql);
    await sql.exec(`CREATE TRIGGER fail_owner BEFORE INSERT ON membership
      BEGIN SELECT RAISE(ABORT, 'owner rejected'); END`);

    await expect(
      ensureTenantSqlite(sql, "new-user", "Pat", null),
    ).rejects.toThrow(/owner rejected/);
    expect((await sql.prepare("SELECT id FROM tenant").all()).results).toEqual(
      [],
    );
  });

  it("preserves explicit multi-workspace creation, joining, and earliest-workspace selection", async () => {
    const sql = await createBetterSqlite3SqlClient(":memory:");
    await applyTenantSchema(sql);

    const aliceDefault = await ensureTenantSqlite(sql, "alice", "Alice", null);
    const bobDefault = await ensureTenantSqlite(sql, "bob", "Bob", null);
    expect(aliceDefault).not.toBe(bobDefault);

    // Alice explicitly creates a second workspace she owns.
    const extraTenantId = "tn_alice_second_workspace";
    const later = Date.now() + 1000;
    await sql
      .prepare(
        `INSERT INTO "tenant" (id, name, "createdAt", "updatedAt") VALUES (?, ?, ?, ?)`,
      )
      .bind(extraTenantId, "Team Workspace", later, later)
      .run();
    await sql
      .prepare(
        `INSERT INTO "membership" (user_id, tenant_id, role, created_at) VALUES (?, ?, 'owner', ?)`,
      )
      .bind("alice", extraTenantId, later)
      .run();
    // Alice also joins Bob's workspace as a member.
    await sql
      .prepare(
        `INSERT INTO "membership" (user_id, tenant_id, role, created_at) VALUES (?, ?, 'member', ?)`,
      )
      .bind("alice", bobDefault, later + 1)
      .run();

    // Subsequent ensure calls keep Alice's earliest workspace and all 3 memberships intact.
    expect(await ensureTenantSqlite(sql, "alice", "Alice", null)).toBe(
      aliceDefault,
    );
    expect(
      (
        await sql
          .prepare(
            "SELECT tenant_id, role FROM membership WHERE user_id = ? ORDER BY created_at ASC, tenant_id ASC",
          )
          .bind("alice")
          .all()
      ).results,
    ).toEqual([
      { tenant_id: aliceDefault, role: "owner" },
      { tenant_id: extraTenantId, role: "owner" },
      { tenant_id: bobDefault, role: "member" },
    ]);

    // A user who already joined workspaces before first ensure keeps the earliest membership.
    for (const [index, id] of [aliceDefault, bobDefault].entries()) {
      await sql
        .prepare(
          "INSERT INTO membership (user_id, tenant_id, role, created_at) VALUES (?, ?, ?, ?)",
        )
        .bind("invited-member", id, "member", index + 1)
        .run();
    }
    expect(await ensureTenantSqlite(sql, "invited-member", null, null)).toBe(
      aliceDefault,
    );
    expect((await sql.prepare("SELECT id FROM tenant").all()).results).toHaveLength(
      3,
    );
  });

  it("serializes PostgreSQL first-time provisioning via per-user advisory xact lock", async () => {
    const tenants: Array<{ id: string; name: string }> = [];
    const memberships: Array<{
      user_id: string;
      tenant_id: string;
      role: string;
      created_at: number;
    }> = [];
    const lockKeys: string[] = [];
    const locks = new Map<string, Promise<void>>();

    const runQuery = (
      text: string,
      params: unknown[],
      pendingTenants?: typeof tenants,
      pendingMemberships?: typeof memberships,
    ) => {
      if (text.startsWith("SELECT tenant_id FROM membership")) {
        const userId = String(params[0]);
        const rows = [...memberships, ...(pendingMemberships ?? [])]
          .filter((row) => row.user_id === userId)
          .sort(
            (a, b) =>
              a.created_at - b.created_at ||
              a.tenant_id.localeCompare(b.tenant_id),
          );
        return rows.length > 0 ? [{ tenant_id: rows[0]!.tenant_id }] : [];
      }
      if (text.startsWith('INSERT INTO "tenant"')) {
        (pendingTenants ?? tenants).push({
          id: String(params[0]),
          name: String(params[1]),
        });
        return Object.assign([], { count: 1 });
      }
      if (text.startsWith('INSERT INTO "membership"')) {
        (pendingMemberships ?? memberships).push({
          user_id: String(params[0]),
          tenant_id: String(params[1]),
          role: "owner",
          created_at: Number(params[2]),
        });
        return Object.assign([], { count: 1 });
      }
      return [];
    };

    const pgClient = new PostgresSqlClient({
      unsafe: async (text, params = []) => {
        await Promise.resolve();
        return runQuery(text, params);
      },
      begin: async (body) => {
        const pendingTenants: typeof tenants = [];
        const pendingMemberships: typeof memberships = [];
        let releaseLock: (() => void) | undefined;
        try {
          const result = await body({
            unsafe: async (text, params = []) => {
              if (text.startsWith("SELECT pg_advisory_xact_lock")) {
                const key = String(params[0]);
                lockKeys.push(key);
                const prev = locks.get(key) ?? Promise.resolve();
                let nextResolve!: () => void;
                const current = new Promise<void>((r) => {
                  nextResolve = r;
                });
                const chained = prev.then(() => current);
                locks.set(key, chained);
                await prev;
                releaseLock = nextResolve;
                return [];
              }
              return runQuery(text, params, pendingTenants, pendingMemberships);
            },
            begin: async () => {
              throw new Error("nested begin");
            },
          });
          tenants.push(...pendingTenants);
          memberships.push(...pendingMemberships);
          return result;
        } finally {
          releaseLock?.();
        }
      },
    });

    const ids = await Promise.all(
      Array.from({ length: 6 }, () =>
        ensureTenantSqlite(pgClient, "pg-user", "PG User", null),
      ),
    );
    expect(new Set(ids).size).toBe(1);
    expect(tenants).toHaveLength(1);
    expect(memberships).toEqual([
      expect.objectContaining({
        user_id: "pg-user",
        tenant_id: ids[0],
        role: "owner",
      }),
    ]);
    expect(lockKeys.length).toBeGreaterThanOrEqual(2);
    for (const key of lockKeys) {
      expect(key).toMatch(/^[0-9a-f]{64}$/);
    }
    expect(new Set(lockKeys).size).toBe(1);

    // Fast path after provisioning skips the advisory lock completely.
    const lockCountBefore = lockKeys.length;
    expect(await ensureTenantSqlite(pgClient, "pg-user", "PG User", null)).toBe(
      ids[0],
    );
    expect(lockKeys.length).toBe(lockCountBefore);
  });

  it("serializes MySQL first-time provisioning via per-user GET_LOCK released after COMMIT", async () => {
    const tenants: Array<{ id: string; name: string }> = [];
    const memberships: Array<{
      user_id: string;
      tenant_id: string;
      role: string;
      created_at: number;
    }> = [];
    const lockKeys: string[] = [];
    const locks = new Map<string, Promise<void>>();

    const executeSql = (
      text: string,
      params: unknown[],
      pendingTenants?: typeof tenants,
      pendingMemberships?: typeof memberships,
    ) => {
      if (text.startsWith("SELECT tenant_id FROM membership")) {
        const userId = String(params[0]);
        const rows = [...memberships, ...(pendingMemberships ?? [])]
          .filter((row) => row.user_id === userId)
          .sort(
            (a, b) =>
              a.created_at - b.created_at ||
              a.tenant_id.localeCompare(b.tenant_id),
          );
        return [
          rows.length > 0 ? [{ tenant_id: rows[0]!.tenant_id }] : [],
          [],
        ] as const;
      }
      if (text.startsWith("INSERT INTO `tenant`")) {
        (pendingTenants ?? tenants).push({
          id: String(params[0]),
          name: String(params[1]),
        });
        return [{ affectedRows: 1 }, []] as const;
      }
      if (text.startsWith("INSERT INTO `membership`")) {
        (pendingMemberships ?? memberships).push({
          user_id: String(params[0]),
          tenant_id: String(params[1]),
          role: "owner",
          created_at: Number(params[2]),
        });
        return [{ affectedRows: 1 }, []] as const;
      }
      return [[], []] as const;
    };

    const mysqlClient = new Mysql2SqlClient({
      execute: async (text: string, params: unknown[] = []) => {
        await Promise.resolve();
        return executeSql(text, params);
      },
      getConnection: async () => {
        const pendingTenants: typeof tenants = [];
        const pendingMemberships: typeof memberships = [];
        let releaseLock: (() => void) | undefined;
        return {
          beginTransaction: async () => {},
          commit: async () => {
            tenants.push(...pendingTenants);
            memberships.push(...pendingMemberships);
          },
          rollback: async () => {
            pendingTenants.length = 0;
            pendingMemberships.length = 0;
          },
          release: () => {},
          execute: async (text: string, params: unknown[] = []) => {
            if (text.startsWith("SELECT GET_LOCK")) {
              const key = String(params[0]);
              lockKeys.push(key);
              const prev = locks.get(key) ?? Promise.resolve();
              let nextResolve!: () => void;
              const current = new Promise<void>((r) => {
                nextResolve = r;
              });
              locks.set(key, prev.then(() => current));
              await prev;
              releaseLock = nextResolve;
              return [[{ acquired: 1 }], []];
            }
            if (text.startsWith("SELECT RELEASE_LOCK")) {
              releaseLock?.();
              releaseLock = undefined;
              return [[{ released: 1 }], []];
            }
            return executeSql(text, params, pendingTenants, pendingMemberships);
          },
        };
      },
    } as never);

    const ids = await Promise.all(
      Array.from({ length: 6 }, () =>
        ensureTenantSqlite(mysqlClient, "mysql-user", "MySQL User", null),
      ),
    );
    expect(new Set(ids).size).toBe(1);
    expect(tenants).toHaveLength(1);
    expect(memberships).toEqual([
      expect.objectContaining({
        user_id: "mysql-user",
        tenant_id: ids[0],
        role: "owner",
      }),
    ]);
    expect(lockKeys.length).toBeGreaterThanOrEqual(2);
    for (const key of lockKeys) {
      expect(key).toMatch(/^[0-9a-f]{64}$/);
    }
    expect(new Set(lockKeys).size).toBe(1);
  });
});
