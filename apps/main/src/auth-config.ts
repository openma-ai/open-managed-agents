import { betterAuth } from "better-auth";
import { drizzle } from "drizzle-orm/d1";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { emailOTP } from "better-auth/plugins";
import {
  buildSocialProviders,
  type Env,
} from "@open-managed-agents/shared";
import {
  createCfShardPoolService,
  createCfTenantShardDirectoryService,
} from "@open-managed-agents/tenant-dbs-store";
import * as schema from "./db/schema";
import type { SqlClient } from "@open-managed-agents/sql-client";
import { sqlClientFromD1 } from "@open-managed-agents/sql-client/adapters/cf-d1";

/** Sender used when EMAIL_FROM is unset. Must be on a domain onboarded to
 *  Cloudflare Email Sending for the account that owns the SEND_EMAIL binding. */
export const DEFAULT_EMAIL_FROM = "openma <noreply@openma.ai>";

export function resolveEmailFrom(env: Pick<Env, "EMAIL_FROM">): string {
  const v = env.EMAIL_FROM?.trim();
  return v ? v : DEFAULT_EMAIL_FROM;
}

function sendEmail(
  env: Env,
  to: string,
  subject: string,
  html: string,
  text: string,
) {
  if (!env.SEND_EMAIL) {
    throw new Error("Auth email delivery requires SEND_EMAIL");
  }
  return env.SEND_EMAIL.send({
    from: resolveEmailFrom(env),
    to,
    subject,
    html,
    text,
  });
}

function otpEmailHtml(code: string, label: string): string {
  return [
    '<div style="font-family:sans-serif;max-width:400px;margin:0 auto;padding:32px">',
    `<h2 style="margin:0 0 16px">${label}</h2>`,
    `<p style="font-size:32px;letter-spacing:8px;font-weight:bold;margin:24px 0">${code}</p>`,
    '<p style="color:#666;font-size:14px">This code expires in 5 minutes. If you did not request this, ignore this email.</p>',
    "</div>",
  ].join("");
}

/** Preserve hosted verification by default, but permit mail-free self-hosting.
 * Invalid explicit flags fail closed without logging their contents. */
export function resolveAuthEmailPolicy(env: Pick<Env, "SEND_EMAIL" | "AUTH_REQUIRE_EMAIL_VERIFY">) {
  const flag = env.AUTH_REQUIRE_EMAIL_VERIFY;
  if (flag !== undefined && flag !== "0" && flag !== "1") {
    throw new Error("AUTH_REQUIRE_EMAIL_VERIFY must be 0 or 1");
  }
  const emailAvailable = !!env.SEND_EMAIL;
  const requireEmailVerification = flag === undefined ? emailAvailable : flag === "1";
  if (requireEmailVerification && !emailAvailable) {
    throw new Error("AUTH_REQUIRE_EMAIL_VERIFY=1 requires SEND_EMAIL");
  }
  return { emailAvailable, requireEmailVerification };
}

/** Invalid values fail closed instead of silently leaving sign-up open. */
export function resolveSignUpDisabled(env: Pick<Env, "AUTH_DISABLE_SIGN_UP">): boolean {
  const flag = env.AUTH_DISABLE_SIGN_UP;
  if (flag !== undefined && flag !== "0" && flag !== "1") {
    throw new Error("AUTH_DISABLE_SIGN_UP must be 0 or 1");
  }
  return flag === "1";
}

export function createAuth(env: Env) {
  const disableSignUp = resolveSignUpDisabled(env);
  const { emailAvailable, requireEmailVerification } = resolveAuthEmailPolicy(env);
  const db = drizzle(env.MAIN_DB, { schema });

  const socialProviders = buildSocialProviders({
    googleClientId: env.GOOGLE_CLIENT_ID,
    googleClientSecret: env.GOOGLE_CLIENT_SECRET,
    githubClientId: env.GITHUB_CLIENT_ID,
    githubClientSecret: env.GITHUB_CLIENT_SECRET,
    disableSignUp,
  });

  return betterAuth({
    basePath: "/auth",
    secret: env.BETTER_AUTH_SECRET,
    emailAndPassword: {
      enabled: true,
      disableSignUp,
      requireEmailVerification,
      ...(emailAvailable ? { sendResetPassword: async ({ user, url }) => {
        await sendEmail(
          env,
          user.email,
          "Reset your password — openma",
          `<div style="font-family:sans-serif;max-width:400px;margin:0 auto;padding:32px"><h2>Reset your password</h2><p>Click the button below to reset your password.</p><a href="${url}" style="display:inline-block;padding:12px 24px;background:#111;color:#fff;text-decoration:none;border-radius:6px;margin:16px 0">Reset password</a><p style="color:#666;font-size:14px">If you did not request this, ignore this email.</p></div>`,
          `Reset your password: ${url}`,
        );
      } } : {}),
    },
    ...(emailAvailable ? { emailVerification: {
      sendVerificationEmail: async ({ user, url }) => {
        await sendEmail(
          env,
          user.email,
          "Verify your email — openma",
          `<div style="font-family:sans-serif;max-width:400px;margin:0 auto;padding:32px"><h2>Verify your email</h2><p>Click the button below to verify your email address.</p><a href="${url}" style="display:inline-block;padding:12px 24px;background:#111;color:#fff;text-decoration:none;border-radius:6px;margin:16px 0">Verify email</a><p style="color:#666;font-size:14px">If you did not create an account, ignore this email.</p></div>`,
          `Verify your email: ${url}`,
        );
      },
      sendOnSignUp: requireEmailVerification,
      autoSignInAfterVerification: true,
    } } : {}),
    plugins: emailAvailable ? [
      emailOTP({
        otpLength: 6,
        expiresIn: 300,
        sendVerificationOnSignUp: requireEmailVerification,
        disableSignUp,
        async sendVerificationOTP({ email, otp, type }) {
          const labels: Record<string, string> = {
            "sign-in": "Your sign-in code",
            "email-verification": "Verify your email",
            "forget-password": "Your password reset code",
          };
          const label = labels[type] ?? "Your verification code";
          await sendEmail(
            env,
            email,
            `${label} — openma`,
            otpEmailHtml(otp, label),
            `${label}: ${otp}`,
          );
        },
      }),
    ] : [],
    socialProviders,
    database: drizzleAdapter(db, { provider: "sqlite", schema }),
    trustedOrigins: ["*"],
    // Cross-subdomain session cookies. Hosted sets AUTH_COOKIE_DOMAIN
    // to ".openma.ai" so the cookie minted on app.openma.ai is also
    // sent on requests to openma.ai (apex landing) — lets the marketing
    // site show "logged in as X" without re-auth. Self-hosters leaving
    // the var unset get default per-host scoping.
    //
    // AUTH_COOKIE_NAME (optional, recommended for non-prod envs that
    // share the openma.ai parent domain): override the session-token
    // cookie name so a browser used against both prod (.openma.ai) and
    // staging (.staging.openma.dev) doesn't end up with two same-named
    // cookies — browsers send both, server reads the first, and the
    // wrong-env token defeats sign-in.
    ...(env.AUTH_COOKIE_DOMAIN
      ? {
          advanced: {
            crossSubDomainCookies: {
              enabled: true,
              domain: env.AUTH_COOKIE_DOMAIN,
            },
            defaultCookieAttributes: {
              domain: env.AUTH_COOKIE_DOMAIN,
              sameSite: "lax" as const,
              secure: true,
            },
            ...(env.AUTH_COOKIE_NAME
              ? {
                  cookies: {
                    session_token: { name: env.AUTH_COOKIE_NAME },
                  },
                }
              : {}),
          },
        }
      : {}),
    user: {
      additionalFields: {
        tenantId: { type: "string", required: false },
        role: { type: "string", required: false, defaultValue: "member" },
      },
    },
    databaseHooks: {
      user: {
        create: {
          after: async (user) => {
            try {
              await ensureTenant(env, user.id, user.name, user.email);
            } catch (err) {
              // Don't block sign-up on tenant creation — auth.ts has a self-heal
              // path that will retry on first authenticated request. Log so the
              // failure is visible.
              console.error("user.create.after: ensureTenant failed", {
                user_id: user.id,
                err: err instanceof Error ? err.message : String(err),
              });
            }
          },
        },
      },
    },
  });
}

/**
 * Look up a user's tenantId from D1.
 *
 * Returns the user.tenantId column (legacy "default tenant"). For
 * multi-tenant aware code paths, prefer listMemberships() — this helper
 * only returns the user's first/default tenant.
 */
export async function getTenantId(db: SqlClient | D1Database, userId: string): Promise<string | null> {
  const result = await sqlClientFromD1(db)
    .prepare("SELECT tenantId FROM user WHERE id = ?")
    .bind(userId)
    .first<{ tenantId: string | null }>();
  return result?.tenantId ?? null;
}

/**
 * List every tenant the user belongs to. Returns one row per membership
 * with role; empty array when the user has no memberships (shouldn't
 * happen post-signup but defended).
 *
 * Joined against `tenant` so callers get display names without a second
 * roundtrip. The query order is stable (created_at ASC then id ASC) so
 * UI lists don't reshuffle on repeat fetches.
 */
export async function listMemberships(
  db: SqlClient | D1Database,
  userId: string,
): Promise<Array<{ id: string; name: string; role: string; created_at: number }>> {
  const { results } = await sqlClientFromD1(db)
    .prepare(
      `SELECT t.id AS id, t.name AS name, m.role AS role, m.created_at AS created_at
         FROM membership m
         JOIN tenant t ON t.id = m.tenant_id
        WHERE m.user_id = ?
        ORDER BY m.created_at ASC, t.id ASC`,
    )
    .bind(userId)
    .all<{ id: string; name: string; role: string; created_at: number }>();
  return results ?? [];
}

/**
 * Verify a (user, tenant) membership exists. Hot-path call used by the
 * auth middleware on every cookie-authenticated request — small enough
 * that a single primary-key lookup is fine.
 */
export async function hasMembership(
  db: SqlClient | D1Database,
  userId: string,
  tenantId: string,
): Promise<boolean> {
  const row = await sqlClientFromD1(db)
    .prepare("SELECT 1 AS one FROM membership WHERE user_id = ? AND tenant_id = ? LIMIT 1")
    .bind(userId, tenantId)
    .first<{ one: number }>();
  return row !== null;
}

/**
 * Ensure the user has a tenant; create one on demand if not. Idempotent —
 * concurrent invocations with the same userId may race on tenant creation
 * but only one wins, the loser re-reads and returns the existing tenantId.
 *
 * Used by:
 *   - databaseHooks.user.create.after (sign-up path)
 *   - apps/main/src/auth.ts cookie path (self-heal for legacy users whose
 *     sign-up predated this hook, or whose hook-time INSERT failed silently)
 *
 * Writes:
 *   - `tenant`     row in env.MAIN_DB (global control plane, not sharded)
 *   - `tenant_shard` row in env.ROUTER_DB (assigns this tenant to a shard
 *      via least-loaded placement)
 *   - `user.tenantId` UPDATE in env.MAIN_DB
 *   - `membership` row in env.MAIN_DB
 *
 * Shard assignment MUST land before the user's first authenticated request,
 * otherwise tenantDbMiddleware finds no tenant_shard row and falls back to
 * MAIN_DB defaultBinding. The fallback is then cached for the isolate's
 * lifetime — wrong-shard reads/writes follow until worker restart. Doing
 * the assign here (synchronously inside the signup path) closes that race.
 */
export async function ensureTenant(
  env: Env,
  userId: string,
  userName: string | null | undefined,
  userEmail: string | null | undefined,
): Promise<string> {
  const db = env.MAIN_DB;
  const existing = await getTenantId(db, userId);
  if (existing) return existing;

  const firstMembership = () =>
    db
      .prepare(
        "SELECT tenant_id, role FROM membership WHERE user_id = ? ORDER BY created_at ASC, tenant_id ASC LIMIT 1",
      )
      .bind(userId)
      .first<{ tenant_id: string; role: string }>();

  // Shard assignment.
  //
  // Single-D1 mode (auto-detected when AUTH_DB_01 binding isn't present):
  // there's only one D1 to assign to. Skip the shard_pool query — a fresh
  // self-host has no rows there yet — and write the tenant_shard row
  // directly with the MAIN_DB binding name. ROUTER_DB falls back to
  // MAIN_DB itself in this mode, so the row lives in the same DB as the
  // tenant data — fine for single-D1 deployments.
  //
  // Multi-shard mode (openma.ai's --env production): pickShardForNewTenant
  // returns the open shard with lowest tenant_count; null when no shards
  // open → fall back to AUTH_DB_00 (= shard 0, the original openma-auth)
  // so signup never blocks on shard-pool exhaustion.
  const envBag = env as unknown as Record<string, unknown>;
  const isSingleD1 = !envBag.AUTH_DB_01;
  const controlPlaneDb = env.ROUTER_DB ?? env.MAIN_DB;
  const sameControlPlaneDb = !env.ROUTER_DB || env.ROUTER_DB === env.MAIN_DB;
  const tenantShardDirectory = createCfTenantShardDirectoryService({ controlPlaneDb });

  const ensureShardAssigned = async (tenantId: string): Promise<void> => {
    const existingShard = await tenantShardDirectory.get(tenantId);
    if (existingShard) return;

    const nowMs = Date.now();
    if (isSingleD1) {
      await tenantShardDirectory.assign({ tenantId, bindingName: "MAIN_DB" });
      return;
    }

    const shardPool = createCfShardPoolService({ controlPlaneDb });
    const pick = await shardPool.pickShardForNewTenant();
    const bindingName = pick?.bindingName ?? "AUTH_DB_00";
    // Only the caller whose INSERT OR IGNORE wins the tenant_shard PK may
    // increment shard_pool.tenant_count, preventing double-counting under races.
    const inserted = await controlPlaneDb
      .prepare(
        "INSERT OR IGNORE INTO tenant_shard (tenant_id, binding_name, created_at) VALUES (?, ?, ?)",
      )
      .bind(tenantId, bindingName, nowMs)
      .run();
    if ((inserted.meta?.changes ?? 0) > 0) {
      await shardPool.incrementTenantCount(bindingName);
    }
  };

  // If the user already has a membership (e.g. accepted an invitation before
  // user.tenantId was populated, or a racing multi-shard caller already
  // committed the membership row), ensure shard routing lands BEFORE exposing
  // user.tenantId so subsequent requests never miss tenant_shard.
  const existingMembership = await firstMembership();
  if (existingMembership) {
    await ensureShardAssigned(existingMembership.tenant_id);
    await db
      .prepare('UPDATE "user" SET tenantId = ?, role = ? WHERE id = ? AND tenantId IS NULL')
      .bind(existingMembership.tenant_id, existingMembership.role, userId)
      .run();
    return (await getTenantId(db, userId)) ?? existingMembership.tenant_id;
  }

  const tenantId = `tn_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
  const now = Math.floor(Date.now() / 1000);
  const nowMs = Date.now();
  // Display name resolution, in priority order:
  //   1. user.name        (email/password signup with fallback, Google profile)
  //   2. email local-part (OTP signup, social signups w/o name claim)
  //   3. literal "User"   (truly empty signup — shouldn't happen, but defensive)
  // Never produces "'s workspace" — that bug came from blindly substituting
  // an empty name into the template.
  const trimmedName = (userName ?? "").trim();
  const emailPrefix = (userEmail ?? "").split("@")[0]?.trim() ?? "";
  const display = trimmedName || emailPrefix || "User";
  const tenantName = `${display}'s workspace`;

  // Atomically create at most one default workspace for this user. D1 runs
  // db.batch() inside a single serialized SQLite transaction: if another caller
  // already created a membership or populated user.tenantId, the conditional
  // INSERT writes 0 rows and dependent statements no-op; if a later statement
  // fails, the entire batch rolls back with no orphan tenant or shard row.
  const statements: D1PreparedStatement[] = [
    db
      .prepare(
        `INSERT INTO tenant (id, name, createdAt, updatedAt)
         SELECT ?, ?, ?, ?
         WHERE NOT EXISTS (SELECT 1 FROM membership WHERE user_id = ?)
           AND NOT EXISTS (SELECT 1 FROM "user" WHERE id = ? AND tenantId IS NOT NULL)`,
      )
      .bind(tenantId, tenantName, now, now, userId, userId),
    db
      .prepare(
        `INSERT INTO membership (user_id, tenant_id, role, created_at)
         SELECT ?, id, 'owner', ?
         FROM tenant
         WHERE id = ?`,
      )
      .bind(userId, now, tenantId),
  ];

  if (isSingleD1 && sameControlPlaneDb) {
    // Single-D1: tenant_shard and user.tenantId commit in the same transaction.
    statements.push(
      db
        .prepare(
          `INSERT OR IGNORE INTO tenant_shard (tenant_id, binding_name, created_at)
           SELECT id, 'MAIN_DB', ?
           FROM tenant
           WHERE id = ?`,
        )
        .bind(nowMs, tenantId),
      db
        .prepare(
          `UPDATE "user"
           SET tenantId = ?, role = 'owner'
           WHERE id = ?
             AND tenantId IS NULL
             AND EXISTS (SELECT 1 FROM tenant WHERE id = ?)`,
        )
        .bind(tenantId, userId, tenantId),
    );
  }

  await db.batch(statements);

  const settledTenantId = await getTenantId(db, userId);
  if (settledTenantId) {
    if (!isSingleD1 || !sameControlPlaneDb) {
      await ensureShardAssigned(settledTenantId);
    }
    return settledTenantId;
  }

  const winningMembership = await firstMembership();
  if (!winningMembership) {
    throw new Error("Workspace provisioning did not create a membership");
  }

  // In multi-shard mode (or when a concurrent membership won the race while
  // user.tenantId was still NULL), assign the shard BEFORE publishing
  // user.tenantId so auth middleware never routes ahead of tenant_shard.
  await ensureShardAssigned(winningMembership.tenant_id);
  await db
    .prepare('UPDATE "user" SET tenantId = ?, role = ? WHERE id = ? AND tenantId IS NULL')
    .bind(winningMembership.tenant_id, winningMembership.role, userId)
    .run();
  return (await getTenantId(db, userId)) ?? winningMembership.tenant_id;
}
