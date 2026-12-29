import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import {
  ConsoleApiError,
  ConsoleAuthSessionFsm,
  ConsoleResourceSyncFsm,
  type ConsoleApiClient,
  createControlPlaneStore,
  createKernelResourcesStore,
  makeApiKeyAuthPluginLayer,
  makeOidcPkceAuthPluginLayer,
  materializeSharedAuthLayer,
} from "../src/index.ts";

describe("ILVM Console AuthSession & ResourceSync Effect-TS Stores (INV-S21, INV-S22, INV-L20, INV-L21)", () => {
  it("console_auth_session_ilvm_single_flight_refresh_and_epoch_fenced_logout", async () => {
    // 1. Direct ILVM anti-vacuity checks on generated `console_auth_session_v1`
    const brokenNoCreds = ConsoleAuthSessionFsm.checkInvariants({
      ...ConsoleAuthSessionFsm.initialState(),
      phase: "Authenticated",
      kind: "ApiKey",
      auth_epoch: 1,
      has_credentials: false,
    });
    expect(brokenNoCreds?.id).toBe("INV_CAS_AUTH_REQUIRES_CREDS_AND_EPOCH");

    const brokenOidcNoPkce = ConsoleAuthSessionFsm.checkInvariants({
      ...ConsoleAuthSessionFsm.initialState(),
      phase: "Authenticated",
      kind: "OidcPkce",
      auth_epoch: 1,
      has_credentials: true,
      pkce_state_verified: false,
    });
    expect(brokenOidcNoPkce?.id).toBe("INV_CAS_OIDC_PKCE_STATE_VERIFIED");

    // 2. Concurrent near-expiry `getHeaders` triggers SINGLE-FLIGHT refresh (1 HTTP call, NOT 3!)
    let fakeNow = 1_770_000_000_000;
    let refreshCalls = 0;
    let resolveSlowRefresh!: (res: Response) => void;

    const slowFetch: typeof fetch = async () => {
      refreshCalls += 1;
      return new Promise<Response>((resolve) => {
        resolveSlowRefresh = resolve;
      });
    };

    const shared = materializeSharedAuthLayer(
      makeOidcPkceAuthPluginLayer({
        issuerUrl: "https://idp.openma.test",
        clientId: "console",
        initialToken: "tok_initial",
        initialRefreshToken: "rt_1",
        initialExpiresAtMs: fakeNow + 30_000, // inside 60s skew -> triggers refresh
        nowMs: () => fakeNow,
        fetchImpl: slowFetch,
      }),
    );

    expect(shared.api.getAuthSnapshot().state.phase).toBe("Authenticated");

    const p1 = Effect.runPromise(shared.api.getHeaders);
    const p2 = Effect.runPromise(shared.api.getHeaders);
    const p3 = Effect.runPromise(shared.api.getHeaders);

    // Allow microtasks to enter single-flight refresh
    await new Promise((r) => setTimeout(r, 10));
    expect(refreshCalls).toBe(1);
    expect(shared.api.getAuthSnapshot().state.phase).toBe("Refreshing");
    expect(shared.api.getAuthSnapshot().state.refresh_inflight).toBe(true);

    resolveSlowRefresh(
      new Response(
        JSON.stringify({
          access_token: "tok_rotated_1",
          refresh_token: "rt_2",
          expires_in: 3600,
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );

    const [h1, h2, h3] = await Promise.all([p1, p2, p3]);
    expect(h1.authorization).toBe("Bearer tok_rotated_1");
    expect(h2.authorization).toBe("Bearer tok_rotated_1");
    expect(h3.authorization).toBe("Bearer tok_rotated_1");
    expect(shared.api.getAuthSnapshot().state.phase).toBe("Authenticated");

    // 3. Epoch-fenced logout: signOut while a second refresh is in flight MUST NEVER resurrect session!
    fakeNow += 3_570_000; // enter skew window again
    const racingRefresh = Effect.runPromise(shared.api.getHeaders.pipe(Effect.flip));
    await new Promise((r) => setTimeout(r, 10));
    expect(refreshCalls).toBe(2);

    // User clicks Sign out while refresh #2 is still pending on the wire
    await Effect.runPromise(shared.api.signOut);
    expect(shared.api.getAuthSnapshot().state.phase).toBe("SignedOut");
    expect(shared.api.getAuthSnapshot().session).toBeNull();

    // Delayed HTTP 200 arrives from the old refresh -> MUST be fenced and discarded!
    resolveSlowRefresh(
      new Response(
        JSON.stringify({
          access_token: "tok_zombie",
          refresh_token: "rt_zombie",
          expires_in: 3600,
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );

    const fencedErr = await racingRefresh;
    expect(fencedErr._tag).toBe("AuthPluginError");
    expect(shared.api.getAuthSnapshot().state.phase).toBe("SignedOut");
    expect(shared.api.getAuthSnapshot().session).toBeNull();
    expect(shared.api.getAuthSnapshot().state.has_credentials).toBe(false);
  });

  it("console_resource_sync_ilvm_epoch_fencing_ambiguous_halt_and_logout_purge", async () => {
    // 1. Direct ILVM anti-vacuity checks on generated `console_resource_sync_v1`
    const brokenNoAuthData = ConsoleResourceSyncFsm.checkInvariants({
      ...ConsoleResourceSyncFsm.initialState(),
      auth_active: false,
      has_snapshot: true,
      phase: "Ready",
    });
    expect(brokenNoAuthData?.id).toBe("INV_CRS_NO_DATA_WITHOUT_AUTH");

    const brokenStaleReady = ConsoleResourceSyncFsm.checkInvariants({
      ...ConsoleResourceSyncFsm.initialState(),
      auth_active: true,
      has_snapshot: true,
      sync_epoch: 2,
      applied_epoch: 1,
      phase: "Ready",
    });
    expect(brokenStaleReady?.id).toBe("INV_CRS_READY_MATCHES_EPOCH");

    // 2. ControlPlaneStore: Ambiguous 503 mutation parks store in Stale, blocks blind retry,
    //    reconciles cleanly, and purges cached tenant data on sign-out!
    const sharedAuth = materializeSharedAuthLayer(
      makeApiKeyAuthPluginLayer({ apiKey: "oma_key", workspaceId: "ws_a" }),
    );
    let createCalls = 0;
    let shouldFail503 = true;

    const mockClient = {
      listAgents: Effect.succeed([
        {
          workspace_id: "ws_a",
          agent_id: "agt_1",
          name: "Existing Agent",
          version: 1,
          provider: "anthropic",
          model: "claude-sonnet-4-6",
          harness: "pomdp-shielded",
          spec: {},
          created_at_ms: 1000,
          updated_at_ms: 1000,
        },
      ]),
      listSessions: Effect.succeed([]),
      listBonds: Effect.succeed([]),
      createAgent: () =>
        Effect.suspend(() => {
          createCalls += 1;
          if (shouldFail503) {
            return Effect.fail(
              new ConsoleApiError({
                status: 503,
                code: "upstream_timeout",
                message: "gateway timeout",
              }),
            );
          }
          return Effect.succeed({
            workspace_id: "ws_a",
            agent_id: "agt_2",
            name: "New Agent",
            version: 1,
            provider: "anthropic",
            model: "claude-sonnet-4-6",
            harness: "pomdp-shielded",
            spec: {},
            created_at_ms: 2000,
            updated_at_ms: 2000,
          });
        }),
      createSession: () => Effect.die("unused"),
    } as unknown as ConsoleApiClient;

    const cp = createControlPlaneStore({
      authLayer: sharedAuth.layer,
      client: mockClient,
      autoRefresh: false,
    });

    const okRefresh = await cp.refresh();
    expect(okRefresh).toBe(true);
    expect(cp.getState().syncPhase).toBe("Ready");
    expect(cp.getState().agents.length).toBe(1);

    // 503 mutation triggers ILVM Ambiguous -> parks in Stale (`ambiguousMutation: true`)
    const failedCreate = await cp.createAgent({
      name: "New Agent",
      provider: "anthropic",
      model: "claude-sonnet-4-6",
    });
    expect(failedCreate).toBeNull();
    expect(cp.getState().syncPhase).toBe("Stale");
    expect(cp.getState().ambiguousMutation).toBe(true);
    expect(createCalls).toBe(1);

    // Blind retry while Stale MUST be rejected locally without hitting the server!
    shouldFail503 = false;
    const blockedRetry = await cp.createAgent({
      name: "New Agent",
      provider: "anthropic",
      model: "claude-sonnet-4-6",
    });
    expect(blockedRetry).toBeNull();
    expect(createCalls).toBe(1);

    // Reconcile clears Stale -> Ready and unlocks mutations again
    const reconciled = await cp.reconcile();
    expect(reconciled).toBe(true);
    expect(cp.getState().syncPhase).toBe("Ready");
    expect(cp.getState().ambiguousMutation).toBe(false);

    const createdAfterReconcile = await cp.createAgent({
      name: "New Agent",
      provider: "anthropic",
      model: "claude-sonnet-4-6",
    });
    expect(createdAfterReconcile?.agent_id).toBe("agt_2");
    expect(createCalls).toBe(2);

    // Purge on sign-out wipes tenant cache AND advances syncEpoch (`INV_CRS_NO_DATA_WITHOUT_AUTH`)
    const epochBeforePurge = cp.getState().syncEpoch;
    cp.purge();
    expect(cp.getState().syncPhase).toBe("Empty");
    expect(cp.getState().agents).toEqual([]);
    expect(cp.getState().syncEpoch).toBeGreaterThan(epochBeforePurge);

    // 3. KernelResourcesStore: purge clears vaults and advances syncEpoch cleanly
    const resStore = createKernelResourcesStore({
      authLayer: sharedAuth.layer,
    });
    await resStore.createVault({ name: "Tenant A Secret Vault" });
    expect(resStore.getState().vaults.length).toBe(1);
    resStore.purge();
    expect(resStore.getState().vaults).toEqual([]);
    expect(resStore.getState().syncPhase).toBe("Empty");
  });
});
