import {
  buildToolRequestPullRoutes,
  normalizeToolResultBlocks,
  type PullToolRequestRecord,
  type PullToolRequestStorePort,
  type PullToolWorkerClaims,
} from "@open-managed-agents/http-routes";
import {
  authenticateToolWorkerSessionBearer,
  TOOL_WORKER_TOKEN_PURPOSE,
} from "@open-managed-agents/managed-agents-adapters-runtime";
import {
  createSqlSessionProjectionEventSync,
  SqlSessionEventPersistence,
  SqlToolRequestStore,
} from "@open-managed-agents/managed-agents-adapters-sql";
import type { Session, SentSessionEvent } from "@open-managed-agents/managed-agents-application";
import { WebCryptoAesGcm } from "@open-managed-agents/integrations-adapters-cf";
import {
  openCfStatelessSqlClient,
  parseCfSessionBackendMode,
  type OpenedCfStatelessSqlClient,
} from "@open-managed-agents/platform-cloudflare";
import { buildCfTenantDbProvider } from "@open-managed-agents/services";
import { CfD1SqlClient } from "@open-managed-agents/sql-client/adapters/cf-d1";
import type { Env } from "@open-managed-agents/shared";

type SessionDoBindingEnv = Env & { SANDBOX_sandbox_default?: Fetcher };

async function withStatelessSql<T>(
  env: Env,
  workspaceId: string,
  fn: (opened: OpenedCfStatelessSqlClient) => Promise<T>,
): Promise<T> {
  const fallbackD1 = async () => new CfD1SqlClient(await buildCfTenantDbProvider(env).resolve(workspaceId));
  const needsFallback = !env.HYPERDRIVE?.connectionString && !env.STATELESS_DATABASE_URL?.trim();
  const opened = await openCfStatelessSqlClient(
    env,
    needsFallback ? await fallbackD1() : undefined,
  );
  try {
    return await fn(opened);
  } finally {
    await opened.close();
  }
}

async function postToSessionDo(
  env: SessionDoBindingEnv,
  claims: PullToolWorkerClaims,
  path: string,
  body: unknown,
): Promise<Response | null> {
  const headers: Record<string, string> = { "content-type": "application/json" };
  const payload = JSON.stringify(body);
  if (env.SANDBOX_sandbox_default) {
    if (claims.doNameKind !== "legacy") {
      headers["x-oma-workspace-id"] = claims.workspaceId;
    }
    return env.SANDBOX_sandbox_default.fetch(
      `https://sandbox/sessions/${encodeURIComponent(claims.sessionId)}${path}`,
      { method: "POST", headers, body: payload },
    );
  }
  if (env.SESSION_DO) {
    const doName = claims.doNameKind === "legacy"
      ? claims.sessionId
      : JSON.stringify([claims.workspaceId, claims.sessionId]);
    const stub = env.SESSION_DO.get(env.SESSION_DO.idFromName(doName));
    return stub.fetch(new Request(`https://internal${path}`, { method: "POST", headers, body: payload }));
  }
  return null;
}

/** Cloudflare Worker routes for in-sandbox `sandbox_local` pull workers. */
export function cfToolRequestRoutes(env: Env) {
  const backendMode = parseCfSessionBackendMode(env.OMA_CF_SESSION_BACKEND);
  const storesByWorkspace = new Map<string, Promise<SqlToolRequestStore>>();
  const storeForWorkspace = (workspaceId: string): Promise<SqlToolRequestStore> => {
    let pending = storesByWorkspace.get(workspaceId);
    if (!pending) {
      pending = (async () => {
        const db = await buildCfTenantDbProvider(env).resolve(workspaceId);
        return new SqlToolRequestStore(new CfD1SqlClient(db), { dialect: "sqlite" });
      })();
      storesByWorkspace.set(workspaceId, pending);
    }
    return pending;
  };

  const statelessStoreFor = (claims: PullToolWorkerClaims): PullToolRequestStorePort => ({
    poll: (input) =>
      withStatelessSql(env, claims.workspaceId, (db) =>
        new SqlToolRequestStore(db.sql, { dialect: db.dialect }).poll(input),
      ),
    renew: (input) =>
      withStatelessSql(env, claims.workspaceId, (db) =>
        new SqlToolRequestStore(db.sql, { dialect: db.dialect }).renew(input),
      ),
    complete: (input) =>
      withStatelessSql(env, claims.workspaceId, (db) =>
        new SqlToolRequestStore(db.sql, { dialect: db.dialect }).complete(input),
      ),
    listPublishable: (input) =>
      withStatelessSql(env, claims.workspaceId, (db) =>
        new SqlToolRequestStore(db.sql, { dialect: db.dialect }).listPublishable(input),
      ),
    markPublished: (input) =>
      withStatelessSql(env, claims.workspaceId, (db) =>
        new SqlToolRequestStore(db.sql, { dialect: db.dialect }).markPublished(input),
      ),
  });

  return buildToolRequestPullRoutes({
    authorize: async ({ token, sessionId }) => {
      const root = env.PLATFORM_ROOT_SECRET;
      if (!root) return null;
      const checked = await authenticateToolWorkerSessionBearer({
        token,
        sessionId,
        crypto: new WebCryptoAesGcm(root, TOOL_WORKER_TOKEN_PURPOSE),
      });
      return checked.type === "accepted" ? checked.claims : null;
    },
    storeFor: async (claims) =>
      backendMode === "stateless"
        ? statelessStoreFor(claims)
        : storeForWorkspace(claims.workspaceId),
    publishToolResult: async (claims, request: PullToolRequestRecord) => {
      if (backendMode === "stateless") {
        await withStatelessSql(env, claims.workspaceId, async (db) => {
          const eventStore = new SqlSessionEventPersistence(db.sql, {
            dialect: db.dialect,
            onEventsAppended: createSqlSessionProjectionEventSync(db.sql, { dialect: db.dialect }),
          });
          for (let attempt = 0; attempt < 3; attempt += 1) {
            const row = await db.sql
              .prepare(
                `SELECT revision, document FROM managed_sessions
                 WHERE workspace_id = ? AND id = ?`,
              )
              .bind(claims.workspaceId, claims.sessionId)
              .first<{ revision: number | string; document: string }>();
            if (!row) return;
            const currentSession = JSON.parse(row.document) as Session;
            if (currentSession.archivedAt !== null || currentSession.status === "terminated") {
              return;
            }
            const processedAt = new Date().toISOString();
            const event: SentSessionEvent = {
              id: `tool-result:${request.id}`,
              type: "user.tool_result",
              toolUseId: request.toolUseId,
              content: normalizeToolResultBlocks(request.result?.content) as never,
              isError: request.result?.isError ?? false,
              processedAt,
              ...(request.sessionThreadId !== undefined ? { sessionThreadId: request.sessionThreadId } : {}),
            };
            const appended = await eventStore.append({
              workspaceId: claims.workspaceId,
              sessionId: claims.sessionId,
              expectedRevision: Number(row.revision),
              events: [event],
              nextSession: {
                ...currentSession,
                updatedAt: processedAt > currentSession.updatedAt ? processedAt : currentSession.updatedAt,
              },
            });
            if (appended.type === "appended" || appended.type === "not_found") {
              return;
            }
          }
          throw new Error(`Stateless tool result append conflicted after 3 attempts for request ${request.id}`);
        });
        return;
      }

      const event = {
        id: `tool-result:${request.id}`,
        type: "user.tool_result",
        tool_use_id: request.toolUseId,
        content: normalizeToolResultBlocks(request.result?.content),
        is_error: request.result?.isError ?? false,
        ...(request.result?.outcome !== undefined ? { outcome: request.result.outcome } : {}),
        ...(request.sessionThreadId !== undefined ? { session_thread_id: request.sessionThreadId } : {}),
      };
      const response = await postToSessionDo(env, claims, "/event", event);
      if (response === null) {
        throw new Error("SessionDO binding unavailable for tool result publication");
      }
      if (!response.ok) {
        const detail = await response.text().catch(() => "");
        if (response.status === 400 || response.status === 409) {
          console.warn(
            `[cf-tool-requests] terminal SessionDO /event response (${response.status}) for request ${request.id}: ${detail}`,
          );
          return;
        }
        throw new Error(`SessionDO /event rejected tool result (${response.status}): ${detail}`);
      }
    },
    onSessionProgress: async (claims, request) => {
      if (backendMode === "stateless") {
        const queue = env.HOST_BRAIN_QUEUE as unknown as {
          send(message: unknown): Promise<void>;
        } | undefined;
        await queue
          ?.send({
            kind: "stateless_brain",
            workspaceId: claims.workspaceId,
            sessionId: claims.sessionId,
            ...(request.sessionThreadId !== undefined ? { threadId: request.sessionThreadId } : {}),
            reason: "tool_request_completed",
          })
          .catch(() => undefined);
        return;
      }
      await postToSessionDo(env, claims, "/__internal/tool-requests/wake", {
        reason: "tool_request_completed",
        requestId: request.id,
        ...(request.sessionThreadId !== undefined ? { sessionThreadId: request.sessionThreadId } : {}),
      });
    },
  });
}
