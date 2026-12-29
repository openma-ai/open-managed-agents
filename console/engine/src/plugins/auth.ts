import { Context, Data, Effect, Layer, SubscriptionRef } from "effect";

export interface AuthSession {
  readonly kind: string;
  readonly workspaceId: string;
  readonly subjectId: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly expiresAtMs?: number;
  readonly refreshToken?: string;
  readonly requestCredentials?: RequestCredentials;
  readonly metadata?: Readonly<Record<string, string>>;
}

export class AuthPluginError extends Data.TaggedError("AuthPluginError")<{
  readonly code:
    | "UNAUTHENTICATED"
    | "EXPIRED"
    | "INVALID_CREDENTIALS"
    | "NETWORK_ERROR"
    | "STATE_MISMATCH";
  readonly message: string;
}> {}

export interface AuthPluginDescriptor {
  readonly id: string;
  readonly label: string;
  readonly supportsInteractiveLogin: boolean;
}

export interface AuthPluginApi {
  readonly descriptor: AuthPluginDescriptor;
  readonly sessionRef: SubscriptionRef.SubscriptionRef<AuthSession | null>;
  readonly getHeaders: Effect.Effect<Readonly<Record<string, string>>, AuthPluginError>;
  readonly signIn: (
    credentials: Readonly<Record<string, string>>,
  ) => Effect.Effect<AuthSession, AuthPluginError>;
  readonly signOut: Effect.Effect<void>;
}

/**
 * First-class AuthPlugin boundary for Console v2.
 * Core engine never couples to any specific identity vendor or UI framework.
 */
export class AuthPlugin extends Context.Tag("@openma/console-engine/AuthPlugin")<
  AuthPlugin,
  AuthPluginApi
>() {}

/**
 * Materializes a live shared `AuthPluginApi` + memoized `Layer.succeed(AuthPlugin, api)`
 * so all Console stores (`ControlPlaneStore`, `KernelResourcesStore`, `SessionStreamEngine`)
 * and interactive login UIs share the exact same reactive `SubscriptionRef<AuthSession | null>`.
 */
export function materializeSharedAuthLayer(layer: Layer.Layer<AuthPlugin>): {
  readonly api: AuthPluginApi;
  readonly layer: Layer.Layer<AuthPlugin>;
} {
  const ctx = Effect.runSync(Effect.scoped(Layer.build(layer)));
  const api = Context.get(ctx, AuthPlugin);
  return {
    api,
    layer: Layer.succeed(AuthPlugin, api),
  };
}

export interface PkcePair {
  readonly verifier: string;
  readonly challenge: string;
  readonly method: "S256";
}

function bytesToBase64Url(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i += 1) {
    bin += String.fromCharCode(bytes[i]!);
  }
  return globalThis.btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function decodeJwtPayloadUnsafe(token: string): Record<string, unknown> | null {
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  try {
    const norm = parts[1]!.replace(/-/g, "+").replace(/_/g, "/");
    const pad = norm.length % 4 === 0 ? "" : "=".repeat(4 - (norm.length % 4));
    const bin = globalThis.atob(norm + pad);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
    const decoded = new TextDecoder().decode(bytes);
    const parsed = JSON.parse(decoded);
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/**
 * Generates an RFC 7636 OAuth2 / OIDC PKCE verifier + S256 challenge using Web Crypto.
 */
export async function generatePkcePair(): Promise<PkcePair> {
  const raw = new Uint8Array(32);
  globalThis.crypto.getRandomValues(raw);
  const verifier = bytesToBase64Url(raw);
  const digest = await globalThis.crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(verifier),
  );
  const challenge = bytesToBase64Url(new Uint8Array(digest));
  return { verifier, challenge, method: "S256" };
}

/**
 * Builds a standards-compliant OIDC Authorization Code + PKCE (`S256`) URL.
 */
export function buildOidcAuthorizeUrl(opts: {
  readonly authorizationEndpoint: string;
  readonly clientId: string;
  readonly redirectUri: string;
  readonly state: string;
  readonly codeChallenge: string;
  readonly scope?: string;
  readonly nonce?: string;
  readonly extraParams?: Readonly<Record<string, string>>;
}): string {
  const url = new URL(opts.authorizationEndpoint);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", opts.clientId);
  url.searchParams.set("redirect_uri", opts.redirectUri);
  url.searchParams.set("scope", opts.scope ?? "openid profile email offline_access");
  url.searchParams.set("state", opts.state);
  url.searchParams.set("code_challenge", opts.codeChallenge);
  url.searchParams.set("code_challenge_method", "S256");
  if (opts.nonce) url.searchParams.set("nonce", opts.nonce);
  if (opts.extraParams) {
    for (const [k, v] of Object.entries(opts.extraParams)) {
      url.searchParams.set(k, v);
    }
  }
  return url.toString();
}

/**
 * Minimal zero-dependency built-in AuthPlugin (`x-api-key`).
 * Enterprise deployments can swap this Layer for OIDC PKCE, BFF HttpOnly Cookie Auth, or custom SSO.
 */
export const makeApiKeyAuthPluginLayer = (initial?: {
  readonly apiKey: string;
  readonly workspaceId?: string;
}): Layer.Layer<AuthPlugin> =>
  Layer.effect(
    AuthPlugin,
    Effect.gen(function* () {
      const initialSession: AuthSession | null = initial?.apiKey
        ? {
            kind: "api_key",
            workspaceId: initial.workspaceId ?? "default",
            subjectId: "api-key-user",
            headers: {
              "x-api-key": initial.apiKey,
              ...(initial.workspaceId ? { "x-openma-workspace": initial.workspaceId } : {}),
            },
          }
        : null;
      const sessionRef = yield* SubscriptionRef.make<AuthSession | null>(initialSession);

      return {
        descriptor: {
          id: "builtin-api-key",
          label: "API Key",
          supportsInteractiveLogin: true,
        },
        sessionRef,
        getHeaders: Effect.gen(function* () {
          const current = yield* SubscriptionRef.get(sessionRef);
          if (current === null) {
            return yield* Effect.fail(
              new AuthPluginError({
                code: "UNAUTHENTICATED",
                message: "No API key configured",
              }),
            );
          }
          return current.headers;
        }),
        signIn: (credentials) =>
          Effect.gen(function* () {
            const key = credentials.apiKey?.trim() ?? "";
            if (key.length === 0) {
              return yield* Effect.fail(
                new AuthPluginError({
                  code: "INVALID_CREDENTIALS",
                  message: "API key cannot be empty",
                }),
              );
            }
            const workspaceId = credentials.workspaceId?.trim() || "default";
            const next: AuthSession = {
              kind: "api_key",
              workspaceId,
              subjectId: "api-key-user",
              headers: {
                "x-api-key": key,
                "x-openma-workspace": workspaceId,
              },
            };
            yield* SubscriptionRef.set(sessionRef, next);
            return next;
          }),
        signOut: SubscriptionRef.set(sessionRef, null),
      };
    }),
  );

export interface OidcPkceAuthPluginConfig {
  readonly issuerUrl: string;
  readonly clientId: string;
  readonly redirectUri?: string;
  readonly authorizationEndpoint?: string;
  readonly tokenEndpoint?: string;
  readonly revocationEndpoint?: string;
  readonly scope?: string;
  readonly initialToken?: string;
  readonly initialRefreshToken?: string;
  readonly initialExpiresAtMs?: number;
  readonly workspaceId?: string;
  readonly subjectId?: string;
  readonly refreshSkewMs?: number;
  readonly descriptorId?: string;
  readonly fetchImpl?: typeof fetch;
  readonly nowMs?: () => number;
}

/**
 * Production OIDC Authorization Code + PKCE (`S256`) + Just-In-Time Refresh Token AuthPlugin.
 * Supports:
 *  - Authorization Code + PKCE exchange (`signIn({ code, state, expectedState, codeVerifier })`)
 *  - Direct JWT / Bearer token sign-in (`signIn({ accessToken, refreshToken?, expiresAtMs? })`)
 *  - Automatic refresh-token rotation inside `getHeaders` before token expiry
 *  - Zero external auth SDKs (100% pure Effect-TS + Web Standard Fetch/Crypto)
 */
export const makeOidcPkceAuthPluginLayer = (
  config: OidcPkceAuthPluginConfig,
): Layer.Layer<AuthPlugin> =>
  Layer.effect(
    AuthPlugin,
    Effect.gen(function* () {
      const issuerBase = config.issuerUrl.replace(/\/+$/, "");
      const tokenEndpoint = config.tokenEndpoint ?? `${issuerBase}/oauth/token`;
      const fetcher = config.fetchImpl ?? globalThis.fetch;
      const nowMs = config.nowMs ?? (() => Date.now());
      const refreshSkewMs = config.refreshSkewMs ?? 60_000;

      const buildSessionFromToken = (args: {
        readonly accessToken: string;
        readonly refreshToken?: string;
        readonly expiresAtMs?: number;
        readonly workspaceId?: string;
        readonly subjectId?: string;
      }): AuthSession => {
        const claims = decodeJwtPayloadUnsafe(args.accessToken);
        const claimSub = typeof claims?.sub === "string" ? claims.sub.trim() : "";
        const claimWs =
          typeof claims?.workspace_id === "string"
            ? claims.workspace_id.trim()
            : typeof claims?.org_id === "string"
              ? claims.org_id.trim()
              : "";
        const claimExpMs =
          typeof claims?.exp === "number" && Number.isFinite(claims.exp)
            ? claims.exp * 1000
            : undefined;
        const workspaceId = args.workspaceId?.trim() || claimWs || config.workspaceId || "default";
        const subjectId = args.subjectId?.trim() || claimSub || config.subjectId || "oidc-user";
        return {
          kind: "oidc_bearer",
          workspaceId,
          subjectId,
          expiresAtMs: args.expiresAtMs ?? claimExpMs,
          refreshToken: args.refreshToken,
          headers: {
            authorization: `Bearer ${args.accessToken}`,
            "x-openma-workspace": workspaceId,
          },
          metadata: {
            issuer: config.issuerUrl,
            clientId: config.clientId,
          },
        };
      };

      const initialSession: AuthSession | null = config.initialToken
        ? buildSessionFromToken({
            accessToken: config.initialToken,
            refreshToken: config.initialRefreshToken,
            expiresAtMs: config.initialExpiresAtMs,
            workspaceId: config.workspaceId,
            subjectId: config.subjectId,
          })
        : null;
      const sessionRef = yield* SubscriptionRef.make<AuthSession | null>(initialSession);

      const postTokenEndpoint = (
        params: Record<string, string>,
        workspaceOverride?: string,
        fallbackRefreshToken?: string,
      ): Effect.Effect<AuthSession, AuthPluginError> =>
        Effect.tryPromise({
          try: async () => {
            const body = new URLSearchParams(params);
            const res = await fetcher(tokenEndpoint, {
              method: "POST",
              headers: { "content-type": "application/x-www-form-urlencoded" },
              body: body.toString(),
            });
            const text = await res.text();
            let parsed: Record<string, unknown> = {};
            if (text.length > 0) {
              try {
                parsed = JSON.parse(text) as Record<string, unknown>;
              } catch {
                parsed = {};
              }
            }
            if (!res.ok) {
              const desc =
                (typeof parsed.error_description === "string" && parsed.error_description) ||
                (typeof parsed.error === "string" && parsed.error) ||
                `OIDC token endpoint HTTP ${res.status}`;
              throw new AuthPluginError({
                code: res.status === 401 || res.status === 400 ? "INVALID_CREDENTIALS" : "NETWORK_ERROR",
                message: desc,
              });
            }
            const accessToken =
              typeof parsed.access_token === "string" ? parsed.access_token.trim() : "";
            if (!accessToken) {
              throw new AuthPluginError({
                code: "INVALID_CREDENTIALS",
                message: "OIDC token response did not include access_token",
              });
            }
            const expiresInSec =
              typeof parsed.expires_in === "number" && Number.isFinite(parsed.expires_in)
                ? parsed.expires_in
                : undefined;
            const nextRefresh =
              typeof parsed.refresh_token === "string" && parsed.refresh_token.trim().length > 0
                ? parsed.refresh_token.trim()
                : fallbackRefreshToken;
            return buildSessionFromToken({
              accessToken,
              refreshToken: nextRefresh,
              expiresAtMs: expiresInSec !== undefined ? nowMs() + expiresInSec * 1000 : undefined,
              workspaceId: workspaceOverride,
            });
          },
          catch: (err) => {
            if (err instanceof AuthPluginError) return err;
            return new AuthPluginError({
              code: "NETWORK_ERROR",
              message: err instanceof Error ? err.message : String(err),
            });
          },
        });

      return {
        descriptor: {
          id: config.descriptorId ?? "plugin-oidc-pkce",
          label: `OIDC (${config.clientId})`,
          supportsInteractiveLogin: true,
        },
        sessionRef,
        getHeaders: Effect.gen(function* () {
          const current = yield* SubscriptionRef.get(sessionRef);
          if (current === null) {
            return yield* Effect.fail(
              new AuthPluginError({
                code: "UNAUTHENTICATED",
                message: `OIDC session not established for issuer ${config.issuerUrl}`,
              }),
            );
          }
          if (
            current.expiresAtMs !== undefined &&
            nowMs() + refreshSkewMs >= current.expiresAtMs
          ) {
            if (!current.refreshToken) {
              yield* SubscriptionRef.set(sessionRef, null);
              return yield* Effect.fail(
                new AuthPluginError({
                  code: "EXPIRED",
                  message: "OIDC access token expired and no refresh_token is available",
                }),
              );
            }
            const refreshed = yield* postTokenEndpoint(
              {
                grant_type: "refresh_token",
                client_id: config.clientId,
                refresh_token: current.refreshToken,
              },
              current.workspaceId,
              current.refreshToken,
            ).pipe(
              Effect.mapError(
                (err) =>
                  new AuthPluginError({
                    code: "EXPIRED",
                    message: `OIDC token refresh failed: ${err.message}`,
                  }),
              ),
            );
            yield* SubscriptionRef.set(sessionRef, refreshed);
            return refreshed.headers;
          }
          return current.headers;
        }),
        signIn: (credentials) =>
          Effect.gen(function* () {
            const code = credentials.code?.trim() ?? "";
            if (code.length > 0) {
              const expectedState = credentials.expectedState?.trim() ?? "";
              const actualState = credentials.state?.trim() ?? "";
              if (expectedState.length > 0 && actualState !== expectedState) {
                return yield* Effect.fail(
                  new AuthPluginError({
                    code: "STATE_MISMATCH",
                    message: "OIDC authorization callback state mismatch (possible CSRF)",
                  }),
                );
              }
              const params: Record<string, string> = {
                grant_type: "authorization_code",
                client_id: config.clientId,
                code,
                redirect_uri:
                  credentials.redirectUri?.trim() ||
                  config.redirectUri ||
                  `${issuerBase}/callback`,
              };
              const verifier = credentials.codeVerifier?.trim() ?? "";
              if (verifier.length > 0) params.code_verifier = verifier;
              const next = yield* postTokenEndpoint(params, credentials.workspaceId);
              yield* SubscriptionRef.set(sessionRef, next);
              return next;
            }

            const refreshOnly = credentials.refreshToken?.trim() ?? "";
            const directToken = credentials.accessToken?.trim() ?? "";
            if (directToken.length === 0 && refreshOnly.length > 0) {
              const next = yield* postTokenEndpoint(
                {
                  grant_type: "refresh_token",
                  client_id: config.clientId,
                  refresh_token: refreshOnly,
                },
                credentials.workspaceId,
                refreshOnly,
              );
              yield* SubscriptionRef.set(sessionRef, next);
              return next;
            }

            if (directToken.length === 0) {
              return yield* Effect.fail(
                new AuthPluginError({
                  code: "INVALID_CREDENTIALS",
                  message: "OIDC signIn requires accessToken, authorization code, or refreshToken",
                }),
              );
            }
            const parsedExp = credentials.expiresAtMs ? Number(credentials.expiresAtMs) : undefined;
            const next = buildSessionFromToken({
              accessToken: directToken,
              refreshToken: refreshOnly || undefined,
              expiresAtMs:
                parsedExp !== undefined && Number.isFinite(parsedExp) ? parsedExp : undefined,
              workspaceId: credentials.workspaceId,
              subjectId: credentials.subjectId,
            });
            yield* SubscriptionRef.set(sessionRef, next);
            return next;
          }),
        signOut: Effect.gen(function* () {
          const current = yield* SubscriptionRef.get(sessionRef);
          yield* SubscriptionRef.set(sessionRef, null);
          if (config.revocationEndpoint && current?.refreshToken) {
            yield* Effect.tryPromise({
              try: async () => {
                await fetcher(config.revocationEndpoint!, {
                  method: "POST",
                  headers: { "content-type": "application/x-www-form-urlencoded" },
                  body: new URLSearchParams({
                    client_id: config.clientId,
                    token: current.refreshToken!,
                  }).toString(),
                });
              },
              catch: () => undefined,
            }).pipe(Effect.ignore);
          }
        }),
      };
    }),
  );

/**
 * Backwards-compatible OIDC / Cookie AuthPlugin alias delegating to `makeOidcPkceAuthPluginLayer`.
 */
export const makeOidcCookieAuthPluginLayer = (config: {
  readonly issuerUrl: string;
  readonly clientId: string;
  readonly initialToken?: string;
  readonly workspaceId?: string;
  readonly subjectId?: string;
}): Layer.Layer<AuthPlugin> =>
  makeOidcPkceAuthPluginLayer({
    ...config,
    descriptorId: "plugin-oidc-cookie",
  });

export interface BffCookieAuthPluginConfig {
  /** Origin of the BFF / Auth gateway (e.g. `""` for same-origin or `"https://console.example.com"`). */
  readonly baseUrl: string;
  /** Session introspection endpoint (default `"/api/auth/get-session"`, also supports `"/v1/auth/session"`). */
  readonly sessionPath?: string;
  /** Interactive credential sign-in endpoint (default `"/api/auth/sign-in/email"`). */
  readonly signInPath?: string;
  /** Session sign-out endpoint (default `"/api/auth/sign-out"`). */
  readonly signOutPath?: string;
  readonly workspaceId?: string;
  readonly label?: string;
  readonly initialSession?: {
    readonly subjectId: string;
    readonly workspaceId?: string;
  } | null;
  readonly fetchImpl?: typeof fetch;
}

/**
 * Zero-dependency HttpOnly Cookie BFF AuthPlugin.
 * Speaks standard cookie-based BFF endpoints (`/api/auth/get-session`, `/api/auth/sign-in/email`,
 * `/api/auth/sign-out`, or OpenMA's `/v1/auth/session`) with `credentials: "include"` so raw
 * session cookies NEVER enter JavaScript memory.
 */
export const makeBffCookieAuthPluginLayer = (
  config: BffCookieAuthPluginConfig,
): Layer.Layer<AuthPlugin> =>
  Layer.effect(
    AuthPlugin,
    Effect.gen(function* () {
      const base = config.baseUrl.replace(/\/+$/, "");
      const sessionPath = config.sessionPath ?? "/api/auth/get-session";
      const signInPath = config.signInPath ?? "/api/auth/sign-in/email";
      const signOutPath = config.signOutPath ?? "/api/auth/sign-out";
      const fetcher = config.fetchImpl ?? globalThis.fetch;

      const makeSession = (subjectId: string, workspaceId: string): AuthSession => ({
        kind: "bff_cookie",
        workspaceId,
        subjectId,
        requestCredentials: "include",
        headers: {
          "x-openma-workspace": workspaceId,
        },
        metadata: {
          bffBaseUrl: base || "same-origin",
        },
      });

      const parsePrincipalFromBffPayload = (
        payload: unknown,
        fallbackWs?: string,
      ): AuthSession | null => {
        if (!payload || typeof payload !== "object") return null;
        const obj = payload as Record<string, unknown>;
        // Format A: OpenMA `/v1/auth/session` -> { authenticated, subject_id, workspace_id }
        if (typeof obj.subject_id === "string" && obj.subject_id.trim().length > 0) {
          const ws =
            (typeof obj.workspace_id === "string" && obj.workspace_id.trim()) ||
            fallbackWs ||
            config.workspaceId ||
            "default";
          return makeSession(obj.subject_id.trim(), ws);
        }
        // Format B: Standard Cookie BFF `/api/auth/get-session` -> { user: { id, email }, session: { activeOrganizationId } }
        const user =
          obj.user && typeof obj.user === "object" ? (obj.user as Record<string, unknown>) : null;
        const sess =
          obj.session && typeof obj.session === "object"
            ? (obj.session as Record<string, unknown>)
            : null;
        if (user) {
          const subjectId =
            (typeof user.id === "string" && user.id.trim()) ||
            (typeof user.email === "string" && user.email.trim()) ||
            "";
          if (subjectId) {
            const ws =
              (typeof sess?.activeOrganizationId === "string" &&
                sess.activeOrganizationId.trim()) ||
              (typeof sess?.workspaceId === "string" && sess.workspaceId.trim()) ||
              fallbackWs ||
              config.workspaceId ||
              "default";
            return makeSession(subjectId, ws);
          }
        }
        return null;
      };

      const initialSession: AuthSession | null = config.initialSession
        ? makeSession(
            config.initialSession.subjectId,
            config.initialSession.workspaceId ?? config.workspaceId ?? "default",
          )
        : null;
      const sessionRef = yield* SubscriptionRef.make<AuthSession | null>(initialSession);

      const probeCookieSession = (
        workspaceOverride?: string,
      ): Effect.Effect<AuthSession, AuthPluginError> =>
        Effect.tryPromise({
          try: async () => {
            const res = await fetcher(`${base}${sessionPath}`, {
              method: "GET",
              credentials: "include",
              headers: workspaceOverride ? { "x-openma-workspace": workspaceOverride } : undefined,
            });
            if (!res.ok) {
              throw new AuthPluginError({
                code: "UNAUTHENTICATED",
                message: `BFF session probe returned HTTP ${res.status}`,
              });
            }
            const data = await res.json();
            const parsed = parsePrincipalFromBffPayload(data, workspaceOverride);
            if (!parsed) {
              throw new AuthPluginError({
                code: "UNAUTHENTICATED",
                message: "No active BFF cookie session",
              });
            }
            return parsed;
          },
          catch: (err) => {
            if (err instanceof AuthPluginError) return err;
            return new AuthPluginError({
              code: "NETWORK_ERROR",
              message: err instanceof Error ? err.message : String(err),
            });
          },
        });

      return {
        descriptor: {
          id: "plugin-bff-cookie",
          label: config.label ?? "Session Cookie (BFF)",
          supportsInteractiveLogin: true,
        },
        sessionRef,
        getHeaders: Effect.gen(function* () {
          const current = yield* SubscriptionRef.get(sessionRef);
          if (current !== null) return current.headers;
          // Auto-adopt existing HttpOnly cookie session on page reload
          const probed = yield* probeCookieSession(config.workspaceId);
          yield* SubscriptionRef.set(sessionRef, probed);
          return probed.headers;
        }),
        signIn: (credentials) =>
          Effect.gen(function* () {
            const email = credentials.email?.trim() ?? "";
            const password = credentials.password ?? "";
            const workspaceOverride = credentials.workspaceId?.trim() || config.workspaceId;

            if (email.length === 0 && password.length === 0) {
              const probed = yield* probeCookieSession(workspaceOverride);
              yield* SubscriptionRef.set(sessionRef, probed);
              return probed;
            }
            if (email.length === 0 || password.length === 0) {
              return yield* Effect.fail(
                new AuthPluginError({
                  code: "INVALID_CREDENTIALS",
                  message: "Both email and password are required for BFF sign-in",
                }),
              );
            }

            const signedIn = yield* Effect.tryPromise({
              try: async () => {
                const res = await fetcher(`${base}${signInPath}`, {
                  method: "POST",
                  credentials: "include",
                  headers: { "content-type": "application/json" },
                  body: JSON.stringify({ email, password }),
                });
                const text = await res.text();
                let parsed: unknown = null;
                if (text.length > 0) {
                  try {
                    parsed = JSON.parse(text);
                  } catch {
                    parsed = null;
                  }
                }
                if (!res.ok) {
                  const errMsg =
                    parsed && typeof parsed === "object" && "message" in parsed
                      ? String((parsed as { message: unknown }).message)
                      : `BFF sign-in HTTP ${res.status}`;
                  throw new AuthPluginError({
                    code: res.status === 401 || res.status === 403 ? "INVALID_CREDENTIALS" : "NETWORK_ERROR",
                    message: errMsg,
                  });
                }
                return parsePrincipalFromBffPayload(parsed, workspaceOverride);
              },
              catch: (err) => {
                if (err instanceof AuthPluginError) return err;
                return new AuthPluginError({
                  code: "NETWORK_ERROR",
                  message: err instanceof Error ? err.message : String(err),
                });
              },
            });

            const finalSession =
              signedIn ?? (yield* probeCookieSession(workspaceOverride));
            yield* SubscriptionRef.set(sessionRef, finalSession);
            return finalSession;
          }),
        signOut: Effect.gen(function* () {
          yield* SubscriptionRef.set(sessionRef, null);
          yield* Effect.tryPromise({
            try: async () => {
              await fetcher(`${base}${signOutPath}`, {
                method: "POST",
                credentials: "include",
                headers: { "content-type": "application/json" },
                body: "{}",
              });
            },
            catch: () => undefined,
          }).pipe(Effect.ignore);
        }),
      };
    }),
  );
