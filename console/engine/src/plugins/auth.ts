import { Context, Data, Effect, Layer, SubscriptionRef } from "effect";

export interface AuthSession {
  readonly kind: string;
  readonly workspaceId: string;
  readonly subjectId: string;
  readonly headers: Readonly<Record<string, string>>;
}

export class AuthPluginError extends Data.TaggedError("AuthPluginError")<{
  readonly code: "UNAUTHENTICATED" | "EXPIRED" | "INVALID_CREDENTIALS";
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
  readonly signIn: (credentials: Readonly<Record<string, string>>) => Effect.Effect<AuthSession, AuthPluginError>;
  readonly signOut: Effect.Effect<void>;
}

/**
 * First-class AuthPlugin boundary for Console v2.
 * Core engine never couples to Better Auth or any specific identity vendor.
 */
export class AuthPlugin extends Context.Tag("@openma/console-engine/AuthPlugin")<
  AuthPlugin,
  AuthPluginApi
>() {}

/**
 * Minimal zero-dependency built-in AuthPlugin (`x-api-key`).
 * Enterprise deployments can swap this Layer for OIDC, Rust BFF Cookie Auth, or custom SSO.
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
            headers: { "x-api-key": initial.apiKey },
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
            const next: AuthSession = {
              kind: "api_key",
              workspaceId: credentials.workspaceId?.trim() || "default",
              subjectId: "api-key-user",
              headers: { "x-api-key": key },
            };
            yield* SubscriptionRef.set(sessionRef, next);
            return next;
          }),
        signOut: SubscriptionRef.set(sessionRef, null),
      };
    }),
  );
