/**
 * Session-create admission.
 *
 * Every path that persists a new Session (POST /v1/sessions, Deployment
 * launches) runs `SessionCreateAdmissionService.admit` BEFORE anything is
 * persisted or any runtime work is admitted. The policy (order of checks,
 * self-hosted/local skip, fail-open on meter errors, rejection shapes) lives
 * here so Cloudflare and Node share one semantics; hosts only provide the
 * storage/binding adapters below.
 */

import type {
  SessionCreateAdmissionDecision,
  SessionCreateAdmissionInput,
  SessionCreateAdmissionLogger,
  SessionCreateAdmissionPort,
  SessionCreateDailyCounterPort,
  SessionCreateRateLimiterPort,
  SessionUsageMeterPort,
  SessionVaultAdmissionInput,
} from "@open-managed-agents/managed-agents-ports/sessions/admission";
import { validateEnvironmentVaultEnvConflicts } from "@open-managed-agents/domain/env-vars";

export {
  admitAllSessionCreates,
  type SessionCreateAdmissionDecision,
  type SessionCreateAdmissionInput,
  type SessionCreateAdmissionLogger,
  type SessionCreateAdmissionPort,
  type SessionCreateAdmissionRejection,
  type SessionCreateDailyCounterPort,
  type SessionCreateRateLimiterPort,
  type SessionUsageMeterPort,
  type SessionVaultAdmissionInput,
} from "@open-managed-agents/managed-agents-ports/sessions/admission";

export interface SessionCreateAdmissionServiceDependencies {
  rateLimiter?: SessionCreateRateLimiterPort;
  dailyCounter?: SessionCreateDailyCounterPort;
  usageMeter?: SessionUsageMeterPort;
  clock: { now(): Date };
  logger?: SessionCreateAdmissionLogger;
}

export const SESSION_CREATE_RATE_LIMIT_MESSAGE =
  "Too many session creations — wait a minute";
export const SESSION_USAGE_REFUSED_MESSAGE =
  "Sandbox launch refused by usage meter";

const consoleLogger: SessionCreateAdmissionLogger = {
  warn: (message, fields) => console.warn(`[sessions] ${message}`, fields),
  error: (message, fields) => console.error(`[sessions] ${message}`, fields),
};

/**
 * Shared admission policy: rate limit → daily cap → usage gate.
 * The usage gate fails OPEN on meter exceptions (logged), matching the
 * legacy behavior.
 */
export class SessionCreateAdmissionService implements SessionCreateAdmissionPort {
  constructor(private readonly dependencies: SessionCreateAdmissionServiceDependencies) {}

  async admit(input: SessionCreateAdmissionInput): Promise<SessionCreateAdmissionDecision> {
    const { rateLimiter, dailyCounter, usageMeter, clock } = this.dependencies;
    const logger = this.dependencies.logger ?? consoleLogger;

    if (rateLimiter && (await rateLimiter.exceeded({ workspaceId: input.workspaceId }))) {
      return { type: "rate_limited", message: SESSION_CREATE_RATE_LIMIT_MESSAGE };
    }

    if (dailyCounter) {
      const cap = dailyCounter.cap();
      if (cap > 0) {
        const day = clock.now().toISOString().slice(0, 10);
        const current = await dailyCounter.get({ workspaceId: input.workspaceId, day });
        if (current >= cap) {
          logger.warn("tenant exceeded daily session creation cap", {
            op: "quota.daily_session_cap",
            workspace_id: input.workspaceId,
            current,
            cap,
          });
          return {
            type: "rate_limited",
            reason: "daily_quota",
            message: `Daily session creation limit reached (${cap}/day for this tenant). Resets at 00:00 UTC.`,
          };
        }
        await dailyCounter.increment({ workspaceId: input.workspaceId, day, next: current + 1 });
      }
    }

    if (usageMeter && !input.isLocalRuntime) {
      try {
        const gate = await usageMeter.canStartSandbox({
          workspaceId: input.workspaceId,
          agentId: input.agentId,
        });
        if (!gate.ok) {
          return {
            type: "payment_required",
            message: gate.reason ?? SESSION_USAGE_REFUSED_MESSAGE,
            balanceCents: gate.balanceCents ?? 0,
          };
        }
      } catch (err) {
        logger.error("usage meter canStartSandbox failed; admitting (fail-open)", {
          op: "session.create.usage_gate_failed",
          workspace_id: input.workspaceId,
          agent_id: input.agentId,
          error_name: (err as Error)?.name ?? "unknown",
          error: (err as Error)?.message ?? String(err),
        });
      }
    }

    return { type: "admitted" };
  }
}

/**
 * Vault `environment_variable` / `cap_cli` credentials reach a sandbox only
 * as placeholders that egress substitutes (design §8.0, §0.7). A deployment
 * that cannot substitute (no forwarder gateway, no vendor substitution)
 * rejects such Sessions with 400; it never falls back to plaintext. Only
 * cloud placement: a self-hosted / local runtime brings its own egress.
 *
 * Also rejects Sessions whose Environment plain `env` collides with any
 * attached Vault `environment_variable` `secret_name` or `cap_cli` bootstrap
 * env var name (on both create and `vault_ids` update).
 */
export class SandboxCredentialAdmission implements SessionCreateAdmissionPort {
  constructor(
    private readonly next: SessionCreateAdmissionPort,
    private readonly sandbox: {
      /** The deployment substitutes placeholders at sandbox egress. */
      substitutes(): boolean;
      /** Credential ids in these Vaults that need substitution. */
      credentialIds(input: { workspaceId: string; vaultIds: readonly string[] }): Promise<readonly string[]>;
      /** Env var names claimed by attached Vault `environment_variable` / `cap_cli` credentials. */
      envNames?(input: { workspaceId: string; vaultIds: readonly string[] }): Promise<readonly string[]>;
    },
  ) {}

  private async checkVaults(input: SessionVaultAdmissionInput): Promise<SessionCreateAdmissionDecision> {
    const vaultIds = input.vaultIds;
    if (vaultIds.length === 0) return { type: "admitted" };
    if (!input.isLocalRuntime && !this.sandbox.substitutes()) {
      const ids = await this.sandbox.credentialIds({ workspaceId: input.workspaceId, vaultIds });
      if (ids.length > 0) {
        return {
          type: "invalid_request",
          message: `This deployment does not support sandbox credentials: Vault credentials ${ids.join(", ")} need egress substitution, and are never written to a sandbox in plaintext`,
        };
      }
    }
    if (
      this.sandbox.envNames !== undefined
      && input.environmentPlainEnv !== undefined
      && Object.keys(input.environmentPlainEnv).length > 0
    ) {
      const vaultNames = await this.sandbox.envNames({ workspaceId: input.workspaceId, vaultIds });
      const conflict = validateEnvironmentVaultEnvConflicts(input.environmentPlainEnv, vaultNames);
      if (conflict !== null) {
        return { type: "invalid_request", message: conflict };
      }
    }
    return { type: "admitted" };
  }

  async admit(input: SessionCreateAdmissionInput): Promise<SessionCreateAdmissionDecision> {
    const vaultDecision = await this.checkVaults({
      workspaceId: input.workspaceId,
      environmentId: input.environmentId,
      isLocalRuntime: input.isLocalRuntime,
      vaultIds: input.vaultIds ?? [],
      ...(input.environmentPlainEnv !== undefined && {
        environmentPlainEnv: input.environmentPlainEnv,
      }),
    });
    if (vaultDecision.type !== "admitted") return vaultDecision;
    return this.next.admit(input);
  }

  async admitVaultUpdate(input: SessionVaultAdmissionInput): Promise<SessionCreateAdmissionDecision> {
    const vaultDecision = await this.checkVaults(input);
    if (vaultDecision.type !== "admitted") return vaultDecision;
    if (this.next.admitVaultUpdate !== undefined) {
      return this.next.admitVaultUpdate(input);
    }
    return { type: "admitted" };
  }
}
