// The sandbox token store suite on PostgreSQL / MySQL (testcontainers), over
// the real migrated schema (openNodeDatabase runs the dialect's migrations,
// including the sandbox_token_hashes column of this change).
import { SqlSessionExecutionCoordinator } from "@open-managed-agents/session-runtime-sql/coordination";
import type { SqlClient } from "@open-managed-agents/sql-client";
import { createSqlSandboxTokenStore } from "../../../../packages/sandbox-gateway-sql/src/index";
import { seedSandboxGatewaySessionRows } from "../../../../packages/sandbox-gateway/test/gateway-store-conformance";
import { gatedSql, type SandboxTokenStoreTestHarness } from "../../../../packages/sandbox-gateway/test/sandbox-token-store-conformance";
import {
  buildWorkTokenSessionDocument,
  type WorkTokenSqlConformanceHarness,
} from "../../../../packages/environment-work-store-sql/test/work-token-conformance";

export function sandboxTokenHarness(raw: () => SqlClient, run: string): SandboxTokenStoreTestHarness {
  return {
    async withStore(fixtureId, body) {
      const base = raw();
      const { sql, gate } = gatedSql(base);
      const workspaceId = `ws_${fixtureId}_${run}`.replace(/[^A-Za-z0-9_]/gu, "_").slice(0, 100);
      return body({
        workspaceId, gate, raw: base,
        store: createSqlSandboxTokenStore(sql),
        executions: new SqlSessionExecutionCoordinator(base),
        seedSession: (session) => seedSandboxGatewaySessionRows(base, workspaceId, session),
        setTokenColumn: async (executionId, value) => {
          await base.prepare("UPDATE managed_session_executions SET sandbox_token_hashes = ? WHERE workspace_id = ? AND id = ?").bind(value, workspaceId, executionId).run();
        },
        archive: async (sessionId, atMs) => {
          await base.prepare("UPDATE managed_sessions SET archived_at = ? WHERE workspace_id = ? AND id = ?").bind(atMs, workspaceId, sessionId).run();
        },
      });
    },
  };
}

export function workTokenHarness(raw: () => SqlClient, run: string): WorkTokenSqlConformanceHarness {
  return {
    async withSql(fixtureId, body) {
      const base = raw();
      const workspaceId = `ws_wt_${fixtureId}_${run}`.replace(/[^A-Za-z0-9_]/gu, "_").slice(0, 100);
      return body({
        sql: base,
        workspaceId,
        async seedSession(input) {
          const doc = buildWorkTokenSessionDocument(input);
          await seedSandboxGatewaySessionRows(base, workspaceId, {
            id: input.sessionId,
            environmentId: input.environmentId,
            vaultIds: [],
            agent: { id: "agent_01", version: 1 },
            archivedAt: input.archivedAt === undefined || input.archivedAt === null
              ? null
              : new Date(input.archivedAt).toISOString(),
            document: doc,
          });
          await base
            .prepare("UPDATE managed_sessions SET document = ?, archived_at = ? WHERE workspace_id = ? AND id = ?")
            .bind(JSON.stringify(doc), input.archivedAt ?? null, workspaceId, input.sessionId)
            .run();
        },
        async updateSessionDocument(input) {
          const doc = buildWorkTokenSessionDocument(input);
          await base
            .prepare("UPDATE managed_sessions SET document = ?, archived_at = ? WHERE workspace_id = ? AND id = ?")
            .bind(JSON.stringify(doc), input.archivedAt ?? null, workspaceId, input.sessionId)
            .run();
        },
      });
    },
  };
}
