/**
 * Refresh of managed credentials: RFC 6749 refresh-token grant, then a
 * revision-checked write-back of the rotation.
 */
import type {
  CredentialLocation,
  ReplaceCredentialResult,
  StoredCredential,
} from "@open-managed-agents/credential-store";
import type { Credential } from "@open-managed-agents/domain/credentials";
import type { ManagedCredentialResolverPorts } from "./ports";
import { bearerOf, type ManagedCredentialRefresh } from "./selection";

export interface IssuedTokens {
  accessToken: string;
  refreshToken: string | null;
  expiresAt: string | null;
}

/**
 * The credential with freshly issued tokens, or null when its type has no
 * refreshable token.
 */
export function applyRotation(
  credential: Credential,
  tokens: IssuedTokens,
  updatedAt: string,
): Credential | null {
  const auth = credential.auth;
  switch (auth.type) {
    case "mcp_oauth":
      if (auth.refresh == null) return null;
      return {
        ...credential,
        updatedAt,
        auth: {
          ...auth,
          accessToken: tokens.accessToken,
          ...(tokens.expiresAt !== null && { expiresAt: tokens.expiresAt }),
          refresh: {
            ...auth.refresh,
            ...(tokens.refreshToken !== null && { refreshToken: tokens.refreshToken }),
          },
        },
      };
    case "cap_cli":
      return {
        ...credential,
        updatedAt,
        auth: {
          ...auth,
          token: tokens.accessToken,
          ...(tokens.expiresAt !== null && { expiresAt: tokens.expiresAt }),
          ...(tokens.refreshToken !== null && { refreshToken: tokens.refreshToken }),
        },
      };
    case "static_bearer":
    case "environment_variable":
      return null;
  }
}

export interface TokenEndpointResult {
  type: "issued" | "rejected" | "unreachable";
  tokens?: IssuedTokens;
  oauthError?: string;
  httpStatus?: number;
}

const TERMINAL_OAUTH_REFRESH_ERRORS = new Set([
  "invalid_grant",
  "unauthorized_client",
  "invalid_client",
  "access_denied",
  "unsupported_grant_type",
]);

/** True when the upstream authorization server definitively rejected the
 *  refresh token or client registration so repeated retries will not succeed
 *  until the user re-authorizes. */
export function isTerminalOAuthRefreshError(result: TokenEndpointResult): boolean {
  if (result.type !== "rejected") return false;
  if (result.oauthError && TERMINAL_OAUTH_REFRESH_ERRORS.has(result.oauthError)) return true;
  // HTTP 400/401/403 from an OAuth token endpoint with no retryable status
  // indicates a client/grant rejection; 429 and 5xx are transient.
  if (result.httpStatus !== undefined) {
    if (result.httpStatus === 429 || result.httpStatus >= 500) return false;
    return result.oauthError !== undefined && result.httpStatus >= 400 && result.httpStatus < 500;
  }
  return false;
}

function encodeBasicCredentials(clientId: string, clientSecret: string): string {
  const bytes = new TextEncoder().encode(`${clientId}:${clientSecret}`);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

/** RFC 6749 §6 / OAuth 2.1 refresh_token grant. */
export async function exchangeRefreshToken(
  ports: Pick<ManagedCredentialResolverPorts, "fetch" | "clock">,
  input: {
    tokenEndpoint: string;
    refreshToken: string;
    clientId?: string;
    clientSecret?: string;
    tokenEndpointAuth?: "none" | "client_secret_post" | "client_secret_basic";
    resource?: string;
    scope?: string;
  },
): Promise<TokenEndpointResult> {
  const clientId = input.clientId || "open-managed-agents";
  const body = new URLSearchParams({
    grant_type: "refresh_token",
    refresh_token: input.refreshToken,
    client_id: clientId,
  });
  if (input.resource) body.set("resource", input.resource);
  if (input.scope) body.set("scope", input.scope);

  const headers: Record<string, string> = {
    "Content-Type": "application/x-www-form-urlencoded",
    Accept: "application/json",
  };
  const authMethod = input.tokenEndpointAuth ?? (input.clientSecret ? "client_secret_post" : "none");
  if (input.clientSecret) {
    if (authMethod === "client_secret_basic") {
      headers.Authorization = `Basic ${encodeBasicCredentials(clientId, input.clientSecret)}`;
    } else {
      body.set("client_secret", input.clientSecret);
    }
  }

  let res: Response;
  try {
    res = await ports.fetch(input.tokenEndpoint, {
      method: "POST",
      headers,
      body: body.toString(),
    });
  } catch {
    return { type: "unreachable" };
  }
  if (!res.ok) {
    let oauthError: string | undefined;
    try {
      const payload = (await res.clone().json()) as { error?: unknown };
      if (typeof payload.error === "string" && payload.error.length > 0) {
        oauthError = payload.error;
      }
    } catch {
      /* token endpoint body is not JSON */
    }
    return {
      type: "rejected",
      httpStatus: res.status,
      ...(oauthError && { oauthError }),
    };
  }
  let tokens: { access_token?: string; refresh_token?: string; expires_in?: number };
  try {
    tokens = (await res.json()) as typeof tokens;
  } catch {
    return { type: "rejected", httpStatus: res.status };
  }
  if (!tokens.access_token) return { type: "rejected", httpStatus: res.status };
  return {
    type: "issued",
    tokens: {
      accessToken: tokens.access_token,
      refreshToken: tokens.refresh_token ?? null,
      expiresAt:
        tokens.expires_in !== undefined
          ? new Date(ports.clock.now().getTime() + tokens.expires_in * 1_000).toISOString()
          : null,
    },
  };
}

/** Stored refresh token of a refreshable credential, or null. */
function storedRefreshToken(credential: Credential): string | null {
  const auth = credential.auth;
  switch (auth.type) {
    case "mcp_oauth":
      return auth.refresh?.refreshToken || null;
    case "cap_cli":
      return auth.refreshToken || null;
    case "static_bearer":
    case "environment_variable":
      return null;
  }
}

/**
 * A current authority check, not a cancellation fence for calls already sent.
 * Both stores must remain readable; failures propagate rather than falling back.
 */
export async function findActiveCredential(
  ports: Pick<ManagedCredentialResolverPorts, "credentials" | "vaults">,
  location: CredentialLocation,
): Promise<StoredCredential | null> {
  const vault = await ports.vaults.find(location);
  if (vault === null || vault.vault.archivedAt !== null) return null;
  const current = await ports.credentials.find(location);
  return current !== null && current.credential.archivedAt === null ? current : null;
}

/** Attempts to persist one rotation before giving up. */
const ROTATION_WRITE_ATTEMPTS = 3;

/**
 * Refresh a managed credential after the upstream rejected `staleToken`.
 *
 * The refresh token is read from the current stored record, not from the
 * selection snapshot. The rotation is written back with `replace`
 * (revision-checked). A revision conflict only means another writer touched
 * the row: when that writer already rotated the token we use theirs,
 * otherwise this rotation is re-applied on the newer revision. Providers that
 * rotate refresh tokens invalidate the stored one once they issue a new one,
 * so a rotation that cannot be saved is an error, never a silent success.
 *
 * Returns a currently authorized token to retry with, or null when refresh
 * was refused or the credential/Vault is no longer active. Issued rotations
 * are still persisted after archive, retaining the archived state; saving a
 * rotation is not permission to dispatch it.
 */
export async function refreshCredential(
  ports: ManagedCredentialResolverPorts,
  workspaceId: string,
  refresh: ManagedCredentialRefresh,
  staleToken: string,
  failure?: { code: string | null },
): Promise<string | null> {
  const store = ports.credentials;
  const location: CredentialLocation = {
    workspaceId,
    vaultId: refresh.vaultId,
    credentialId: refresh.credentialId,
  };
  let current = await findActiveCredential(ports, location);
  if (current === null) return null;
  const activeWinner = async (): Promise<string | null> => {
    const active = await findActiveCredential(ports, location);
    const token = active === null ? null : bearerOf(active.credential.auth);
    return token !== null && token !== staleToken ? token : null;
  };
  // Another call may already have rotated it.
  const live = bearerOf(current.credential.auth);
  if (live !== null && live !== staleToken) return live;
  const refreshToken = storedRefreshToken(current.credential);
  if (refreshToken === null) return null;

  const exchanged = await exchangeRefreshToken(ports, {
    tokenEndpoint: refresh.tokenEndpoint,
    refreshToken,
    ...(refresh.clientId !== undefined && { clientId: refresh.clientId }),
    ...(refresh.clientSecret !== undefined && { clientSecret: refresh.clientSecret }),
    ...(refresh.tokenEndpointAuth !== undefined && { tokenEndpointAuth: refresh.tokenEndpointAuth }),
    ...(refresh.resource !== undefined && { resource: refresh.resource }),
    ...(refresh.scope !== undefined && { scope: refresh.scope }),
  });
  if (exchanged.type !== "issued") {
    if (failure && failure.code === null && exchanged.oauthError) {
      failure.code = exchanged.oauthError;
    }
    // A parallel refresh may have won and rotated the refresh token.
    return activeWinner();
  }
  const tokens = exchanged.tokens!;
  let lastFailure = "revision conflict";
  for (let attempt = 0; attempt < ROTATION_WRITE_ATTEMPTS; attempt += 1) {
    const next = applyRotation(current.credential, tokens, ports.clock.now().toISOString());
    if (next === null) {
      throw new Error(`managed credential ${refresh.credentialId} has no refreshable token`);
    }
    let replaced: ReplaceCredentialResult;
    try {
      replaced = await store.replace({ ...location, expectedRevision: current.revision, next });
    } catch (error) {
      lastFailure = error instanceof Error ? error.name : "Error";
      const reread = await store.find(location);
      if (reread === null) break;
      const winnerToken = bearerOf(reread.credential.auth);
      if (winnerToken !== null && winnerToken !== staleToken) return activeWinner();
      current = reread;
      continue;
    }
    if (replaced.type === "replaced") return activeWinner();
    if (replaced.type === "not_found") {
      lastFailure = "credential deleted";
      break;
    }
    const winner = await store.find(location);
    if (winner === null) {
      lastFailure = "credential deleted";
      break;
    }
    const winnerToken = bearerOf(winner.credential.auth);
    if (winnerToken !== null && winnerToken !== staleToken) return activeWinner();
    // Preserve issued tokens even on an archived revision, without reactivating
    // it. Persistence does not grant permission to return or dispatch the token.
    current = winner;
  }
  throw new Error(
    `managed credential ${refresh.credentialId} refreshed but the rotation could not be saved (${lastFailure})`,
  );
}

export type ProactiveRefreshOutcome =
  | { readonly type: "refreshed"; readonly revision: number; readonly expiresAt: string | null }
  | { readonly type: "already_rotated"; readonly revision: number }
  | { readonly type: "skipped_inactive" }
  | { readonly type: "no_refresh_token" }
  | { readonly type: "transient_failure"; readonly reason: string }
  | { readonly type: "terminal_failure"; readonly oauthError: string };

/**
 * Proactively refresh a managed credential before expiry or idle-window cutoff
 * (no prior 401 required).
 *
 * Re-reads the live row first: if its Vault or row is archived/deleted, or if
 * another writer already rotated the token past `capturedToken` / `capturedRevision`,
 * it exits without calling the upstream token endpoint (critical for single-use
 * rotating refresh tokens). Persists the rotated token with the same
 * revision-checked CAS loop as `refreshCredential`.
 */
export async function proactiveRefreshCredential(
  ports: ManagedCredentialResolverPorts,
  input: {
    workspaceId: string;
    refresh: ManagedCredentialRefresh;
    capturedRevision: number;
    capturedToken: string | null;
  },
): Promise<ProactiveRefreshOutcome> {
  const { workspaceId, refresh, capturedRevision, capturedToken } = input;
  const store = ports.credentials;
  const location: CredentialLocation = {
    workspaceId,
    vaultId: refresh.vaultId,
    credentialId: refresh.credentialId,
  };

  let current = await findActiveCredential(ports, location);
  if (current === null) return { type: "skipped_inactive" };

  const liveToken = bearerOf(current.credential.auth);
  if (
    current.revision !== capturedRevision
    && liveToken !== null
    && liveToken !== capturedToken
  ) {
    return { type: "already_rotated", revision: current.revision };
  }

  const refreshToken = storedRefreshToken(current.credential);
  if (refreshToken === null) return { type: "no_refresh_token" };

  const exchanged = await exchangeRefreshToken(ports, {
    tokenEndpoint: refresh.tokenEndpoint,
    refreshToken,
    ...(refresh.clientId !== undefined && { clientId: refresh.clientId }),
    ...(refresh.clientSecret !== undefined && { clientSecret: refresh.clientSecret }),
    ...(refresh.tokenEndpointAuth !== undefined && { tokenEndpointAuth: refresh.tokenEndpointAuth }),
    ...(refresh.resource !== undefined && { resource: refresh.resource }),
    ...(refresh.scope !== undefined && { scope: refresh.scope }),
  });

  if (exchanged.type !== "issued") {
    // Another concurrent caller (e.g. a 401 handler) may have rotated while we
    // were exchanging a single-use refresh token.
    const reread = await findActiveCredential(ports, location);
    const rereadToken = reread === null ? null : bearerOf(reread.credential.auth);
    if (reread !== null && rereadToken !== null && rereadToken !== liveToken) {
      return { type: "already_rotated", revision: reread.revision };
    }
    if (isTerminalOAuthRefreshError(exchanged)) {
      return {
        type: "terminal_failure",
        oauthError: exchanged.oauthError ?? `http_${exchanged.httpStatus ?? "rejected"}`,
      };
    }
    return {
      type: "transient_failure",
      reason:
        exchanged.type === "unreachable"
          ? "upstream_unreachable"
          : (exchanged.oauthError ?? `http_${exchanged.httpStatus ?? "error"}`),
    };
  }

  const tokens = exchanged.tokens!;
  let lastFailure = "revision conflict";
  for (let attempt = 0; attempt < ROTATION_WRITE_ATTEMPTS; attempt += 1) {
    const next = applyRotation(current.credential, tokens, ports.clock.now().toISOString());
    if (next === null) return { type: "no_refresh_token" };

    let replaced: ReplaceCredentialResult;
    try {
      replaced = await store.replace({ ...location, expectedRevision: current.revision, next });
    } catch (error) {
      lastFailure = error instanceof Error ? error.name : "Error";
      const reread = await store.find(location);
      if (reread === null) break;
      const winnerToken = bearerOf(reread.credential.auth);
      if (winnerToken !== null && winnerToken !== liveToken) {
        return { type: "already_rotated", revision: reread.revision };
      }
      current = reread;
      continue;
    }

    if (replaced.type === "replaced") {
      return {
        type: "refreshed",
        revision: replaced.record.revision,
        expiresAt: tokens.expiresAt,
      };
    }
    if (replaced.type === "not_found") {
      lastFailure = "credential deleted";
      break;
    }
    const winner = await store.find(location);
    if (winner === null) {
      lastFailure = "credential deleted";
      break;
    }
    const winnerToken = bearerOf(winner.credential.auth);
    if (winnerToken !== null && winnerToken !== liveToken) {
      return { type: "already_rotated", revision: winner.revision };
    }
    current = winner;
  }

  throw new Error(
    `managed credential ${refresh.credentialId} proactively refreshed but the rotation could not be saved (${lastFailure})`,
  );
}
