// /v1/oma/stats — aggregate counts for the dashboard headline.
//
// Replaces the legacy "fetch /v1/agents?limit=1000 then read .data.length"
// pattern in console/Dashboard.tsx, which pulled every row across seven
// resources just to render seven numbers. Resource counts query canonical
// `managed_*` SQL tables via resolveTenantSql(c.var).
//
// All counts are scoped to the active tenant, exclude archived rows where
// the resource has that concept (agents/sessions/environments/vaults), and
// include only the items the dashboard headline cards represent.

import { Hono } from "hono";
import type { Env } from "@open-managed-agents/shared";
import { resolveTenantSql, type Services } from "@open-managed-agents/services";
import type { SqlClient } from "@open-managed-agents/sql-client";

const app = new Hono<{
  Bindings: Env;
  Variables: {
    tenant_id: string;
    services: Services;
    tenantDb?: D1Database;
    tenantSql?: SqlClient;
  };
}>();

interface StatsResponse {
  agents: number;
  sessions: number;
  environments: number;
  vaults: number;
  skills: number;
  model_cards: number;
  api_keys: number;
}

async function countSqlRows(
  sql: SqlClient,
  query: string,
  workspaceId: string,
): Promise<number> {
  try {
    const row = await sql
      .prepare(query)
      .bind(workspaceId)
      .first<{ count?: number | string | null }>();
    const parsed = Number(row?.count ?? 0);
    return Number.isFinite(parsed) ? parsed : 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/(?:no such table|does not exist|doesn't exist)/i.test(message)) {
      return 0;
    }
    throw error;
  }
}

app.get("/", async (c) => {
  const tenantId = c.get("tenant_id");
  const services = c.var.services;
  const sql = resolveTenantSql(c.var);

  const [
    agents,
    sessions,
    environments,
    vaults,
    skills,
    modelCards,
    apiKeyIndex,
  ] = await Promise.all([
    services.agents.countCurrent({ workspaceId: tenantId, includeArchived: false }),
    countSqlRows(
      sql,
      "SELECT COUNT(*) AS count FROM managed_sessions WHERE workspace_id = ? AND archived_at IS NULL",
      tenantId,
    ),
    countSqlRows(
      sql,
      "SELECT COUNT(*) AS count FROM managed_environments WHERE workspace_id = ? AND archived_at IS NULL",
      tenantId,
    ),
    countSqlRows(
      sql,
      "SELECT COUNT(*) AS count FROM managed_vaults WHERE workspace_id = ? AND archived_at IS NULL",
      tenantId,
    ),
    countSqlRows(
      sql,
      "SELECT COUNT(*) AS count FROM managed_skills WHERE workspace_id = ?",
      tenantId,
    ),
    services.modelCards.list({ tenantId }),
    services.kv.get(`t:${tenantId}:apikeys`),
  ]);

  const apiKeysList = apiKeyIndex
    ? (JSON.parse(apiKeyIndex) as Array<{ id: string }>)
    : [];

  const body: StatsResponse = {
    agents,
    sessions,
    environments,
    vaults,
    skills,
    model_cards: modelCards.filter((c) => c.archived_at === null).length,
    api_keys: apiKeysList.length,
  };
  return c.json(body);
});

export default app;
