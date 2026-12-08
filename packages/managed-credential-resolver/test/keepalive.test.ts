import { describe, expect, it } from "vitest";
import { builtinSpecs, createSpecRegistry } from "@open-managed-agents/cap";
import type { Credential } from "@open-managed-agents/domain/credentials";
import { MemoryCredentialStore } from "../../credential-store-memory/src/index";
import {
  DEFAULT_OAUTH_KEEPALIVE_POLICY,
  ManagedCredentialResolver,
  createMemoryOAuthKeepaliveStateStore,
  evaluateKeepaliveEligibility,
  exchangeRefreshToken,
  refreshSpecForCredential,
  runOAuthKeepaliveSweep,
  type KeepaliveLeasePort,
  type ManagedCredentialResolverPorts,
} from "../src/index";

const registry = createSpecRegistry(builtinSpecs);

function mcpOAuthCred(overrides: Partial<Credential> & {
  accessToken?: string;
  refreshToken?: string | null;
  expiresAt?: string | null;
  tokenEndpointAuth?: { type: "none" } | { type: "client_secret_post"; clientSecret: string } | { type: "client_secret_basic"; clientSecret: string };
  resource?: string;
  scope?: string;
} = {}): Credential {
  const {
    accessToken = "mcp_access_1",
    refreshToken = "mcp_refresh_1",
    expiresAt = "2026-10-01T00:10:00.000Z",
    tokenEndpointAuth = { type: "client_secret_basic", clientSecret: "sec_123" },
    resource = "https://mcp.example.com/mcp",
    scope = "read write",
    ...rest
  } = overrides;
  return {
    id: rest.id ?? "c_mcp",
    vaultId: rest.vaultId ?? "vlt_1",
    archivedAt: rest.archivedAt ?? null,
    createdAt: rest.createdAt ?? "2026-09-20T00:00:00.000Z",
    updatedAt: rest.updatedAt ?? "2026-09-20T00:00:00.000Z",
    metadata: {},
    auth: {
      type: "mcp_oauth",
      mcpServerUrl: "https://mcp.example.com/mcp",
      accessToken,
      expiresAt,
      refresh: {
        clientId: "cid_mcp",
        refreshToken,
        tokenEndpoint: "https://auth.example.com/oauth/token",
        tokenEndpointAuth,
        resource,
        scope,
      },
    },
  };
}

function capCliCred(cliId: string, overrides: Partial<Credential> & {
  token?: string;
  refreshToken?: string | null;
  expiresAt?: string | null;
} = {}): Credential {
  const {
    token = `${cliId}_tok_1`,
    refreshToken = `${cliId}_ref_1`,
    expiresAt = "2026-10-01T00:05:00.000Z",
    ...rest
  } = overrides;
  return {
    id: rest.id ?? `c_${cliId}`,
    vaultId: rest.vaultId ?? "vlt_1",
    archivedAt: rest.archivedAt ?? null,
    createdAt: rest.createdAt ?? "2026-09-20T00:00:00.000Z",
    updatedAt: rest.updatedAt ?? "2026-09-20T00:00:00.000Z",
    metadata: {},
    auth: {
      type: "cap_cli",
      cliId,
      token,
      refreshToken,
      expiresAt,
    },
  };
}

describe("OAuth proactive keepalive (mcp_oauth + cap_cli)", () => {
  it("supports client_secret_basic, resource, and scope in exchangeRefreshToken", async () => {
    let seenHeaders: Headers | null = null;
    let seenBody = "";
    const result = await exchangeRefreshToken(
      {
        clock: { now: () => new Date("2026-10-01T00:00:00.000Z") },
        fetch: async (_url, init) => {
          seenHeaders = new Headers(init?.headers);
          seenBody = String(init?.body ?? "");
          return Response.json({
            access_token: "new_tok",
            refresh_token: "new_ref",
            expires_in: 3600,
          });
        },
      },
      {
        tokenEndpoint: "https://auth.example.com/oauth/token",
        refreshToken: "old_ref",
        clientId: "cid_mcp",
        clientSecret: "sec_123",
        tokenEndpointAuth: "client_secret_basic",
        resource: "https://mcp.example.com/mcp",
        scope: "read write",
      },
    );

    expect(result).toEqual({
      type: "issued",
      tokens: {
        accessToken: "new_tok",
        refreshToken: "new_ref",
        expiresAt: "2026-10-01T01:00:00.000Z",
      },
    });
    expect(seenHeaders!.get("authorization")).toBe(`Basic ${btoa("cid_mcp:sec_123")}`);
    expect(seenBody).not.toContain("client_secret=");
    expect(seenBody).toContain("resource=https%3A%2F%2Fmcp.example.com%2Fmcp");
    expect(seenBody).toContain("scope=read+write");
  });

  it("evaluates eligibility across expiring_soon, idle_window, unconfigured CAP clients, and non-refreshable specs", () => {
    const nowMs = Date.parse("2026-10-01T00:00:00.000Z");

    // Expiring within 15 minutes -> eligible
    expect(
      evaluateKeepaliveEligibility(
        { credential: mcpOAuthCred({ expiresAt: "2026-10-01T00:10:00.000Z" }), revision: 1 },
        null,
        registry,
        nowMs,
      ),
    ).toMatchObject({ eligible: true, reason: "expiring_soon" });

    // Fresh token -> not eligible
    expect(
      evaluateKeepaliveEligibility(
        {
          credential: mcpOAuthCred({
            expiresAt: "2026-10-01T02:00:00.000Z",
            updatedAt: "2026-09-30T23:00:00.000Z",
          }),
          revision: 1,
        },
        null,
        registry,
        nowMs,
      ),
    ).toEqual({ eligible: false, reason: "fresh" });

    // No expiresAt but idle > 6 days -> eligible via idle_window
    expect(
      evaluateKeepaliveEligibility(
        {
          credential: capCliCred("az", { expiresAt: null, updatedAt: "2026-09-20T00:00:00.000Z" }),
          revision: 1,
        },
        null,
        registry,
        nowMs,
      ),
    ).toMatchObject({ eligible: true, reason: "idle_window" });

    // npm has no device_flow; glab default client_id is a placeholder -> not refreshable
    expect(refreshSpecForCredential(capCliCred("npm"), registry)).toBeNull();
    expect(refreshSpecForCredential(capCliCred("glab"), registry)).toBeNull();
    // az, gh, and gcloud have concrete device_flow client_ids -> refreshable
    expect(refreshSpecForCredential(capCliCred("az"), registry)).not.toBeNull();
    expect(refreshSpecForCredential(capCliCred("gh"), registry)).not.toBeNull();
    expect(refreshSpecForCredential(capCliCred("gcloud"), registry)).not.toBeNull();
  });

  it("refreshes expiring mcp_oauth and cap_cli credentials, backs off transient errors, trips circuit-breaker on invalid_grant, and resets on re-auth", async () => {
    let nowMs = Date.parse("2026-10-01T00:00:00.000Z");
    const store = new MemoryCredentialStore();
    const stateStore = createMemoryOAuthKeepaliveStateStore();
    const archivedVaults = new Set<string>(["vlt_archived"]);

    await store.insert({ workspaceId: "ws_1", credential: mcpOAuthCred({ id: "c_mcp_ok" }) });
    await store.insert({ workspaceId: "ws_1", credential: capCliCred("az", { id: "c_az_ok" }) });
    await store.insert({ workspaceId: "ws_1", credential: capCliCred("npm", { id: "c_npm_skip" }) });
    await store.insert({ workspaceId: "ws_1", credential: mcpOAuthCred({ id: "c_archived_vault", vaultId: "vlt_archived" }) });
    await store.insert({ workspaceId: "ws_2", credential: mcpOAuthCred({ id: "c_transient", refreshToken: "ref_503" }) });
    await store.insert({ workspaceId: "ws_2", credential: capCliCred("gh", { id: "c_revoked", refreshToken: "ref_revoked" }) });

    const calls: string[] = [];
    const ports: ManagedCredentialResolverPorts = {
      credentials: store,
      vaults: {
        find: async ({ vaultId }) => ({
          vault: { archivedAt: archivedVaults.has(vaultId) ? "2026-09-25T00:00:00.000Z" : null },
        }),
      },
      clock: { now: () => new Date(nowMs) },
      log: { warn: () => {} },
      fetch: async (url, init) => {
        const body = String(init?.body ?? "");
        calls.push(`${String(url)}::${body}`);
        if (body.includes("refresh_token=ref_503")) {
          return new Response("upstream down", { status: 503 });
        }
        if (body.includes("refresh_token=ref_revoked")) {
          return Response.json({ error: "invalid_grant" }, { status: 400 });
        }
        return Response.json({
          access_token: `rotated_${calls.length}`,
          refresh_token: `rotated_ref_${calls.length}`,
          expires_in: 7200,
        });
      },
    };

    const resolver = new ManagedCredentialResolver(ports, registry);
    const first = await resolver.runKeepaliveSweep({ stateStore });
    expect(first).toEqual({
      scanned: 6,
      eligible: 4, // c_mcp_ok, c_az_ok, c_transient, c_revoked (npm not refreshable, c_archived_vault inactive)
      refreshed: 2, // c_mcp_ok + c_az_ok
      alreadyRotated: 0,
      skippedInactive: 1, // c_archived_vault
      skippedLeaseHeld: 0,
      skippedBackoff: 0,
      skippedTerminal: 0,
      transientFailures: 1, // c_transient
      terminalFailures: 1, // c_revoked
      truncated: false,
    });

    // Verify rotated tokens persisted in Vault (ordered by (workspaceId, credentialId): c_az_ok before c_mcp_ok)
    const rotatedAz = await store.find({ workspaceId: "ws_1", vaultId: "vlt_1", credentialId: "c_az_ok" });
    expect(rotatedAz?.revision).toBe(2);
    expect(rotatedAz?.credential.auth).toMatchObject({
      type: "cap_cli",
      token: "rotated_1",
      refreshToken: "rotated_ref_1",
      expiresAt: "2026-10-01T02:00:00.000Z",
    });

    const rotatedMcp = await store.find({ workspaceId: "ws_1", vaultId: "vlt_1", credentialId: "c_mcp_ok" });
    expect(rotatedMcp?.revision).toBe(2);
    expect(rotatedMcp?.credential.auth).toMatchObject({
      type: "mcp_oauth",
      accessToken: "rotated_2",
      expiresAt: "2026-10-01T02:00:00.000Z",
      refresh: { refreshToken: "rotated_ref_2" },
    });

    // Immediate second sweep: c_transient is in backoff, c_revoked is terminal-disabled, rotated ones are fresh
    calls.length = 0;
    const second = await resolver.runKeepaliveSweep({ stateStore });
    expect(second).toMatchObject({
      eligible: 0,
      refreshed: 0,
      skippedBackoff: 1,
      skippedTerminal: 1,
    });
    expect(calls).toHaveLength(0);

    // After user re-authorizes c_revoked (revision bumps 1 -> 2), circuit breaker resets automatically
    const revokedCurrent = (await store.find({ workspaceId: "ws_2", vaultId: "vlt_1", credentialId: "c_revoked" }))!;
    await store.replace({
      workspaceId: "ws_2",
      vaultId: "vlt_1",
      credentialId: "c_revoked",
      expectedRevision: revokedCurrent.revision,
      next: {
        ...revokedCurrent.credential,
        auth: {
          type: "cap_cli",
          cliId: "gh",
          token: "gh_reauthed",
          refreshToken: "gh_ref_fresh",
          expiresAt: "2026-10-01T00:05:00.000Z",
        },
        updatedAt: new Date(nowMs).toISOString(),
      },
    });

    // Advance past transient 5m backoff too
    nowMs += DEFAULT_OAUTH_KEEPALIVE_POLICY.initialBackoffMs + 1_000;
    const third = await resolver.runKeepaliveSweep({ stateStore });
    expect(third.refreshed).toBe(1); // c_revoked succeeded after re-auth!
    expect(third.transientFailures).toBe(1); // c_transient retried once
    expect(third.skippedTerminal).toBe(0);
  });

  it("prevents concurrent replicas from double-consuming a single-use rotating refresh token", async () => {
    const nowMs = Date.parse("2026-10-01T00:00:00.000Z");
    const store = new MemoryCredentialStore();
    await store.insert({ workspaceId: "ws_1", credential: mcpOAuthCred({ id: "c_single_use" }) });

    const held = new Set<string>();
    const lease: KeepaliveLeasePort = {
      async tryAcquire({ key }) {
        if (held.has(key)) return null;
        held.add(key);
        return {
          async release() {
            held.delete(key);
          },
        };
      },
    };

    let endpointHits = 0;
    let releaseEndpoint!: () => void;
    const ports: ManagedCredentialResolverPorts = {
      credentials: store,
      vaults: { find: async () => ({ vault: { archivedAt: null } }) },
      clock: { now: () => new Date(nowMs) },
      log: { warn: () => {} },
      fetch: async () => {
        endpointHits += 1;
        await new Promise<void>((resolve) => {
          releaseEndpoint = resolve;
        });
        return Response.json({
          access_token: "fresh_once",
          refresh_token: "single_use_next",
          expires_in: 3600,
        });
      },
    };

    const sweepA = runOAuthKeepaliveSweep({ ports, registry, lease, ownerId: "replica-a" });
    // Yield a microtask so replica A acquires the per-credential lease and enters fetch
    await new Promise((r) => setTimeout(r, 10));
    const reportB = await runOAuthKeepaliveSweep({ ports, registry, lease, ownerId: "replica-b" });
    expect(reportB.skippedLeaseHeld).toBe(1);
    expect(reportB.refreshed).toBe(0);

    releaseEndpoint();
    const reportA = await sweepA;
    expect(reportA.refreshed).toBe(1);
    expect(endpointHits).toBe(1);
  });
});
