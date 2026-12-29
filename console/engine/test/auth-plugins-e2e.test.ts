import http from "node:http";
import { createHash } from "node:crypto";
import { Effect, SubscriptionRef } from "effect";
import { describe, expect, it } from "vitest";
import {
  buildOidcAuthorizeUrl,
  generatePkcePair,
  makeApiKeyAuthPluginLayer,
  makeBffCookieAuthPluginLayer,
  makeConsoleApiClient,
  makeOidcPkceAuthPluginLayer,
  materializeSharedAuthLayer,
} from "../src/index.ts";

function makeFakeJwt(claims: Record<string, unknown>): string {
  const b64url = (v: unknown) =>
    Buffer.from(JSON.stringify(v), "utf8")
      .toString("base64")
      .replace(/\+/g, "-")
      .replace(/\//g, "_")
      .replace(/=+$/g, "");
  return `${b64url({ alg: "HS256", typ: "JWT" })}.${b64url(claims)}.sig_placeholder`;
}

describe("Production AuthPlugins E2E (API Key + OIDC PKCE + HttpOnly Cookie BFF)", () => {
  it("supports RFC 7636 PKCE S256, state CSRF rejection, code exchange, auto refresh_token rotation, and revocation over live HTTP", async () => {
    const pkce = await generatePkcePair();
    expect(pkce.method).toBe("S256");
    const expectedChallenge = createHash("sha256")
      .update(pkce.verifier)
      .digest("base64url");
    expect(pkce.challenge).toBe(expectedChallenge);

    const authUrl = new URL(
      buildOidcAuthorizeUrl({
        authorizationEndpoint: "https://idp.openma.ai/authorize",
        clientId: "openma-console",
        redirectUri: "https://console.openma.ai/auth/callback",
        state: "st_csrf_123",
        nonce: "n_456",
        codeChallenge: pkce.challenge,
      }),
    );
    expect(authUrl.searchParams.get("code_challenge")).toBe(pkce.challenge);
    expect(authUrl.searchParams.get("code_challenge_method")).toBe("S256");
    expect(authUrl.searchParams.get("state")).toBe("st_csrf_123");

    let fakeNowMs = 1_770_000_000_000;
    const token1 = makeFakeJwt({
      sub: "oidc_alice",
      org_id: "ws_oidc",
      exp: Math.floor((fakeNowMs + 120_000) / 1000),
    });
    const token2 = makeFakeJwt({
      sub: "oidc_alice",
      org_id: "ws_oidc",
      exp: Math.floor((fakeNowMs + 3_600_000) / 1000),
    });
    const revokedTokens: string[] = [];
    let refreshCalls = 0;

    const server = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const rawBody = Buffer.concat(chunks).toString("utf8");

      if (req.method === "POST" && req.url === "/oauth/token") {
        const params = new URLSearchParams(rawBody);
        if (params.get("grant_type") === "authorization_code") {
          expect(params.get("code")).toBe("code_valid_777");
          expect(params.get("code_verifier")).toBe(pkce.verifier);
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              access_token: token1,
              refresh_token: "rt_first",
              expires_in: 120,
            }),
          );
          return;
        }
        if (params.get("grant_type") === "refresh_token") {
          refreshCalls += 1;
          expect(params.get("refresh_token")).toBe("rt_first");
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              access_token: token2,
              refresh_token: "rt_second",
              expires_in: 3600,
            }),
          );
          return;
        }
      }

      if (req.method === "POST" && req.url === "/oauth/revoke") {
        const params = new URLSearchParams(rawBody);
        revokedTokens.push(params.get("token") ?? "");
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ revoked: true }));
        return;
      }

      if (req.method === "GET" && req.url === "/v1/auth/session") {
        const auth = req.headers.authorization;
        if (auth === `Bearer ${token1}` || auth === `Bearer ${token2}`) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              authenticated: true,
              workspace_id: req.headers["x-openma-workspace"] ?? "default",
              subject_id: "oidc_alice",
              scopes: ["*"],
            }),
          );
          return;
        }
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { code: "unauthorized", message: "bad token" } }));
        return;
      }

      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address() as { port: number };
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    try {
      const shared = materializeSharedAuthLayer(
        makeOidcPkceAuthPluginLayer({
          issuerUrl: baseUrl,
          clientId: "openma-console",
          redirectUri: "https://console.openma.ai/auth/callback",
          tokenEndpoint: `${baseUrl}/oauth/token`,
          revocationEndpoint: `${baseUrl}/oauth/revoke`,
          nowMs: () => fakeNowMs,
        }),
      );

      // 1. CSRF state mismatch rejects fail-closed
      const mismatchErr = await Effect.runPromise(
        shared.api
          .signIn({
            code: "code_valid_777",
            state: "st_evil",
            expectedState: "st_csrf_123",
            codeVerifier: pkce.verifier,
          })
          .pipe(Effect.flip),
      );
      expect(mismatchErr.code).toBe("STATE_MISMATCH");

      // 2. Valid PKCE exchange establishes session and parses JWT sub/org_id claims
      const session1 = await Effect.runPromise(
        shared.api.signIn({
          code: "code_valid_777",
          state: "st_csrf_123",
          expectedState: "st_csrf_123",
          codeVerifier: pkce.verifier,
        }),
      );
      expect(session1.subjectId).toBe("oidc_alice");
      expect(session1.workspaceId).toBe("ws_oidc");
      expect(session1.headers.authorization).toBe(`Bearer ${token1}`);

      // 3. ConsoleApiClient hits live `/v1/auth/session` using shared auth layer
      const client = makeConsoleApiClient({ baseUrl });
      const introspect1 = await Effect.runPromise(
        client.getAuthSession.pipe(Effect.provide(shared.layer)),
      );
      expect(introspect1.authenticated).toBe(true);
      expect(introspect1.workspace_id).toBe("ws_oidc");

      // 4. Advance clock into refresh skew window -> getHeaders auto-rotates via refresh_token!
      fakeNowMs += 90_000;
      const introspect2 = await Effect.runPromise(
        client.getAuthSession.pipe(Effect.provide(shared.layer)),
      );
      expect(introspect2.authenticated).toBe(true);
      expect(refreshCalls).toBe(1);
      const afterRefresh = Effect.runSync(SubscriptionRef.get(shared.api.sessionRef));
      expect(afterRefresh?.headers.authorization).toBe(`Bearer ${token2}`);
      expect(afterRefresh?.refreshToken).toBe("rt_second");

      // 5. Sign-out revokes rotated refresh_token and clears shared session
      await Effect.runPromise(shared.api.signOut);
      expect(revokedTokens).toEqual(["rt_second"]);
      expect(Effect.runSync(SubscriptionRef.get(shared.api.sessionRef))).toBeNull();
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("supports HttpOnly Cookie BFF sign-in, credentials:include propagation, auto-probe on reload, and sign-out", async () => {
    let activeCookieSession: { id: string; email: string; workspaceId: string } | null = null;
    const seenCredentials: Array<RequestCredentials | undefined> = [];

    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      seenCredentials.push(init?.credentials);

      if (url.endsWith("/api/auth/sign-in/email") && init?.method === "POST") {
        const body = JSON.parse(String(init.body ?? "{}")) as {
          email?: string;
          password?: string;
        };
        if (body.email === "alice@openma.ai" && body.password === "s3cret!") {
          activeCookieSession = {
            id: "usr_bff_42",
            email: "alice@openma.ai",
            workspaceId: "ws_cookie_org",
          };
          return new Response(
            JSON.stringify({
              user: { id: activeCookieSession.id, email: activeCookieSession.email },
              session: { activeOrganizationId: activeCookieSession.workspaceId },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(JSON.stringify({ message: "Invalid password" }), { status: 401 });
      }

      if (url.endsWith("/api/auth/get-session") && init?.method === "GET") {
        if (!activeCookieSession) {
          return new Response(JSON.stringify(null), { status: 200 });
        }
        return new Response(
          JSON.stringify({
            user: { id: activeCookieSession.id, email: activeCookieSession.email },
            session: { activeOrganizationId: activeCookieSession.workspaceId },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }

      if (url.endsWith("/api/auth/sign-out") && init?.method === "POST") {
        activeCookieSession = null;
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }

      if (url.endsWith("/v1/auth/session") && init?.method === "GET") {
        if (!activeCookieSession || init?.credentials !== "include") {
          return new Response(JSON.stringify({ error: { code: "unauthorized" } }), { status: 401 });
        }
        return new Response(
          JSON.stringify({
            authenticated: true,
            workspace_id: activeCookieSession.workspaceId,
            subject_id: activeCookieSession.id,
            scopes: ["*"],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }

      return new Response("not found", { status: 404 });
    };

    const shared = materializeSharedAuthLayer(
      makeBffCookieAuthPluginLayer({
        baseUrl: "https://bff.openma.test",
        fetchImpl: mockFetch,
      }),
    );

    // 1. Wrong password fails with INVALID_CREDENTIALS
    const badErr = await Effect.runPromise(
      shared.api.signIn({ email: "alice@openma.ai", password: "wrong" }).pipe(Effect.flip),
    );
    expect(badErr.code).toBe("INVALID_CREDENTIALS");

    // 2. Valid email/password sets BFF cookie session with `requestCredentials: "include"`
    const sess = await Effect.runPromise(
      shared.api.signIn({ email: "alice@openma.ai", password: "s3cret!" }),
    );
    expect(sess.kind).toBe("bff_cookie");
    expect(sess.subjectId).toBe("usr_bff_42");
    expect(sess.workspaceId).toBe("ws_cookie_org");
    expect(sess.requestCredentials).toBe("include");

    // 3. ConsoleApiClient propagates `credentials: "include"` automatically
    const client = makeConsoleApiClient({
      baseUrl: "https://bff.openma.test",
      fetchImpl: mockFetch,
    });
    const info = await Effect.runPromise(client.getAuthSession.pipe(Effect.provide(shared.layer)));
    expect(info.authenticated).toBe(true);
    expect(info.subject_id).toBe("usr_bff_42");
    expect(seenCredentials.every((c) => c === "include")).toBe(true);

    // 4. Simulated page reload: fresh BFF plugin auto-adopts existing cookie via `/api/auth/get-session`
    const reloaded = materializeSharedAuthLayer(
      makeBffCookieAuthPluginLayer({
        baseUrl: "https://bff.openma.test",
        fetchImpl: mockFetch,
      }),
    );
    const reloadedInfo = await Effect.runPromise(
      client.getAuthSession.pipe(Effect.provide(reloaded.layer)),
    );
    expect(reloadedInfo.subject_id).toBe("usr_bff_42");

    // 5. Sign out clears BFF cookie session
    await Effect.runPromise(reloaded.api.signOut);
    expect(activeCookieSession).toBeNull();
  });

  it("shares reactive SubscriptionRef state across materializeSharedAuthLayer for ApiKeyAuthPlugin", async () => {
    const shared = materializeSharedAuthLayer(makeApiKeyAuthPluginLayer());
    const unauth = await Effect.runPromise(shared.api.getHeaders.pipe(Effect.flip));
    expect(unauth.code).toBe("UNAUTHENTICATED");

    await Effect.runPromise(shared.api.signIn({ apiKey: "oma_live_123", workspaceId: "ws_team" }));
    const hdrs = await Effect.runPromise(shared.api.getHeaders);
    expect(hdrs["x-api-key"]).toBe("oma_live_123");
    expect(hdrs["x-openma-workspace"]).toBe("ws_team");

    await Effect.runPromise(shared.api.signOut);
    const afterOut = await Effect.runPromise(shared.api.getHeaders.pipe(Effect.flip));
    expect(afterOut.code).toBe("UNAUTHENTICATED");
  });
});
