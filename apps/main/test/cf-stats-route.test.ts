import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import type { SqlClient } from "@open-managed-agents/sql-client";
import statsRoutes from "../src/routes/stats";

describe("CF /v1/oma/stats", () => {
  it("counts active managed_* SQL rows instead of legacy sessions/environments/vaults/KV stores", async () => {
    const queries: Array<{ query: string; params: unknown[] }> = [];
    const tenantSql = {
      prepare(query: string) {
        return {
          bind(...params: unknown[]) {
            queries.push({ query, params });
            return {
              async first<T>() {
                if (query.includes("managed_sessions")) return { count: 4 } as T;
                if (query.includes("managed_environments")) return { count: 2 } as T;
                if (query.includes("managed_vaults")) return { count: 3 } as T;
                if (query.includes("managed_skills")) return { count: 5 } as T;
                return { count: 0 } as T;
              },
            };
          },
        };
      },
    } as unknown as SqlClient;

    const legacySessionCount = vi.fn();
    const legacyEnvironmentCount = vi.fn();
    const legacyVaultCount = vi.fn();
    const legacyKvList = vi.fn();
    const services = {
      agents: { countCurrent: vi.fn(async () => 7) },
      sessions: { count: legacySessionCount },
      environments: { count: legacyEnvironmentCount },
      vaults: { count: legacyVaultCount },
      modelCards: {
        list: vi.fn(async () => [
          { id: "mc_1", archived_at: null },
          { id: "mc_2", archived_at: "2026-01-01T00:00:00Z" },
        ]),
      },
      kv: {
        get: vi.fn(async (key: string) =>
          key === "t:ws_stats:apikeys" ? JSON.stringify([{ id: "k1" }, { id: "k2" }]) : null,
        ),
        list: legacyKvList,
      },
    };

    const app = new Hono<{
      Variables: { tenant_id: string; services: typeof services; tenantSql: SqlClient };
    }>();
    app.use("*", async (c, next) => {
      c.set("tenant_id", "ws_stats");
      c.set("services", services);
      c.set("tenantSql", tenantSql);
      await next();
    });
    app.route("/", statsRoutes);

    const res = await app.request("/");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      agents: 7,
      sessions: 4,
      environments: 2,
      vaults: 3,
      skills: 5,
      model_cards: 1,
      api_keys: 2,
    });

    expect(queries).toEqual([
      {
        query: "SELECT COUNT(*) AS count FROM managed_sessions WHERE workspace_id = ? AND archived_at IS NULL",
        params: ["ws_stats"],
      },
      {
        query: "SELECT COUNT(*) AS count FROM managed_environments WHERE workspace_id = ? AND archived_at IS NULL",
        params: ["ws_stats"],
      },
      {
        query: "SELECT COUNT(*) AS count FROM managed_vaults WHERE workspace_id = ? AND archived_at IS NULL",
        params: ["ws_stats"],
      },
      {
        query: "SELECT COUNT(*) AS count FROM managed_skills WHERE workspace_id = ?",
        params: ["ws_stats"],
      },
    ]);
    expect(legacySessionCount).not.toHaveBeenCalled();
    expect(legacyEnvironmentCount).not.toHaveBeenCalled();
    expect(legacyVaultCount).not.toHaveBeenCalled();
    expect(legacyKvList).not.toHaveBeenCalled();
  });

  it("returns 0 safely when a canonical table is not yet initialized", async () => {
    const tenantSql = {
      prepare(query: string) {
        return {
          bind() {
            return {
              async first() {
                if (query.includes("managed_skills")) {
                  throw new Error("D1_ERROR: no such table: managed_skills: SQLITE_ERROR");
                }
                return { count: 1 };
              },
            };
          },
        };
      },
    } as unknown as SqlClient;

    const services = {
      agents: { countCurrent: vi.fn(async () => 1) },
      modelCards: { list: vi.fn(async () => []) },
      kv: { get: vi.fn(async () => null) },
    };

    const app = new Hono<{
      Variables: { tenant_id: string; services: typeof services; tenantSql: SqlClient };
    }>();
    app.use("*", async (c, next) => {
      c.set("tenant_id", "ws_empty");
      c.set("services", services);
      c.set("tenantSql", tenantSql);
      await next();
    });
    app.route("/", statsRoutes);

    const res = await app.request("/");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      agents: 1,
      sessions: 1,
      environments: 1,
      vaults: 1,
      skills: 0,
      model_cards: 0,
      api_keys: 0,
    });
  });
});
