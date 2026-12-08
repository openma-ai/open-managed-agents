// Proactive OAuth credential keepalive (storage-independent domain engine).
//
// Keeps both `mcp_oauth` and refreshable `cap_cli` Vault credentials fresh
// before access-token expiry or upstream refresh-token idle expiration:
//   - Pure eligibility policy (`evaluateKeepaliveEligibility`)
//   - Per-credential distributed lease acquisition before hitting the IdP
//     (critical for single-use rotating refresh tokens across replicas)
//   - Exponential backoff on transient failures + terminal circuit-breaker on
//     `invalid_grant` / revoked clients, auto-resetting whenever the user
//     updates/re-authorizes the credential (revision bump).

import type { SpecRegistry } from "@open-managed-agents/cap";
import type {
  ActiveCredentialCursor,
  ScopedStoredCredential,
} from "@open-managed-agents/credential-store";
import type { Credential } from "@open-managed-agents/domain/credentials";
import type { ManagedCredentialResolverPorts } from "./ports";
import { proactiveRefreshCredential } from "./refresh";
import { bearerOf, refreshSpecForCredential, type ManagedCredentialRefresh } from "./selection";

export interface OAuthKeepalivePolicy {
  /** Refresh credentials whose `expiresAt` is within this many ms of now. Default: 15 minutes. */
  readonly refreshBeforeExpiryMs: number;
  /** Refresh credentials without `expiresAt` (or with long access TTL) once
   *  this many ms have elapsed since their last refresh/update, protecting
   *  against sliding refresh-token idle expiration. Default: 6 days. */
  readonly maxIdleRefreshIntervalMs: number;
  /** Initial backoff after a transient network/5xx failure. Default: 5 minutes. */
  readonly initialBackoffMs: number;
  /** Maximum backoff cap after repeated transient failures. Default: 6 hours. */
  readonly maxBackoffMs: number;
  /** Per-credential lease TTL held while contacting the IdP + persisting. Default: 60 seconds. */
  readonly perCredentialLeaseTtlMs: number;
  /** Upper bound on active credentials scanned per sweep tick (protects CF CPU limits). Default: 200. */
  readonly maxCredentialsPerSweep: number;
  /** Page size per `listActive` call. Default: 50. */
  readonly pageSize: number;
}

export const DEFAULT_OAUTH_KEEPALIVE_POLICY: OAuthKeepalivePolicy = {
  refreshBeforeExpiryMs: 15 * 60_000,
  maxIdleRefreshIntervalMs: 6 * 24 * 60 * 60_000,
  initialBackoffMs: 5 * 60_000,
  maxBackoffMs: 6 * 60 * 60_000,
  perCredentialLeaseTtlMs: 60_000,
  maxCredentialsPerSweep: 200,
  pageSize: 50,
};

/** Non-secret keepalive state per credential (never stores tokens or secrets). */
export interface OAuthKeepaliveRecordState {
  readonly revision: number;
  readonly consecutiveFailures: number;
  readonly nextRetryAtMs: number | null;
  readonly terminalError: string | null;
  readonly lastAttemptAtMs: number;
  readonly lastRefreshedAtMs: number | null;
}

export interface OAuthKeepaliveStateStore {
  get(key: string): Promise<OAuthKeepaliveRecordState | null>;
  put(key: string, state: OAuthKeepaliveRecordState): Promise<void>;
  delete(key: string): Promise<void>;
}

/** Structurally compatible with `@open-managed-agents/scheduler`'s `ScheduleLeasePort`. */
export interface KeepaliveLeasePort {
  tryAcquire(input: {
    key: string;
    ownerId: string;
    ttlMs: number;
  }): Promise<{ release(): Promise<void> } | null>;
}

export type KeepaliveEligibility =
  | { readonly eligible: true; readonly reason: "expiring_soon" | "idle_window"; readonly refresh: ManagedCredentialRefresh }
  | { readonly eligible: false; readonly reason: "not_refreshable" | "fresh" | "backoff" | "terminal_disabled" };

function expiresAtMsOf(credential: Credential): number | null {
  const auth = credential.auth;
  const raw = auth.type === "mcp_oauth" || auth.type === "cap_cli" ? auth.expiresAt : null;
  if (!raw) return null;
  const parsed = Date.parse(raw);
  return Number.isNaN(parsed) ? null : parsed;
}

function updatedAtMsOf(credential: Credential): number {
  const updated = Date.parse(credential.updatedAt);
  if (!Number.isNaN(updated)) return updated;
  const created = Date.parse(credential.createdAt);
  return Number.isNaN(created) ? 0 : created;
}

export function keepaliveKeyFor(workspaceId: string, vaultId: string, credentialId: string): string {
  return `${workspaceId}:${vaultId}:${credentialId}`;
}

/**
 * Pure decision function: should this credential be proactively refreshed right now?
 */
export function evaluateKeepaliveEligibility(
  record: { credential: Credential; revision: number },
  state: OAuthKeepaliveRecordState | null,
  registry: SpecRegistry,
  nowMs: number,
  policy: OAuthKeepalivePolicy = DEFAULT_OAUTH_KEEPALIVE_POLICY,
): KeepaliveEligibility {
  const refresh = refreshSpecForCredential(record.credential, registry);
  if (refresh === null) {
    return { eligible: false, reason: "not_refreshable" };
  }

  // State tied to a previous revision is obsolete (user updated or re-authorized).
  const activeState = state !== null && state.revision === record.revision ? state : null;
  if (activeState?.terminalError) {
    return { eligible: false, reason: "terminal_disabled" };
  }
  if (activeState?.nextRetryAtMs !== null && activeState?.nextRetryAtMs !== undefined && activeState.nextRetryAtMs > nowMs) {
    return { eligible: false, reason: "backoff" };
  }

  const expiresAtMs = expiresAtMsOf(record.credential);
  if (expiresAtMs !== null && expiresAtMs - nowMs <= policy.refreshBeforeExpiryMs) {
    return { eligible: true, reason: "expiring_soon", refresh };
  }

  const lastActivityMs = Math.max(
    updatedAtMsOf(record.credential),
    activeState?.lastRefreshedAtMs ?? 0,
  );
  if (nowMs - lastActivityMs >= policy.maxIdleRefreshIntervalMs) {
    return { eligible: true, reason: "idle_window", refresh };
  }

  return { eligible: false, reason: "fresh" };
}

export function createMemoryOAuthKeepaliveStateStore(): OAuthKeepaliveStateStore {
  const entries = new Map<string, OAuthKeepaliveRecordState>();
  return {
    async get(key) {
      const existing = entries.get(key);
      return existing ? { ...existing } : null;
    },
    async put(key, state) {
      entries.set(key, { ...state });
    },
    async delete(key) {
      entries.delete(key);
    },
  };
}

export interface OAuthKeepaliveSweepReport {
  readonly scanned: number;
  readonly eligible: number;
  readonly refreshed: number;
  readonly alreadyRotated: number;
  readonly skippedInactive: number;
  readonly skippedLeaseHeld: number;
  readonly skippedBackoff: number;
  readonly skippedTerminal: number;
  readonly transientFailures: number;
  readonly terminalFailures: number;
  readonly truncated: boolean;
}

export interface RunOAuthKeepaliveSweepOptions {
  ports: ManagedCredentialResolverPorts;
  registry: SpecRegistry;
  lease?: KeepaliveLeasePort;
  stateStore?: OAuthKeepaliveStateStore;
  ownerId?: string;
  policy?: Partial<OAuthKeepalivePolicy>;
  signal?: AbortSignal;
}

function nextBackoffMs(failures: number, policy: OAuthKeepalivePolicy): number {
  const exponent = Math.min(Math.max(0, failures - 1), 10);
  return Math.min(policy.maxBackoffMs, policy.initialBackoffMs * (3 ** exponent));
}

/**
 * Scan active managed Vault credentials across workspaces and proactively
 * refresh any `mcp_oauth` or `cap_cli` credential that is nearing expiry or
 * past its idle keepalive window.
 */
export async function runOAuthKeepaliveSweep(
  opts: RunOAuthKeepaliveSweepOptions,
): Promise<OAuthKeepaliveSweepReport> {
  const listActive = opts.ports.credentials.listActive;
  if (typeof listActive !== "function") {
    throw new Error("CredentialStore.listActive is required for OAuth keepalive sweeps");
  }

  const policy: OAuthKeepalivePolicy = {
    ...DEFAULT_OAUTH_KEEPALIVE_POLICY,
    ...(opts.policy ?? {}),
  };
  const stateStore = opts.stateStore ?? createMemoryOAuthKeepaliveStateStore();
  const ownerId = opts.ownerId ?? "oauth-keepalive";
  const signal = opts.signal;

  let scanned = 0;
  let eligible = 0;
  let refreshed = 0;
  let alreadyRotated = 0;
  let skippedInactive = 0;
  let skippedLeaseHeld = 0;
  let skippedBackoff = 0;
  let skippedTerminal = 0;
  let transientFailures = 0;
  let terminalFailures = 0;
  let truncated = false;

  let cursor: ActiveCredentialCursor | undefined;

  while (scanned < policy.maxCredentialsPerSweep) {
    if (signal?.aborted) break;
    const remaining = policy.maxCredentialsPerSweep - scanned;
    const limit = Math.min(policy.pageSize, remaining);
    const page: ScopedStoredCredential[] = await listActive.call(opts.ports.credentials, {
      limit,
      ...(cursor !== undefined ? { after: cursor } : {}),
    });
    if (page.length === 0) break;

    for (const item of page) {
      if (signal?.aborted) break;
      scanned += 1;

      const key = keepaliveKeyFor(item.workspaceId, item.credential.vaultId, item.credential.id);
      const nowMs = opts.ports.clock.now().getTime();
      const priorState = await stateStore.get(key).catch(() => null);
      const verdict = evaluateKeepaliveEligibility(item, priorState, opts.registry, nowMs, policy);

      if (!verdict.eligible) {
        if (verdict.reason === "backoff") skippedBackoff += 1;
        else if (verdict.reason === "terminal_disabled") skippedTerminal += 1;
        continue;
      }

      // Skip credentials whose Vault is archived or missing before acquiring a lease.
      const vault = await opts.ports.vaults.find({
        workspaceId: item.workspaceId,
        vaultId: item.credential.vaultId,
      });
      if (vault === null || vault.vault.archivedAt !== null) {
        skippedInactive += 1;
        await stateStore.delete(key).catch(() => undefined);
        continue;
      }

      eligible += 1;

      const leaseHandle = opts.lease
        ? await opts.lease.tryAcquire({
            key: `oauth-keepalive:cred:${key}`,
            ownerId,
            ttlMs: policy.perCredentialLeaseTtlMs,
          })
        : null;

      if (opts.lease && leaseHandle === null) {
        skippedLeaseHeld += 1;
        continue;
      }

      try {
        const outcome = await proactiveRefreshCredential(opts.ports, {
          workspaceId: item.workspaceId,
          refresh: verdict.refresh,
          capturedRevision: item.revision,
          capturedToken: bearerOf(item.credential.auth),
        });
        const attemptAtMs = opts.ports.clock.now().getTime();

        switch (outcome.type) {
          case "refreshed":
            refreshed += 1;
            await stateStore.put(key, {
              revision: outcome.revision,
              consecutiveFailures: 0,
              nextRetryAtMs: null,
              terminalError: null,
              lastAttemptAtMs: attemptAtMs,
              lastRefreshedAtMs: attemptAtMs,
            }).catch(() => undefined);
            break;
          case "already_rotated":
            alreadyRotated += 1;
            await stateStore.put(key, {
              revision: outcome.revision,
              consecutiveFailures: 0,
              nextRetryAtMs: null,
              terminalError: null,
              lastAttemptAtMs: attemptAtMs,
              lastRefreshedAtMs: attemptAtMs,
            }).catch(() => undefined);
            break;
          case "skipped_inactive":
          case "no_refresh_token":
            skippedInactive += 1;
            await stateStore.delete(key).catch(() => undefined);
            break;
          case "terminal_failure":
            terminalFailures += 1;
            opts.ports.log.warn(
              {
                op: "oauth_keepalive.terminal_failure",
                workspace_id: item.workspaceId,
                vault_id: item.credential.vaultId,
                credential_id: item.credential.id,
                auth_type: item.credential.auth.type,
                oauth_error: outcome.oauthError,
              },
              "OAuth keepalive disabled until credential is re-authorized",
            );
            await stateStore.put(key, {
              revision: item.revision,
              consecutiveFailures: (priorState?.revision === item.revision ? priorState.consecutiveFailures : 0) + 1,
              nextRetryAtMs: null,
              terminalError: outcome.oauthError,
              lastAttemptAtMs: attemptAtMs,
              lastRefreshedAtMs: priorState?.lastRefreshedAtMs ?? null,
            }).catch(() => undefined);
            break;
          case "transient_failure": {
            transientFailures += 1;
            const prevFailures = priorState?.revision === item.revision ? priorState.consecutiveFailures : 0;
            const failures = prevFailures + 1;
            const backoffMs = nextBackoffMs(failures, policy);
            opts.ports.log.warn(
              {
                op: "oauth_keepalive.transient_failure",
                workspace_id: item.workspaceId,
                vault_id: item.credential.vaultId,
                credential_id: item.credential.id,
                auth_type: item.credential.auth.type,
                reason: outcome.reason,
                failures,
                retry_in_ms: backoffMs,
              },
              "OAuth keepalive transient refresh failure; backing off",
            );
            await stateStore.put(key, {
              revision: item.revision,
              consecutiveFailures: failures,
              nextRetryAtMs: attemptAtMs + backoffMs,
              terminalError: null,
              lastAttemptAtMs: attemptAtMs,
              lastRefreshedAtMs: priorState?.lastRefreshedAtMs ?? null,
            }).catch(() => undefined);
            break;
          }
        }
      } catch (error) {
        transientFailures += 1;
        const attemptAtMs = opts.ports.clock.now().getTime();
        const prevFailures = priorState?.revision === item.revision ? priorState.consecutiveFailures : 0;
        const failures = prevFailures + 1;
        const backoffMs = nextBackoffMs(failures, policy);
        opts.ports.log.warn(
          {
            op: "oauth_keepalive.persistence_error",
            workspace_id: item.workspaceId,
            vault_id: item.credential.vaultId,
            credential_id: item.credential.id,
            error: error instanceof Error ? error.message : String(error),
            failures,
          },
          "OAuth keepalive failed to persist rotated token",
        );
        await stateStore.put(key, {
          revision: item.revision,
          consecutiveFailures: failures,
          nextRetryAtMs: attemptAtMs + backoffMs,
          terminalError: null,
          lastAttemptAtMs: attemptAtMs,
          lastRefreshedAtMs: priorState?.lastRefreshedAtMs ?? null,
        }).catch(() => undefined);
      } finally {
        await leaseHandle?.release().catch(() => undefined);
      }
    }

    const last = page.at(-1)!;
    cursor = { workspaceId: last.workspaceId, credentialId: last.credential.id };
    if (page.length < limit) break;
    if (scanned >= policy.maxCredentialsPerSweep) {
      truncated = true;
      break;
    }
  }

  return {
    scanned,
    eligible,
    refreshed,
    alreadyRotated,
    skippedInactive,
    skippedLeaseHeld,
    skippedBackoff,
    skippedTerminal,
    transientFailures,
    terminalFailures,
    truncated,
  };
}
