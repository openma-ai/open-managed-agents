import { describe, expect, it, vi } from "vitest";
import { createBetterSqlite3SqlClient } from "@open-managed-agents/sql-client/adapters/better-sqlite3";
import { SQL_CLIENT_BRAND, type SqlClient, type SqlStatement } from "@open-managed-agents/sql-client";
import { StoreBackedSessionWakeupScheduler } from "@open-managed-agents/session-wakeup/store-scheduler";
import {
  SESSION_WAKEUP_TABLE,
  sessionWakeupSchemaSql,
  SqlSessionWakeupStore,
} from "../src/session-wakeup-sql";

describe("SqlSessionWakeupStore & StoreBackedSessionWakeupScheduler", () => {
  it("generates dialect-compatible DDL across sqlite, postgres, and mysql", () => {
    expect(sessionWakeupSchemaSql("postgres").join("\n")).toContain(
      `CREATE TABLE IF NOT EXISTS ${SESSION_WAKEUP_TABLE}`,
    );
    expect(sessionWakeupSchemaSql("mysql").join("\n")).toContain("VARCHAR(255)");
    expect(sessionWakeupSchemaSql("sqlite").join("\n")).toContain("CREATE INDEX IF NOT EXISTS");
  });

  it("enforces capacity caps, cancels, fires due one-shot wakeups, and advances cron wakeups", async () => {
    const sql = await createBetterSqlite3SqlClient(":memory:");
    try {
      let nowMs = 10_000;
      const store = new SqlSessionWakeupStore(sql, "sqlite");
      const scheduler = new StoreBackedSessionWakeupScheduler({
        store,
        nowMs: () => nowMs,
        nextCronFireAtMs: (_cron, afterMs) => afterMs + 60_000,
      });

      const w1 = await scheduler.schedule({
        wakeup: {
          workspaceId: "ws_1",
          sessionId: "sess_w",
          kind: "one_shot",
          fireAt: new Date(15_000).toISOString(),
          prompt: "ping 1",
          scheduledAt: new Date(nowMs).toISOString(),
          causalEventId: "evt_1",
        },
        maxPending: 2,
      });
      expect(w1.type).toBe("scheduled");

      const w2 = await scheduler.schedule({
        wakeup: {
          workspaceId: "ws_1",
          sessionId: "sess_w",
          kind: "cron",
          cron: "* * * * *",
          prompt: "cron ping",
          scheduledAt: new Date(nowMs).toISOString(),
          causalEventId: "evt_2",
        },
        maxPending: 2,
      });
      expect(w2.type).toBe("scheduled");

      const capReached = await scheduler.schedule({
        wakeup: {
          workspaceId: "ws_1",
          sessionId: "sess_w",
          kind: "one_shot",
          fireAt: new Date(20_000).toISOString(),
          prompt: "overflow",
          scheduledAt: new Date(nowMs).toISOString(),
          causalEventId: "evt_3",
        },
        maxPending: 2,
      });
      expect(capReached).toEqual({ type: "capacity_reached", pending: 2 });

      nowMs = 80_000;
      const firedPrompts: string[] = [];
      const drain = await scheduler.drainDueWakeups({
        application: {
          schedule: async () => ({ type: "not_found" }),
          cancel: async () => ({ type: "not_found" }),
          list: async () => ({ type: "not_found" }),
          fire: vi.fn(async (input) => {
            firedPrompts.push(input.wakeup.prompt);
            return { type: "delivered" as const };
          }),
        },
      });
      expect(drain).toEqual({ fired: 2, remaining: 0 });
      expect(firedPrompts).toEqual(["ping 1", "cron ping"]);

      const remaining = await scheduler.list({ workspaceId: "ws_1", sessionId: "sess_w" });
      expect(remaining).toHaveLength(1);
      expect(remaining[0]!.kind).toBe("cron");

      const cancelled = await scheduler.cancel({
        workspaceId: "ws_1",
        sessionId: "sess_w",
        wakeupId: remaining[0]!.id,
      });
      expect(cancelled).toEqual({ type: "cancelled" });
      expect(await scheduler.list({ workspaceId: "ws_1", sessionId: "sess_w" })).toEqual([]);
    } finally {
      const closeable = sql as { close?: () => Promise<void> };
      await closeable.close?.();
    }
  });

  it("leases due wakeups so concurrent pollers fire a due one-shot wakeup at most once", async () => {
    const sql = await createBetterSqlite3SqlClient(":memory:");
    try {
      let nowMs = 10_000;
      const store = new SqlSessionWakeupStore(sql, "sqlite");
      const scheduler = new StoreBackedSessionWakeupScheduler({
        store,
        nowMs: () => nowMs,
      });

      const scheduled = await scheduler.schedule({
        wakeup: {
          workspaceId: "ws_1",
          sessionId: "sess_conc",
          kind: "one_shot",
          fireAt: new Date(15_000).toISOString(),
          prompt: "fire once",
          scheduledAt: new Date(nowMs).toISOString(),
          causalEventId: "evt_conc",
        },
        maxPending: 5,
      });
      expect(scheduled.type).toBe("scheduled");

      nowMs = 20_000;
      let fireCalls = 0;
      let releaseFirst!: () => void;
      const firstStarted = new Promise<void>((resolve) => {
        releaseFirst = resolve;
      });
      const fireFn = vi.fn(async () => {
        fireCalls += 1;
        await new Promise((r) => setTimeout(r, 25));
        releaseFirst();
        return { type: "delivered" as const };
      });
      const app = {
        schedule: async () => ({ type: "not_found" as const }),
        cancel: async () => ({ type: "not_found" as const }),
        list: async () => ({ type: "not_found" as const }),
        fire: fireFn,
      };

      const p1 = scheduler.drainDueWakeups({ application: app, leaseTtlMs: 30_000 });
      const p2 = scheduler.drainDueWakeups({ application: app, leaseTtlMs: 30_000 });
      const [r1, r2] = await Promise.all([p1, p2]);
      await firstStarted;

      expect(r1.fired + r2.fired).toBe(1);
      expect(fireCalls).toBe(1);
      expect(await scheduler.list({ workspaceId: "ws_1", sessionId: "sess_conc" })).toEqual([]);
    } finally {
      const closeable = sql as { close?: () => Promise<void> };
      await closeable.close?.();
    }
  });

  it("holds crash lease within leaseTtlMs and reclaims after expiry", async () => {
    const sql = await createBetterSqlite3SqlClient(":memory:");
    try {
      let nowMs = 10_000;
      const store = new SqlSessionWakeupStore(sql, "sqlite");
      const scheduler = new StoreBackedSessionWakeupScheduler({
        store,
        nowMs: () => nowMs,
      });

      await scheduler.schedule({
        wakeup: {
          workspaceId: "ws_1",
          sessionId: "sess_lease",
          kind: "one_shot",
          fireAt: new Date(15_000).toISOString(),
          prompt: "recover me",
          scheduledAt: new Date(nowMs).toISOString(),
          causalEventId: "evt_lease",
        },
        maxPending: 5,
      });

      nowMs = 20_000;
      let shouldThrow = true;
      let attempts = 0;
      const app = {
        schedule: async () => ({ type: "not_found" as const }),
        cancel: async () => ({ type: "not_found" as const }),
        list: async () => ({ type: "not_found" as const }),
        fire: vi.fn(async () => {
          attempts += 1;
          if (shouldThrow) {
            shouldThrow = false;
            throw new Error("worker crashed mid-fire");
          }
          return { type: "delivered" as const };
        }),
      };

      await expect(scheduler.drainDueWakeups({ application: app, leaseTtlMs: 30_000 })).rejects.toThrow(
        "worker crashed mid-fire",
      );
      expect(attempts).toBe(1);

      // Within leaseTtlMs (20_000 + 10_000 < 50_000): another poller must NOT re-fire.
      nowMs = 30_000;
      const midLease = await scheduler.drainDueWakeups({ application: app, leaseTtlMs: 30_000 });
      expect(midLease).toEqual({ fired: 0, remaining: 0 });
      expect(attempts).toBe(1);

      // Past lease expiry (51_000 > 50_000): reclaimed and fired once.
      nowMs = 51_000;
      const afterExpiry = await scheduler.drainDueWakeups({ application: app, leaseTtlMs: 30_000 });
      expect(afterExpiry).toEqual({ fired: 1, remaining: 0 });
      expect(attempts).toBe(2);
    } finally {
      const closeable = sql as { close?: () => Promise<void> };
      await closeable.close?.();
    }
  });

  it("skips CREATE TABLE / CREATE INDEX DDL when read-only schema probe succeeds", async () => {
    const executed: string[] = [];
    const bindStmt = (sqlText: string): SqlStatement => ({
      bind: () => bindStmt(sqlText),
      run: async () => {
        executed.push(sqlText);
        return { results: [], meta: { changes: 0 }, success: true };
      },
      first: async <T = unknown>() => {
        executed.push(sqlText);
        return null as T | null;
      },
      all: async <T = unknown>() => {
        executed.push(sqlText);
        return { results: [] as T[], meta: { changes: 0 } };
      },
    });
    const spySql: SqlClient = {
      [SQL_CLIENT_BRAND]: true,
      prepare: (sqlText) => bindStmt(sqlText),
      batch: async () => [],
      exec: async () => undefined,
    };

    const store = new SqlSessionWakeupStore(spySql, "postgres");
    await store.list({ workspaceId: "ws_1", sessionId: "sess_migrated" });

    expect(
      executed.some((s) => s.includes(`SELECT claim_expires_at_ms FROM ${SESSION_WAKEUP_TABLE} LIMIT 0`)),
    ).toBe(true);
    expect(executed.some((s) => s.startsWith("CREATE TABLE") || s.startsWith("CREATE INDEX"))).toBe(false);
  });

  it("enforces atomic capacity caps under concurrent schedule() calls", async () => {
    const sql = await createBetterSqlite3SqlClient(":memory:");
    try {
      const store = new SqlSessionWakeupStore(sql, "sqlite");
      const scheduler = new StoreBackedSessionWakeupScheduler({
        store,
        nowMs: () => 10_000,
      });

      const results = await Promise.all(
        Array.from({ length: 5 }, (_, idx) =>
          scheduler.schedule({
            wakeup: {
              workspaceId: "ws_cap",
              sessionId: "sess_cap",
              kind: "one_shot",
              fireAt: new Date(20_000 + idx).toISOString(),
              prompt: `cap ${idx}`,
              scheduledAt: new Date(10_000).toISOString(),
              causalEventId: `evt_cap_${idx}`,
            },
            maxPending: 2,
          }),
        ),
      );

      const scheduledCount = results.filter((r) => r.type === "scheduled").length;
      const capReachedCount = results.filter((r) => r.type === "capacity_reached").length;
      expect(scheduledCount).toBe(2);
      expect(capReachedCount).toBe(3);
      expect(await scheduler.list({ workspaceId: "ws_cap", sessionId: "sess_cap" })).toHaveLength(2);
    } finally {
      const closeable = sql as { close?: () => Promise<void> };
      await closeable.close?.();
    }
  });
});
