import { describe, expect, it } from "vitest";
import { createBetterSqlite3SqlClient, type SqlClient } from "@open-managed-agents/sql-client";
import { SqlWorkspaceUsageSource } from "../src";

const SCHEMA_SQL = `
CREATE TABLE managed_sessions (
  id text PRIMARY KEY NOT NULL,
  workspace_id text NOT NULL,
  document text NOT NULL,
  revision integer NOT NULL,
  agent_id text NOT NULL,
  agent_version integer NOT NULL,
  environment_id text NOT NULL,
  deployment_id text,
  status text NOT NULL,
  created_at integer NOT NULL,
  updated_at integer NOT NULL,
  archived_at integer
);
CREATE INDEX idx_managed_sessions_workspace_created_id
  ON managed_sessions (workspace_id, created_at, id);

CREATE TABLE usage_events (
  id integer PRIMARY KEY AUTOINCREMENT,
  tenant_id text NOT NULL,
  session_id text NOT NULL,
  agent_id text,
  kind text NOT NULL,
  value integer NOT NULL,
  created_at integer NOT NULL,
  billed_at integer
);
CREATE INDEX idx_usage_events_attribution
  ON usage_events (tenant_id, created_at, id);
`;

async function seedSession(
  client: SqlClient,
  input: {
    id: string;
    workspaceId: string;
    createdAt: number;
    archivedAt?: number | null;
    usage?: Record<string, unknown>;
    stats?: Record<string, unknown>;
  },
): Promise<void> {
  const document = JSON.stringify({
    id: input.id,
    usage: input.usage ?? {},
    stats: input.stats ?? {},
  });
  await client
    .prepare(
      `INSERT INTO managed_sessions
        (id, workspace_id, document, revision, agent_id, agent_version, environment_id, deployment_id, status, created_at, updated_at, archived_at)
       VALUES (?, ?, ?, 1, 'agent_1', 1, 'env_1', NULL, 'idle', ?, ?, ?)`,
    )
    .bind(input.id, input.workspaceId, document, input.createdAt, input.createdAt, input.archivedAt ?? null)
    .run();
}

async function seedUsageEvent(
  client: SqlClient,
  input: { tenantId: string; sessionId: string; kind: string; value: number; createdAt: number },
): Promise<void> {
  await client
    .prepare(
      `INSERT INTO usage_events (tenant_id, session_id, agent_id, kind, value, created_at)
       VALUES (?, ?, 'agent_1', ?, ?, ?)`,
    )
    .bind(input.tenantId, input.sessionId, input.kind, input.value, input.createdAt)
    .run();
}

describe("SqlWorkspaceUsageSource", () => {
  it("aggregates managed_sessions list_cost_pico, fallback minor cost, pagination, archived sessions, and usage_events within time windows", async () => {
    const client = await createBetterSqlite3SqlClient(":memory:");
    await client.exec(SCHEMA_SQL);

    const tOld = Date.parse("2026-11-14T23:00:00.000Z");
    const t1 = Date.parse("2026-11-15T01:00:00.000Z");
    const t2 = Date.parse("2026-11-15T02:00:00.000Z");
    const t3 = Date.parse("2026-11-15T03:00:00.000Z");

    // Outside window
    await seedSession(client, {
      id: "sess_old",
      workspaceId: "ws_1",
      createdAt: tOld,
      usage: { list_cost_pico: "9000000000000", inputTokens: 999 },
    });
    await seedUsageEvent(client, {
      tenantId: "ws_1",
      sessionId: "sess_old",
      kind: "sandbox_active_seconds",
      value: 9999,
      createdAt: tOld,
    });

    // Inside window (3 sessions, pageSize=2 forces pagination)
    await seedSession(client, {
      id: "sess_1",
      workspaceId: "ws_1",
      createdAt: t1,
      usage: {
        list_cost_pico: "123456789012",
        inputTokens: 1000,
        outputTokens: 200,
        cacheReadInputTokens: 50,
        cacheCreation: { ephemeralFiveMinuteInputTokens: 25, ephemeralOneHourInputTokens: 5 },
        serverToolUse: { webFetchRequests: 2, webSearchRequests: 1 },
        activeSeconds: 40,
      },
    });
    // Archived session with rounded listCost fallback (15 minor USD = 150_000_000_000 pico)
    await seedSession(client, {
      id: "sess_2",
      workspaceId: "ws_1",
      createdAt: t2,
      archivedAt: t3,
      usage: { listCost: { amountMinor: "15", currency: "USD" }, inputTokens: 500 },
      stats: { activeSeconds: 20 },
    });
    await seedSession(client, {
      id: "sess_3",
      workspaceId: "ws_1",
      createdAt: t2, // Same timestamp as sess_2 to exercise tie-breaker cursor (created_at, id)
      usage: { list_cost_pico: "50000000000" },
    });
    // Different workspace must be isolated
    await seedSession(client, {
      id: "sess_other",
      workspaceId: "ws_2",
      createdAt: t1,
      usage: { list_cost_pico: "8888888888888" },
    });

    await seedUsageEvent(client, {
      tenantId: "ws_1",
      sessionId: "sess_1",
      kind: "sandbox_active_seconds",
      value: 120,
      createdAt: t1,
    });
    await seedUsageEvent(client, {
      tenantId: "ws_1",
      sessionId: "sess_2",
      kind: "sandbox_active_seconds",
      value: 80,
      createdAt: t2,
    });
    await seedUsageEvent(client, {
      tenantId: "ws_1",
      sessionId: "sess_1",
      kind: "custom_gpu_units",
      value: 7,
      createdAt: t3,
    });
    await seedUsageEvent(client, {
      tenantId: "ws_2",
      sessionId: "sess_other",
      kind: "sandbox_active_seconds",
      value: 5000,
      createdAt: t1,
    });

    const source = new SqlWorkspaceUsageSource(client, { pageSize: 2 });
    const daySnapshot = await source.readWorkspaceUsage({
      workspaceId: "ws_1",
      sinceMs: Date.parse("2026-11-15T00:00:00.000Z"),
      untilMs: Date.parse("2026-11-16T00:00:00.000Z"),
    });

    expect(daySnapshot.modelListCostPico).toBe(123_456_789_012n + 150_000_000_000n + 50_000_000_000n);
    expect(daySnapshot.virtualUnits).toEqual({
      sessions_created: 3n,
      input_tokens: 1500n,
      output_tokens: 200n,
      cache_read_input_tokens: 50n,
      cache_creation_input_tokens: 30n,
      session_active_seconds: 60n,
      web_fetch_requests: 2n,
      web_search_requests: 1n,
      sandbox_active_seconds: 200n,
      custom_gpu_units: 7n,
    });

    // Total window includes sess_old + old usage_events
    const totalSnapshot = await source.readWorkspaceUsage({ workspaceId: "ws_1" });
    expect(totalSnapshot.modelListCostPico).toBe(
      9_000_000_000_000n + 123_456_789_012n + 150_000_000_000n + 50_000_000_000n,
    );
    expect(totalSnapshot.virtualUnits.sessions_created).toBe(4n);
    expect(totalSnapshot.virtualUnits.sandbox_active_seconds).toBe(10_199n);
  });

  it("parses PostgreSQL NUMERIC and MySQL DECIMAL aggregate strings identically", async () => {
    const fakeClient: SqlClient = {
      prepare(sql: string) {
        return {
          bind() {
            return {
              async all<T>() {
                if (sql.includes("FROM managed_sessions")) {
                  return {
                    results: [
                      {
                        id: "sess_pg",
                        created_at: "1763164800000",
                        document: JSON.stringify({ usage: { list_cost_pico: "250000000000" } }),
                      },
                    ] as T[],
                  };
                }
                // Postgres NUMERIC ("420") and MySQL DECIMAL ("900.0000") SUM outputs
                return {
                  results: [
                    { kind: "sandbox_active_seconds", total_value: "420" },
                    { kind: "session_alive_seconds", total_value: "900.0000" },
                    { kind: "tool_invocations", total_value: 15n },
                  ] as T[],
                };
              },
              first: async () => null,
              run: async () => ({ meta: { changes: 0 } }),
            };
          },
          all: async () => ({ results: [] }),
          first: async () => null,
          run: async () => ({ meta: { changes: 0 } }),
        };
      },
      batch: async () => [],
      exec: async () => {},
    } as unknown as SqlClient;

    const source = new SqlWorkspaceUsageSource(fakeClient);
    const snapshot = await source.readWorkspaceUsage({ workspaceId: "ws_pg" });
    expect(snapshot).toEqual({
      modelListCostPico: 250_000_000_000n,
      virtualUnits: {
        sessions_created: 1n,
        sandbox_active_seconds: 420n,
        session_alive_seconds: 900n,
        tool_invocations: 15n,
      },
    });
  });
});
