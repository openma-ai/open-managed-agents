import {
  buildToolRequestPullRoutes,
  type PullToolRequestRecord,
} from "@open-managed-agents/http-routes";
import {
  authenticateToolWorkerSessionBearer,
  TOOL_WORKER_TOKEN_PURPOSE,
} from "@open-managed-agents/managed-agents-adapters-runtime";
import { SqlToolRequestStore } from "@open-managed-agents/managed-agents-adapters-sql";
import type { SessionEventsApplicationPort } from "@open-managed-agents/managed-agents-application";
import type { SqlClient } from "@open-managed-agents/sql-client";
import type { NodeSecrets } from "../secrets.js";
import { toToolResultContentBlocks } from "./node-managed-tool-worker.js";

export interface NodeToolRequestsRuntimeDeps {
  sql: SqlClient;
  dialect: "sqlite" | "postgres" | "mysql";
  secrets: NodeSecrets | null;
  managedSessionsComposition: {
    portsFor(workspaceId: string): {
      sessionEvents: Pick<SessionEventsApplicationPort, "sendSessionEvents">;
    };
  };
}

/** Node control-plane routes for in-sandbox `sandbox_local` pull workers. */
export function nodeToolRequestsHttp(runtime: NodeToolRequestsRuntimeDeps) {
  const store = new SqlToolRequestStore(runtime.sql, { dialect: runtime.dialect });
  return buildToolRequestPullRoutes({
    authorize: async ({ token, sessionId }) => {
      if (runtime.secrets === null) return null;
      const checked = await authenticateToolWorkerSessionBearer({
        token,
        sessionId,
        crypto: runtime.secrets.cipherFor(TOOL_WORKER_TOKEN_PURPOSE),
      });
      return checked.type === "accepted" ? checked.claims : null;
    },
    storeFor: async () => store,
    publishToolResult: async (claims, request: PullToolRequestRecord) => {
      const content = toToolResultContentBlocks(request.result?.content);
      const isError = request.result?.isError ?? false;
      const sessionEvents = runtime.managedSessionsComposition.portsFor(claims.workspaceId).sessionEvents;
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const sent = await sessionEvents.sendSessionEvents({
          sessionId: claims.sessionId,
          idempotencyKey: `tool-result:${request.id}`,
          events: [{
            type: "user.tool_result",
            toolUseId: request.toolUseId,
            content,
            isError,
          }],
        });
        if (sent.type === "accepted" || sent.type === "not_found") return;
        if (sent.type === "version_conflict") continue;
        const message = "message" in sent ? sent.message : sent.type;
        throw new Error(`Failed to publish tool_result (${sent.type}): ${message}`);
      }
      throw new Error(`Failed to publish tool_result after version conflicts for ${request.id}`);
    },
  });
}
