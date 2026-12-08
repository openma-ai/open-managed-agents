import { createMiddleware } from "hono/factory";
import type { Env } from "@open-managed-agents/shared";
import { logWarn, logError } from "@open-managed-agents/shared";
import { CfKvStore } from "@open-managed-agents/kv-store";
import { WebCryptoAesGcm } from "@open-managed-agents/integrations-adapters-cf";
import { environmentWorkBearerCodec } from "@open-managed-agents/managed-agents-adapters-runtime";
import { isEnvironmentWorkTokenShaped } from "@open-managed-agents/domain/environment-work";
import { authenticateSandboxBearer, sandboxTokenAuthDecision, type SandboxTokenSession } from "@open-managed-agents/sandbox-gateway";
import { cfSandboxTokenStore } from "./lib/cf-sandbox-token-store";
import { cfWorkTokenCache, cfWorkTokenLookup } from "./lib/cf-work-token-lookup";
import { isCurrentEnvironmentWorkClaim } from "@open-managed-agents/environment-work-store";
import { SqlEnvironmentWorkStore } from "@open-managed-agents/environment-work-store-sql";
import { CfD1SqlClient } from "@open-managed-agents/sql-client/adapters/cf-d1";
import { buildCfTenantDbProvider } from "@open-managed-agents/services";
import {
  allowsApiKeyRequest,
  type ApiKeyResolution,
} from "@open-managed-agents/auth";
import {
  extractHostedInferenceProxyToken,
  isHostedInferenceProxyPath,
} from "@open-managed-agents/inference-proxy";

async function sha256(data: string): Promise<string> {
  const encoded = new TextEncoder().encode(data);
  const hash = await crypto.subtle.digest("SHA-256", encoded);
  return [...new Uint8Array(hash)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

async function resolveWorkspaceApiKey(env: Env, apiKey: string): Promise<{
  tenantId: string;
  userId?: string;
  credential?: ApiKeyResolution["credential"];
} | null> {
  if (env.API_KEY && env.API_KEY !== "" && apiKey === env.API_KEY) {
    return { tenantId: "default" };
  }
  const hash = await sha256(apiKey);
  const keyData = await new CfKvStore(env.CONFIG_KV).get(`apikey:${hash}`);
  if (!keyData) return null;
  const { tenant_id, user_id, credential } = JSON.parse(keyData) as {
    tenant_id: string;
    user_id?: string;
    credential?: ApiKeyResolution["credential"];
  };
  if (user_id) return { tenantId: tenant_id, userId: user_id, credential };
  if (!env.MAIN_DB) return { tenantId: tenant_id, credential };
  try {
    const result = await env.MAIN_DB
      .prepare(`SELECT id FROM "user" WHERE tenantId = ? LIMIT 2`)
      .bind(tenant_id)
      .all<{ id: string }>();
    return result.results?.length === 1
      ? { tenantId: tenant_id, userId: result.results[0].id, credential }
      : { tenantId: tenant_id, credential };
  } catch (err) {
    logWarn(
      { op: "auth.tenant_user_lookup", tenant_id, err },
      "MAIN_DB user lookup failed; proceeding without user_id",
    );
    return { tenantId: tenant_id, credential };
  }
}

/** A database error while checking a credential: answered 503, never 401. */
class CredentialCheckUnavailable extends Error {}

async function resolvePresentedApiCredential(
  c: { env: Env; req: { method: string; path: string } },
  token: string,
): Promise<ApiKeyResolution | null> {
  if (isEnvironmentWorkTokenShaped(token)) {
    const platformRootSecret = c.env.PLATFORM_ROOT_SECRET;
    // The Environment Work bearer (#561): opaque `sk-ant-req-v2_` handle
    // resolved by SHA-256 across tenant D1 shards (positive-cached, live
    // Session resources) plus legacy `sk-ant-req-v1.` compatibility until expiry.
    const scoped = await authenticateSandboxBearer({ work: {
      codec: environmentWorkBearerCodec({
        resolveByTokenHash: cfWorkTokenLookup(c.env),
        cache: cfWorkTokenCache,
        crypto: platformRootSecret
          ? new WebCryptoAesGcm(
              platformRootSecret,
              "managed.environment-work.session-token",
            )
          : null,
        now: () => new Date(),
      }),
      isCurrentClaim: async (claim) => {
        if (!platformRootSecret) return false;
        const tenantDb = await buildCfTenantDbProvider(c.env).resolve(
          claim.workspaceId,
        );
        const sql = new CfD1SqlClient(tenantDb);
        const secretCrypto = new WebCryptoAesGcm(
          platformRootSecret,
          "managed.environment-work.secret",
        );
        const store = new SqlEnvironmentWorkStore(
          sql,
          {
            seal: async ({ plaintext }) => ({
              ciphertext: await secretCrypto.encrypt(plaintext),
            }),
            open: async ({ ciphertext }) => ({
              plaintext: await secretCrypto.decrypt(ciphertext),
            }),
          },
        );
        const current = await isCurrentEnvironmentWorkClaim(
          { store, now: () => new Date() },
          claim,
        );
        if (!current) return false;
        const sessionRow = await sql
          .prepare("SELECT archived_at FROM managed_sessions WHERE workspace_id = ? AND id = ? LIMIT 1")
          .bind(claim.workspaceId, claim.sessionId)
          .first<{ archived_at: number | null }>();
        return sessionRow === null || sessionRow.archived_at === null;
      },
    } }, { token, method: c.req.method, path: c.req.path });
    if (scoped.type === "unavailable") {
      logWarn({ op: "auth.sandbox_bearer_unavailable", err: scoped.error }, "Work bearer could not be checked");
      throw new CredentialCheckUnavailable("Work bearer could not be checked");
    }
    if (scoped.type === "resolved") {
      const resolution = scoped.resolution;
      return {
        tenantId: resolution.workspaceId,
        credential: {
          type: "environment_work_session",
          environmentId: resolution.environmentId,
          sessionId: resolution.sessionId,
          workId: resolution.workId,
          claimedAt: resolution.claimedAt,
          generation: resolution.generation,
        },
      };
    }
    // Never fall through to workspace KV API keys for a Work-shaped token.
    return null;
  }
  const workspace = await resolveWorkspaceApiKey(c.env, token);
  if (!workspace) return null;
  return {
    tenantId: workspace.tenantId,
    userId: workspace.userId,
    credential: workspace.credential,
  };
}

export const authMiddleware = createMiddleware<{
  Bindings: Env;
  Variables: {
    tenant_id: string;
    user_id?: string;
    auth_credential?: ApiKeyResolution["credential"];
    sandbox_session?: SandboxTokenSession;
  };
}>(async (c, next) => {
  // Internal endpoints have their own header-secret auth (see routes/internal.ts)
  if (c.req.path.startsWith("/v1/oma/internal/")) {
    return next();
  }
  const unavailable = () => c.json({ error: "Credential could not be checked" }, 503, { "retry-after": "1" });

  // 0. The sandbox token (#561): model gateway, MCP gateway and sandbox API.
  // Its own Session + route + scope check, one tenant-D1 read; once a
  // sandbox token is presented no other credential path is tried.
  const sandbox = await sandboxTokenAuthDecision(cfSandboxTokenStore(c.env), {
    headers: c.req.raw.headers, method: c.req.method, path: c.req.path,
  });
  if (sandbox.type === "unavailable") {
    logWarn({ op: "auth.sandbox_token_unavailable", err: sandbox.error }, "sandbox token could not be checked");
    return unavailable();
  }
  if (sandbox.type === "rejected") return c.json({ error: "Invalid sandbox token" }, 401);
  if (sandbox.type === "accepted") {
    c.set("tenant_id", sandbox.resolution.tenantId);
    c.set("auth_credential", sandbox.resolution.credential);
    c.set("sandbox_session", sandbox.session);
    return next();
  }

  const commitResolvedAuth = async (
    resolved: ApiKeyResolution,
    transport: "bearer" | "x-api-key",
  ) => {
    if (!allowsApiKeyRequest(resolved, { path: c.req.path, transport })) {
      const message = transport === "bearer"
        ? "Bearer token is not authorized for this resource"
        : "API key is not authorized for this resource";
      return c.json({ error: message }, 403);
    }
    if (
      resolved.userId
      && !await c.env.MAIN_DB.prepare(
        "SELECT 1 FROM membership WHERE user_id = ? AND tenant_id = ?",
      ).bind(resolved.userId, resolved.tenantId).first()
    ) {
      return c.json({ error: "Workspace membership revoked" }, 403);
    }
    c.set("tenant_id", resolved.tenantId);
    if (resolved.userId) c.set("user_id", resolved.userId);
    if (resolved.credential !== undefined) {
      c.set("auth_credential", resolved.credential);
    }
    return next();
  };

  if (isHostedInferenceProxyPath(c.req.path)) {
    const presented = extractHostedInferenceProxyToken(c.req.raw.headers);
    if (presented.status === "missing") {
      return c.json({ error: "Unauthorized" }, 401);
    }
    if (presented.status === "mismatch") {
      return c.json({ error: "Conflicting credentials" }, 401);
    }
    let resolved: ApiKeyResolution | null;
    try { resolved = await resolvePresentedApiCredential(c, presented.token); }
    catch (error) { if (error instanceof CredentialCheckUnavailable) return unavailable(); throw error; }
    if (!resolved) {
      const message = presented.transport === "bearer"
        ? "Invalid bearer token"
        : "Invalid API key";
      return c.json({ error: message }, 401);
    }
    return commitResolvedAuth(resolved, presented.transport);
  }

  // 1. Try API Key authentication (for CLI / SDK)
  const apiKey = c.req.header("x-api-key");
    if (apiKey) {
      const resolved = await resolveWorkspaceApiKey(c.env, apiKey);
      if (!resolved) return c.json({ error: "Invalid API key" }, 401);
      return commitResolvedAuth(resolved, "x-api-key");
  }

  // 2. Official EnvironmentWorker auth. Its helper clients deliberately emit
  // only Authorization: Bearer for both the standing environment key and the
  // per-work sessions token.
  const authorization = c.req.header("authorization") ?? "";
  if (authorization.startsWith("Bearer ")) {
    const token = authorization.slice("Bearer ".length);
    let resolved: ApiKeyResolution | null;
    try { resolved = await resolvePresentedApiCredential(c, token); }
    catch (error) { if (error instanceof CredentialCheckUnavailable) return unavailable(); throw error; }
    if (resolved === null) return c.json({ error: "Invalid bearer token" }, 401);
    return commitResolvedAuth(resolved, "bearer");
  }

  // 3. Try session cookie authentication (for Console)
  // Lazy import to avoid crashing workerd in test environments
  // where better-auth's Node.js deps aren't available
  if (c.env.MAIN_DB) {
    try {
      const { createAuth, getTenantId, ensureTenant, hasMembership } = await import("./auth-config");
      const auth = createAuth(c.env);
      const session = await auth.api.getSession({
        headers: c.req.raw.headers,
      });
      if (session?.user) {
        // Pattern A multi-tenant: cookie auth resolves tenant from
        //   1. x-active-tenant header (set by Console after user picks),
        //      validated against membership table — never trust the header
        //      blindly or a logged-in user could read any tenant's data.
        //   2. user.tenantId default (legacy / single-tenant users).
        //   3. ensureTenant on demand for never-onboarded users.
        const requested = c.req.header("x-active-tenant") || "";
        let tenantId: string | null = null;
        if (requested) {
          const ok = await hasMembership(c.env.MAIN_DB, session.user.id, requested);
          if (ok) {
            tenantId = requested;
          } else {
            return c.json(
              {
                type: "error",
                error: { type: "not_a_member", message: "Not a member of the requested tenant" },
              },
              403,
            );
          }
        }
        if (!tenantId) {
          tenantId = await getTenantId(c.env.MAIN_DB, session.user.id);
        }
        if (!tenantId) {
          // Self-heal: legacy users registered before the sign-up hook landed,
          // or hook silently failed at creation time, would otherwise be
          // permanently stuck. Mint a tenant on the fly.
          tenantId = await ensureTenant(c.env, session.user.id, session.user.name, session.user.email);
        }
        c.set("tenant_id", tenantId);
        c.set("user_id", session.user.id);
        return next();
      }
    } catch (err) {
      // fall through to 401 — but log first so we can tell "no session" from
      // "session check threw" in prod (better-auth import / DB errors etc.).
      logError(
        { op: "auth.session_check", err },
        "session cookie auth threw; returning 401",
      );
    }
  }

  return c.json({ error: "Unauthorized" }, 401);
});
