import { Context, Data, Effect, Either, Layer, SubscriptionRef } from "effect";
import {
  initialMachine,
  type AuthKind,
  type ConsoleAuthSession,
  type ConsoleAuthSessionAsyncPort,
  type EffectOutcome,
  type Input,
  type Machine,
} from "../generated/console_auth_session_v1.ts";
import {
  ConsoleAuthSessionPortTag,
  driveEffect,
  stepEffect,
} from "../generated/console_auth_session_v1_effect.ts";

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

export interface AuthMachineSnapshot {
  readonly state: ConsoleAuthSession;
  readonly session: AuthSession | null;
  readonly runtimeEpoch: number;
  readonly lastError: string | null;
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
  readonly authSnapshotRef: SubscriptionRef.SubscriptionRef<AuthMachineSnapshot>;
  readonly getAuthSnapshot: () => AuthMachineSnapshot;
  readonly subscribeAuth: (listener: () => void) => () => void;
  readonly getHeaders: Effect.Effect<Readonly<Record<string, string>>, AuthPluginError>;
  readonly signIn: (
    credentials: Readonly<Record<string, string>>,
  ) => Effect.Effect<AuthSession, AuthPluginError>;
  readonly signOut: Effect.Effect<void>;
  readonly reconcileAmbiguous: Effect.Effect<void, AuthPluginError>;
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
 * and interactive login UIs share the exact same reactive `SubscriptionRef` state.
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

interface IlvmAuthDriverHooks {
  readonly descriptor: AuthPluginDescriptor;
  readonly authKind: Exclude<AuthKind, "Unset">;
  readonly initialSession: AuthSession | null;
  readonly unauthenticatedMessage: string;
  readonly executeSignIn: (
    credentials: Readonly<Record<string, string>>,
  ) => Effect.Effect<{ readonly session: AuthSession; readonly pkceOk: boolean }, AuthPluginError>;
  readonly needsRefresh?: (session: AuthSession) => boolean;
  readonly executeRefresh?: (
    current: AuthSession,
  ) => Effect.Effect<AuthSession, AuthPluginError>;
  readonly executeAutoAdoptOnGetHeaders?: () => Effect.Effect<AuthSession, AuthPluginError>;
  readonly executeSignOut?: (current: AuthSession | null) => Effect.Effect<void>;
  readonly executeProbe?: () => Effect.Effect<boolean>;
}

/**
 * Unified Effect-TS + ILVM AuthSession driver (`console_auth_session_v1_effect`, `INV-S21`, `INV-L20`).
 * Every sign-in, single-flight refresh, expiry, sign-out, and ambiguous reconciliation flows
 * strictly through ILVM `driveEffect(..., "FailFast")` with monotonic `runtimeEpoch` fencing
 * so stale in-flight refreshes can NEVER resurrect a signed-out session.
 */
function buildIlvmAuthPlugin(
  hooks: IlvmAuthDriverHooks,
): Effect.Effect<AuthPluginApi> {
  return Effect.gen(function* () {
    let machine: Machine = initialMachine();
    let runtimeEpoch = 0;
    let lastError: string | null = null;
    let inflightRefresh: Promise<AuthSession> | null = null;
    const listeners = new Set<() => void>();

    const sessionRef = yield* SubscriptionRef.make<AuthSession | null>(null);
    const makeSnapshot = (session: AuthSession | null): AuthMachineSnapshot => ({
      state: machine.state,
      session,
      runtimeEpoch,
      lastError,
    });
    const authSnapshotRef = yield* SubscriptionRef.make<AuthMachineSnapshot>(makeSnapshot(null));

    const publish = (session: AuthSession | null) =>
      Effect.gen(function* () {
        yield* SubscriptionRef.set(sessionRef, session);
        yield* SubscriptionRef.set(authSnapshotRef, makeSnapshot(session));
        for (const l of listeners) l();
      });

    const publishSync = (session: AuthSession | null) => {
      Effect.runSync(SubscriptionRef.set(sessionRef, session));
      Effect.runSync(SubscriptionRef.set(authSnapshotRef, makeSnapshot(session)));
      for (const l of listeners) l();
    };

    const runIlvm = (
      input: Input,
      port: ConsoleAuthSessionAsyncPort,
    ): Effect.Effect<Machine, AuthPluginError> =>
      driveEffect(machine, input, 16, "FailFast").pipe(
        Effect.provide(Layer.succeed(ConsoleAuthSessionPortTag, port)),
        Effect.map((r) => r.machine),
        Effect.mapError(
          (err) =>
            new AuthPluginError({
              code: "INVALID_CREDENTIALS",
              message: `ILVM auth transition rejected (${err.code}): ${err.message}`,
            }),
        ),
      );

    // Seed initial authenticated session synchronously through ILVM `stepEffect` (`FailFast`)
    // so `materializeSharedAuthLayer` stays 100% synchronous while enforcing every invariant from t=0!
    if (hooks.initialSession !== null) {
      runtimeEpoch = 1;
      const s1 = yield* stepEffect(
        machine,
        { kind: "StartBeginSignIn", req_kind: hooks.authKind, pkce_ok: true },
        "FailFast",
      ).pipe(Effect.orDie);
      const s2 = yield* stepEffect(
        s1.machine,
        { kind: "Resume", outcome: { kind: "PerformSignInOk", value: true } },
        "FailFast",
      ).pipe(Effect.orDie);
      machine = s2.machine;
      yield* publish(hooks.initialSession);
    }

    const doSignInWithSession = (
      credentials: Readonly<Record<string, string>>,
      directEffect?: Effect.Effect<
        { readonly session: AuthSession; readonly pkceOk: boolean },
        AuthPluginError
      >,
    ): Effect.Effect<AuthSession, AuthPluginError> =>
      Effect.gen(function* () {
        // Re-anchor bounded BFS auth_epoch when signing in again after prior sign-out or expiry
        if (
          machine.state.phase === "Authenticated" ||
          machine.state.auth_epoch >= 2 ||
          machine.state.ambiguous_op
        ) {
          machine = initialMachine();
        }
        const capturedEpoch = ++runtimeEpoch;
        lastError = null;
        let resolvedSession: AuthSession | null = null;
        let caughtErr: AuthPluginError | null = null;

        // Pre-validate PKCE CSRF state before entering ILVM `StartBeginSignIn` so state mismatch
        // fails closed identically at both the protocol guard and Effect error channel!
        const pkceStateMismatch =
          hooks.authKind === "OidcPkce" &&
          Boolean(credentials.code?.trim()) &&
          Boolean(credentials.expectedState?.trim()) &&
          credentials.state?.trim() !== credentials.expectedState?.trim();
        if (pkceStateMismatch) {
          const err = new AuthPluginError({
            code: "STATE_MISMATCH",
            message: "OIDC authorization callback state mismatch (possible CSRF)",
          });
          lastError = err.message;
          yield* publish(null);
          return yield* Effect.fail(err);
        }

        const port: ConsoleAuthSessionAsyncPort = {
          execute: async (eff): Promise<EffectOutcome> => {
            if (eff.kind !== "PerformSignIn") return { kind: "Rejected" };
            machine = { ...machine, state: { ...machine.state, phase: "SigningIn" } };
            publishSync(null);
            const outcome = await Effect.runPromise(
              Effect.either(directEffect ?? hooks.executeSignIn(credentials)),
            );
            if (Either.isRight(outcome)) {
              if (capturedEpoch !== runtimeEpoch) {
                return { kind: "Rejected" };
              }
              resolvedSession = outcome.right.session;
              return { kind: "PerformSignInOk", value: true };
            }
            caughtErr = outcome.left;
            return outcome.left.code === "NETWORK_ERROR"
              ? { kind: "Ambiguous" }
              : { kind: "Rejected" };
          },
        };

        const nextMachine = yield* runIlvm(
          {
            kind: "StartBeginSignIn",
            req_kind: hooks.authKind,
            pkce_ok: true,
          },
          port,
        );
        if (capturedEpoch !== runtimeEpoch) {
          return yield* Effect.fail(
            new AuthPluginError({
              code: "UNAUTHENTICATED",
              message: "Sign-in superseded by a newer sign-in or sign-out",
            }),
          );
        }
        machine = nextMachine;
        if (machine.state.phase === "Authenticated" && resolvedSession !== null) {
          lastError = null;
          yield* publish(resolvedSession);
          return resolvedSession;
        }
        const finalErr =
          caughtErr ??
          new AuthPluginError({
            code: "INVALID_CREDENTIALS",
            message: "Authentication rejected",
          });
        lastError = finalErr.message;
        yield* publish(null);
        return yield* Effect.fail(finalErr);
      });

    const runSingleFlightRefresh = (
      current: AuthSession,
    ): Effect.Effect<AuthSession, AuthPluginError> =>
      Effect.tryPromise({
        try: async () => {
          if (inflightRefresh) return inflightRefresh;
          const capturedEpoch = runtimeEpoch;
          const promise = (async () => {
            if (!hooks.executeRefresh) {
              throw new AuthPluginError({
                code: "EXPIRED",
                message: "Session expired and refresh is not configured",
              });
            }
            let refreshedSession: AuthSession | null = null;
            let refreshErr: AuthPluginError | null = null;

            const port: ConsoleAuthSessionAsyncPort = {
              execute: async (eff): Promise<EffectOutcome> => {
                if (eff.kind !== "PerformRefreshToken") return { kind: "Rejected" };
                machine = {
                  ...machine,
                  state: { ...machine.state, phase: "Refreshing", refresh_inflight: true },
                };
                publishSync(current);
                const outcome = await Effect.runPromise(
                  Effect.either(hooks.executeRefresh!(current)),
                );
                if (Either.isRight(outcome)) {
                  if (capturedEpoch !== runtimeEpoch) {
                    // Epoch fenced: signOut occurred while refresh was in flight!
                    return { kind: "Rejected" };
                  }
                  refreshedSession = outcome.right;
                  return { kind: "PerformRefreshTokenOk", value: true };
                }
                refreshErr = outcome.left;
                return outcome.left.code === "NETWORK_ERROR"
                  ? { kind: "Ambiguous" }
                  : { kind: "Rejected" };
              },
            };

            const nextMachine = await Effect.runPromise(
              runIlvm({ kind: "StartRefreshSession" }, port),
            );
            if (capturedEpoch !== runtimeEpoch) {
              throw new AuthPluginError({
                code: "UNAUTHENTICATED",
                message: "Token refresh fenced by sign-out",
              });
            }
            machine = nextMachine;
            if (machine.state.phase === "Authenticated" && refreshedSession !== null) {
              lastError = null;
              publishSync(refreshedSession);
              return refreshedSession;
            }
            const err =
              refreshErr ??
              new AuthPluginError({
                code: "EXPIRED",
                message: "Session token refresh failed",
              });
            lastError = err.message;
            publishSync(null);
            throw new AuthPluginError({
              code: "EXPIRED",
              message: err.message,
            });
          })();

          inflightRefresh = promise;
          try {
            return await promise;
          } finally {
            if (inflightRefresh === promise) {
              inflightRefresh = null;
            }
          }
        },
        catch: (err) =>
          err instanceof AuthPluginError
            ? err
            : new AuthPluginError({
                code: "EXPIRED",
                message: err instanceof Error ? err.message : String(err),
              }),
      });

    const getHeaders: Effect.Effect<Readonly<Record<string, string>>, AuthPluginError> =
      Effect.gen(function* () {
        const current = yield* SubscriptionRef.get(sessionRef);
        if (current === null) {
          if (hooks.executeAutoAdoptOnGetHeaders) {
            const adopted = yield* doSignInWithSession(
              {},
              hooks
                .executeAutoAdoptOnGetHeaders()
                .pipe(Effect.map((session) => ({ session, pkceOk: true }))),
            );
            return adopted.headers;
          }
          return yield* Effect.fail(
            new AuthPluginError({
              code: "UNAUTHENTICATED",
              message: hooks.unauthenticatedMessage,
            }),
          );
        }

        if (hooks.needsRefresh?.(current)) {
          if (!hooks.executeRefresh || !current.refreshToken) {
            if (machine.state.phase === "Authenticated" && !machine.state.ambiguous_op) {
              machine = yield* runIlvm(
                { kind: "StartMarkExpired" },
                { execute: async () => ({ kind: "Rejected" }) },
              ).pipe(Effect.orElseSucceed(() => initialMachine()));
            }
            const err = new AuthPluginError({
              code: "EXPIRED",
              message: "OIDC access token expired and no refresh_token is available",
            });
            lastError = err.message;
            yield* publish(null);
            return yield* Effect.fail(err);
          }
          const refreshed = yield* runSingleFlightRefresh(current);
          return refreshed.headers;
        }
        return current.headers;
      });

    const signOut: Effect.Effect<void> = Effect.gen(function* () {
      const previous = yield* SubscriptionRef.get(sessionRef);
      runtimeEpoch += 1;
      inflightRefresh = null;
      lastError = null;

      if (
        (machine.state.phase === "Authenticated" || machine.state.phase === "Expired") &&
        !machine.state.ambiguous_op &&
        machine.state.auth_epoch < 3
      ) {
        const port: ConsoleAuthSessionAsyncPort = {
          execute: async (eff): Promise<EffectOutcome> => {
            if (eff.kind !== "PerformSignOut") return { kind: "Rejected" };
            if (hooks.executeSignOut) {
              try {
                await Effect.runPromise(hooks.executeSignOut(previous));
              } catch {
                return { kind: "Ambiguous" };
              }
            }
            return { kind: "PerformSignOutOk", value: true };
          },
        };
        machine = yield* runIlvm({ kind: "StartSignOut" }, port).pipe(
          Effect.orElseSucceed(() => initialMachine()),
        );
      } else {
        machine = initialMachine();
        if (hooks.executeSignOut) {
          yield* hooks.executeSignOut(previous).pipe(Effect.ignore);
        }
      }
      yield* publish(null);
    });

    const reconcileAmbiguous: Effect.Effect<void, AuthPluginError> = Effect.gen(function* () {
      if (!machine.state.ambiguous_op) return;
      const port: ConsoleAuthSessionAsyncPort = {
        execute: async (eff): Promise<EffectOutcome> => {
          if (eff.kind !== "ProbeAuthSession") return { kind: "Rejected" };
          if (!hooks.executeProbe) return { kind: "ProbeAuthSessionOk", value: false };
          try {
            const ok = await Effect.runPromise(hooks.executeProbe());
            return { kind: "ProbeAuthSessionOk", value: ok };
          } catch {
            return { kind: "Rejected" };
          }
        },
      };
      machine = yield* runIlvm({ kind: "StartReconcileAmbiguous" }, port);
      lastError = null;
      yield* publish(null);
    });

    return {
      descriptor: hooks.descriptor,
      sessionRef,
      authSnapshotRef,
      getAuthSnapshot: () => Effect.runSync(SubscriptionRef.get(authSnapshotRef)),
      subscribeAuth: (listener) => {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
      getHeaders,
      signIn: (credentials) => doSignInWithSession(credentials),
      signOut,
      reconcileAmbiguous,
    };
  });
}

/**
 * Minimal zero-dependency built-in AuthPlugin (`x-api-key`), backed by ILVM `console_auth_session_v1_effect`.
 */
export const makeApiKeyAuthPluginLayer = (initial?: {
  readonly apiKey: string;
  readonly workspaceId?: string;
}): Layer.Layer<AuthPlugin> =>
  Layer.effect(
    AuthPlugin,
    buildIlvmAuthPlugin({
      descriptor: {
        id: "builtin-api-key",
        label: "API Key",
        supportsInteractiveLogin: true,
      },
      authKind: "ApiKey",
      unauthenticatedMessage: "No API key configured",
      initialSession: initial?.apiKey
        ? {
            kind: "api_key",
            workspaceId: initial.workspaceId ?? "default",
            subjectId: "api-key-user",
            headers: {
              "x-api-key": initial.apiKey,
              ...(initial.workspaceId ? { "x-openma-workspace": initial.workspaceId } : {}),
            },
          }
        : null,
      executeSignIn: (credentials) =>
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
          return {
            pkceOk: true,
            session: {
              kind: "api_key",
              workspaceId,
              subjectId: "api-key-user",
              headers: {
                "x-api-key": key,
                "x-openma-workspace": workspaceId,
              },
            },
          };
        }),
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
 * Production OIDC Authorization Code + PKCE (`S256`) + Single-Flight Refresh Token AuthPlugin,
 * formally backed by ILVM `console_auth_session_v1_effect` (`INV-S21`, `INV-L20`).
 */
export const makeOidcPkceAuthPluginLayer = (
  config: OidcPkceAuthPluginConfig,
): Layer.Layer<AuthPlugin> =>
  Layer.effect(
    AuthPlugin,
    Effect.suspend(() => {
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
                code:
                  res.status === 401 || res.status === 400
                    ? "INVALID_CREDENTIALS"
                    : "NETWORK_ERROR",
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
              expiresAtMs:
                expiresInSec !== undefined ? nowMs() + expiresInSec * 1000 : undefined,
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

      return buildIlvmAuthPlugin({
        descriptor: {
          id: config.descriptorId ?? "plugin-oidc-pkce",
          label: `OIDC (${config.clientId})`,
          supportsInteractiveLogin: true,
        },
        authKind: "OidcPkce",
        unauthenticatedMessage: `OIDC session not established for issuer ${config.issuerUrl}`,
        initialSession: config.initialToken
          ? buildSessionFromToken({
              accessToken: config.initialToken,
              refreshToken: config.initialRefreshToken,
              expiresAtMs: config.initialExpiresAtMs,
              workspaceId: config.workspaceId,
              subjectId: config.subjectId,
            })
          : null,
        needsRefresh: (current) =>
          current.expiresAtMs !== undefined && nowMs() + refreshSkewMs >= current.expiresAtMs,
        executeRefresh: (current) =>
          postTokenEndpoint(
            {
              grant_type: "refresh_token",
              client_id: config.clientId,
              refresh_token: current.refreshToken!,
            },
            current.workspaceId,
            current.refreshToken,
          ),
        executeSignIn: (credentials) =>
          Effect.gen(function* () {
            const code = credentials.code?.trim() ?? "";
            if (code.length > 0) {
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
              const session = yield* postTokenEndpoint(params, credentials.workspaceId);
              return { session, pkceOk: true };
            }

            const refreshOnly = credentials.refreshToken?.trim() ?? "";
            const directToken = credentials.accessToken?.trim() ?? "";
            if (directToken.length === 0 && refreshOnly.length > 0) {
              const session = yield* postTokenEndpoint(
                {
                  grant_type: "refresh_token",
                  client_id: config.clientId,
                  refresh_token: refreshOnly,
                },
                credentials.workspaceId,
                refreshOnly,
              );
              return { session, pkceOk: true };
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
            return {
              pkceOk: true,
              session: buildSessionFromToken({
                accessToken: directToken,
                refreshToken: refreshOnly || undefined,
                expiresAtMs:
                  parsedExp !== undefined && Number.isFinite(parsedExp) ? parsedExp : undefined,
                workspaceId: credentials.workspaceId,
                subjectId: credentials.subjectId,
              }),
            };
          }),
        executeSignOut: (current) => {
          if (!config.revocationEndpoint || !current?.refreshToken) return Effect.void;
          return Effect.tryPromise({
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
        },
      });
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
  readonly baseUrl: string;
  readonly sessionPath?: string;
  readonly signInPath?: string;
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
 * Zero-dependency HttpOnly Cookie BFF AuthPlugin, formally backed by ILVM
 * `console_auth_session_v1_effect` (`INV-S21`, `INV-L20`).
 */
export const makeBffCookieAuthPluginLayer = (
  config: BffCookieAuthPluginConfig,
): Layer.Layer<AuthPlugin> =>
  Layer.effect(
    AuthPlugin,
    Effect.suspend(() => {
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
        if (typeof obj.subject_id === "string" && obj.subject_id.trim().length > 0) {
          const ws =
            (typeof obj.workspace_id === "string" && obj.workspace_id.trim()) ||
            fallbackWs ||
            config.workspaceId ||
            "default";
          return makeSession(obj.subject_id.trim(), ws);
        }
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

      const probeCookieSession = (
        workspaceOverride?: string,
      ): Effect.Effect<AuthSession, AuthPluginError> =>
        Effect.tryPromise({
          try: async () => {
            const res = await fetcher(`${base}${sessionPath}`, {
              method: "GET",
              credentials: "include",
              headers: workspaceOverride
                ? { "x-openma-workspace": workspaceOverride }
                : undefined,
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

      return buildIlvmAuthPlugin({
        descriptor: {
          id: "plugin-bff-cookie",
          label: config.label ?? "Session Cookie (BFF)",
          supportsInteractiveLogin: true,
        },
        authKind: "BffCookie",
        unauthenticatedMessage: "No active BFF cookie session",
        initialSession: config.initialSession
          ? makeSession(
              config.initialSession.subjectId,
              config.initialSession.workspaceId ?? config.workspaceId ?? "default",
            )
          : null,
        executeAutoAdoptOnGetHeaders: () => probeCookieSession(config.workspaceId),
        executeSignIn: (credentials) =>
          Effect.gen(function* () {
            const email = credentials.email?.trim() ?? "";
            const password = credentials.password ?? "";
            const workspaceOverride = credentials.workspaceId?.trim() || config.workspaceId;

            if (email.length === 0 && password.length === 0) {
              const probed = yield* probeCookieSession(workspaceOverride);
              return { session: probed, pkceOk: true };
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
                    code:
                      res.status === 401 || res.status === 403
                        ? "INVALID_CREDENTIALS"
                        : "NETWORK_ERROR",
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
            return { session: finalSession, pkceOk: true };
          }),
        executeSignOut: () =>
          Effect.tryPromise({
            try: async () => {
              await fetcher(`${base}${signOutPath}`, {
                method: "POST",
                credentials: "include",
                headers: { "content-type": "application/json" },
                body: "{}",
              });
            },
            catch: () => undefined,
          }).pipe(Effect.ignore),
        executeProbe: () =>
          probeCookieSession(config.workspaceId).pipe(
            Effect.map(() => true),
            Effect.orElseSucceed(() => false),
          ),
      });
    }),
  );
