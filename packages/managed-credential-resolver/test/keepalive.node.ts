// Real SQLite + portable MySQL/PG SQL verification for OAuth proactive keepalive
// and SQL-backed distributed scheduler leases (`kv_entries` + `managed_credentials`).
import { describe, expect, it } from "vitest";
import { builtinSpecs, createSpecRegistry } from "@open-managed-agents/cap";
import type { Credential } from "@open-managed-agents/domain/credentials";
import {
  Mysql2SqlClient,
  createBetterSqlite3SqlClient,
  type SqlClient,
} from "../../sql-client/src/index";
import { PostgresSqlClient } from "../../sql-client/src/adapters/postgres";
import { SqlCredentialStore } from "../../credential-store-sql/src/index";
import { createNodeScheduler } from "../../scheduler/src/adapters/node";
import { createSqlScheduleLease } from "../../scheduler/src/lease/sql";
import {
  createSqlOAuthKeepaliveStateStore,
  oauthKeepaliveJob,
} from "../../scheduler/src/jobs/oauth-keepalive";
import { ManagedCredentialResolver } from "../src/index";

const SCHEMA_SQL = `
CREATE TABLE managed_credentials (
  workspace_id TEXT NOT NULL,
  vault_id TEXT NOT NULL,
  id TEXT NOT NULL,
  sealed_document TEXT NOT NULL,
  revision INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  archived_at INTEGER,
  PRIMARY KEY (workspace_id, id)
);
CREATE TABLE kv_entries (
  tenant_id TEXT NOT NULL,
  "key" TEXT NOT NULL,
  value TEXT NOT NULL,
  expires_at INTEGER,
  PRIMARY KEY (tenant_id, "key")
);
`;

const registry = createSpecRegistry(builtinSpecs);

const testCipher = {
  seal: async ({ plaintext }: { plaintext: string }) => ({
    ciphertext: `enc:${Buffer.from(plaintext, "utf8").toString("base64")}`,
  }),
  open: async ({ ciphertext }: { ciphertext: string }) => ({
    plaintext: Buffer.from(ciphertext.slice("enc:".length), "base64").toString("utf8"),
  }),
};

describe("OAuth keepalive + SQL scheduler lease (Node SQL integration)", () => {
  it("runs SqlScheduleLease + SqlOAuthKeepaliveStateStore + SqlCredentialStore end-to-end on real SQLite", async () => {
    let nowMs = Date.parse("2026-10-01T00:00:00.000Z");
    const clock = { now: () => new Date(nowMs) };
    const sql: SqlClient = await createBetterSqlite3SqlClient(":memory:");
    await sql.exec(SCHEMA_SQL);

    const store = new SqlCredentialStore(sql, testCipher);
    const lease = createSqlScheduleLease(sql, { clock });
    const stateStore = createSqlOAuthKeepaliveStateStore(sql);

    const cred: Credential = {
      id: "c_sql_mcp",
      vaultId: "vlt_sql",
      archivedAt: null,
      createdAt: "2026-09-20T00:00:00.000Z",
      updatedAt: "2026-09-20T00:00:00.000Z",
      metadata: {},
      auth: {
        type: "mcp_oauth",
        mcpServerUrl: "https://mcp.example.com/mcp",
        accessToken: "sql_old_access",
        expiresAt: "2026-10-01T00:05:00.000Z",
        refresh: {
          clientId: "cid_sql",
          refreshToken: "sql_old_refresh",
          tokenEndpoint: "https://auth.example.com/token",
          tokenEndpointAuth: { type: "client_secret_post", clientSecret: "sql_secret" },
        },
      },
    };
    await store.insert({ workspaceId: "ws_sql", credential: cred });

    let tokenHits = 0;
    const resolver = new ManagedCredentialResolver(
      {
        credentials: store,
        vaults: { find: async () => ({ vault: { archivedAt: null } }) },
        clock,
        log: { warn: () => {} },
        fetch: async () => {
          tokenHits += 1;
          return Response.json({
            access_token: `sql_new_access_${tokenHits}`,
            refresh_token: `sql_new_refresh_${tokenHits}`,
            expires_in: 3600,
          });
        },
      },
      registry,
    );

    // Two Node schedulers sharing the same SQL lease (simulating 2 replicas)
    const makeScheduler = (ownerId: string) => {
      const s = createNodeScheduler({ lease, ownerId, clock });
      s.register(
        oauthKeepaliveJob({
          cron: "*/5 * * * *",
          minIntervalMs: 5 * 60_000,
          logger: { info: () => {}, warn: () => {}, error: () => {} },
          runSweep: (ctx) =>
            resolver.runKeepaliveSweep({
              lease,
              stateStore,
              ownerId,
              ...(ctx?.signal ? { signal: ctx.signal } : {}),
            }),
        }),
      );
      return s;
    };

    const replica1 = makeScheduler("node-1");
    const replica2 = makeScheduler("node-2");

    // Replica 1 refreshes the credential
    const out1 = await replica1.run("oauth-keepalive");
    expect(out1.status).toBe("completed");
    expect(tokenHits).toBe(1);

    // Verify rotated token persisted in SQLite
    const updated = await store.find({
      workspaceId: "ws_sql",
      vaultId: "vlt_sql",
      credentialId: "c_sql_mcp",
    });
    expect(updated?.revision).toBe(2);
    expect(updated?.credential.auth).toMatchObject({
      type: "mcp_oauth",
      accessToken: "sql_new_access_1",
      refresh: { refreshToken: "sql_new_refresh_1" },
    });

    // Replica 2 within 5m cooldown skips cleanly via SQL lease
    nowMs += 60_000;
    expect(await replica2.run("oauth-keepalive")).toEqual({
      job: "oauth-keepalive",
      status: "skipped",
      reason: "min_interval",
    });
    expect(tokenHits).toBe(1);

    // Verify lease renewal and crash-takeover expiry directly on SqlScheduleLease
    const held = await lease.tryAcquire({ key: "direct-lock", ownerId: "a", ttlMs: 10_000 });
    expect(held).not.toBeNull();
    expect(await lease.tryAcquire({ key: "direct-lock", ownerId: "b", ttlMs: 10_000 })).toBeNull();
    expect(await held!.renew(20_000)).toBe(true);
    nowMs += 25_000;
    // Expired lease can now be taken over cleanly
    const takenOver = await lease.tryAcquire({ key: "direct-lock", ownerId: "b", ttlMs: 10_000 });
    expect(takenOver).not.toBeNull();
    // Stale owner release cannot delete new owner's row
    await held!.release();
    expect(await lease.tryAcquire({ key: "direct-lock", ownerId: "c", ttlMs: 10_000 })).toBeNull();
    await takenOver!.release();
    expect(await lease.tryAcquire({ key: "direct-lock", ownerId: "c", ttlMs: 10_000 })).not.toBeNull();
  });

  it("translates SqlScheduleLease and SqlOAuthKeepaliveStateStore SQL cleanly through Mysql2SqlClient", async () => {
    const executed: Array<{ text: string; params: unknown[] }> = [];
    const fakeMysqlPool = {
      async execute(text: string, params: unknown[] = []) {
        executed.push({ text, params });
        if (text.trimStart().startsWith("SELECT")) {
          return [[], []] as [unknown, unknown];
        }
        // First UPDATE affects 0 rows (no row yet), subsequent INSERT affects 1 row.
        const affectedRows = text.trimStart().startsWith("UPDATE") ? 0 : 1;
        return [{ affectedRows }, []] as [unknown, unknown];
      },
      async query() {
        return [[], []] as [unknown, unknown];
      },
      async getConnection() {
        throw new Error("unused");
      },
      async end() {},
    };

    const mysqlClient = new Mysql2SqlClient(fakeMysqlPool as never);
    const mysqlLease = createSqlScheduleLease(mysqlClient, {
      clock: { now: () => new Date("2026-10-01T00:00:00.000Z") },
    });
    const acquired = await mysqlLease.tryAcquire({
      key: "job:oauth-keepalive",
      ownerId: "mysql-node",
      ttlMs: 60_000,
    });
    expect(acquired).not.toBeNull();
    await acquired!.release();

    const mysqlState = createSqlOAuthKeepaliveStateStore(mysqlClient);
    await mysqlState.put("ws:vlt:cred", {
      revision: 1,
      consecutiveFailures: 0,
      nextRetryAtMs: null,
      terminalError: null,
      lastAttemptAtMs: 1000,
      lastRefreshedAtMs: 1000,
    });
    await mysqlState.get("ws:vlt:cred");
    await mysqlState.delete("ws:vlt:cred");

    const mysqlCredStore = new SqlCredentialStore(mysqlClient, testCipher);
    await mysqlCredStore.listActive({ limit: 20, after: { workspaceId: "ws_1", credentialId: "c_1" } });

    // Confirm Mysql2SqlClient translated `"key"` -> `` `key` `` and `ON CONFLICT` -> `ON DUPLICATE KEY UPDATE`.
    expect(executed.every((q) => !q.text.includes('"key"'))).toBe(true);
    expect(executed.some((q) => q.text.includes("`key`") && q.text.includes("ON DUPLICATE KEY UPDATE"))).toBe(true);
    expect(executed.some((q) => q.text.includes("VALUES(`value`)"))).toBe(true);
    expect(executed.some((q) => q.text.includes("FROM managed_credentials"))).toBe(true);

    // Also verify PostgresSqlClient rewrites `?` -> `$1..$n` for all three surfaces.
    const pgQueries: Array<{ text: string; params: unknown[] }> = [];
    const fakePgSql = {
      unsafe: async (text: string, params: unknown[] = []) => {
        pgQueries.push({ text, params });
        const rows = [] as unknown[] & { count?: number };
        rows.count = text.trimStart().startsWith("UPDATE") ? 0 : 1;
        return rows;
      },
      end: async () => {},
    };
    const pgClient = new PostgresSqlClient(fakePgSql as never);
    const pgLease = createSqlScheduleLease(pgClient, {
      clock: { now: () => new Date("2026-10-01T00:00:00.000Z") },
    });
    const pgHeld = await pgLease.tryAcquire({ key: "job:oauth-keepalive", ownerId: "pg-node", ttlMs: 60_000 });
    expect(pgHeld).not.toBeNull();
    await pgHeld!.release();
    const pgState = createSqlOAuthKeepaliveStateStore(pgClient);
    await pgState.put("ws:vlt:cred", {
      revision: 1,
      consecutiveFailures: 0,
      nextRetryAtMs: null,
      terminalError: null,
      lastAttemptAtMs: 1000,
      lastRefreshedAtMs: 1000,
    });
    await new SqlCredentialStore(pgClient, testCipher).listActive({ limit: 10 });
    expect(pgQueries.every((q) => !q.text.includes("?"))).toBe(true);
    expect(pgQueries.some((q) => q.text.includes("$1") && q.text.includes("ON CONFLICT"))).toBe(true);
  });
});
