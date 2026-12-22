/**
 * Session-create admission contracts and default admit-all hook.
 */

/** Typed rejection mapped by the HTTP layer to 429 / 402 / 400 or a custom hook status/body. */
export type SessionCreateAdmissionRejection =
  | { type: "rate_limited"; message: string; reason?: "daily_quota" }
  | { type: "payment_required"; message: string; balanceCents: number }
  | { type: "invalid_request"; message: string }
  | {
      type: "admission_denied";
      status: number;
      message: string;
      body: Record<string, unknown>;
      code?: string;
    };

export type SessionCreateAdmissionDecision =
  | { type: "admitted" }
  | SessionCreateAdmissionRejection;

export interface SessionCreateAdmissionInput {
  workspaceId: string;
  agentId: string;
  environmentId: string;
  /**
   * True when the Session runs on user-owned compute (self-hosted Environment,
   * local runtime, or an Agent bound to a local daemon). The usage meter is
   * skipped for these, matching the legacy `isLocalRuntime` behavior.
   */
  isLocalRuntime: boolean;
  /** The Session's `vault_ids` (absent = none). */
  vaultIds?: readonly string[];
  /** Plain env keys from the Environment (`_oma.env` / `_oma.runtime.env`),
   * checked for name collisions with attached Vault credentials. */
  environmentPlainEnv?: Readonly<Record<string, string>>;
}

export interface SessionVaultAdmissionInput {
  workspaceId: string;
  environmentId: string;
  isLocalRuntime: boolean;
  vaultIds: readonly string[];
  environmentPlainEnv?: Readonly<Record<string, string>>;
}

/** Inbound port consumed by the Sessions application service. */
export interface SessionCreateAdmissionPort {
  admit(input: SessionCreateAdmissionInput): Promise<SessionCreateAdmissionDecision>;
  /** Optional check invoked by `updateSession` when `vault_ids` changes. */
  admitVaultUpdate?(input: SessionVaultAdmissionInput): Promise<SessionCreateAdmissionDecision>;
}

/** Short-window rate limiter adapter (e.g. CF Rate Limiting binding). */
export interface SessionCreateRateLimiterPort {
  /** Returns true when this create must be rejected. */
  exceeded(input: { workspaceId: string }): Promise<boolean>;
}

/** Daily create counter adapter (e.g. KV). */
export interface SessionCreateDailyCounterPort {
  /** Daily cap; `<= 0` disables the cap. */
  cap(): number;
  get(input: { workspaceId: string; day: string }): Promise<number>;
  increment(input: { workspaceId: string; day: string; next: number }): Promise<void>;
}

/** Usage/billing meter adapter (e.g. CF USAGE_METER service binding). */
export interface SessionUsageMeterPort {
  canStartSandbox(input: { workspaceId: string; agentId: string }): Promise<{
    ok: boolean;
    reason?: string;
    balanceCents?: number;
  }>;
}

export interface SessionCreateAdmissionLogger {
  warn(message: string, fields: Record<string, unknown>): void;
  error(message: string, fields: Record<string, unknown>): void;
}

/** Admission with no adapters configured (self-hosted Node default). */
export const admitAllSessionCreates: SessionCreateAdmissionPort = {
  admit: async () => ({ type: "admitted" }),
};
