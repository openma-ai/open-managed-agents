/**
 * Node self-hosted Environment networking enforcement helpers (#295).
 *
 * Kept out of `packages/control-plane-node/src/modules/node-managed.ts` to
 * respect the strict line ratchet in `scripts/check-session-ratchets.mjs`.
 */

import {
  compileSandboxEgressNetworkingPolicy,
  extractMcpServerHosts,
  extractRepositoryChannelHosts,
  type SandboxEgressNetworkingPolicy,
} from "@open-managed-agents/domain/networking";
import {
  SandboxCredentialAdmission,
  type Environment,
  type Session,
  type SessionCreateAdmissionDecision,
  type SessionCreateAdmissionInput,
  type SessionCreateAdmissionLogger,
  type SessionCreateAdmissionPort,
  type SessionEnvironmentSourcePort,
  type SessionVaultAdmissionInput,
  type WorkspaceUsageSourcePort,
} from "@open-managed-agents/managed-agents-application";
import type { CredentialEgressScope } from "@open-managed-agents/managed-credential-resolver";
import type { Logger } from "@open-managed-agents/observability";
import type { SandboxNetworkEnforcement } from "@open-managed-agents/sandbox-port-kit";
import type { SqlClient } from "@open-managed-agents/sql-client";

import type { NodeUsageConfig } from "../config.js";
import { createNodeWhiteBoxAdmission } from "./node-whitebox-quota.js";

export interface NodeEgressNetworkingContext {
  session: Pick<Session, "agent" | "resources">;
  environment: Environment;
}

/**
 * Resolves a Session's live Environment networking policy for `/v1/oma/egress`
 * (`/resolve`, `/forward`, `/sign`), including `allowed_hosts`,
 * `allow_package_managers` (CMA `PACKAGE_HOSTS`), `allow_mcp_servers` agent
 * MCP server hosts, and attached `github_repository` platform channels.
 */
export function createNodeEgressNetworkingPolicyResolver(input: {
  findExecutionContext(scope: { workspaceId: string; sessionId: string }): Promise<NodeEgressNetworkingContext | null>;
}): (scope: CredentialEgressScope) => Promise<SandboxEgressNetworkingPolicy | null> {
  return async (scope) => {
    const found = await input.findExecutionContext({
      workspaceId: scope.workspaceId,
      sessionId: scope.sessionId,
    });
    if (found === null) return null;
    if (found.environment.config.type !== "cloud") {
      return {
        type: "unrestricted",
        allowedHosts: [],
        packageHosts: [],
        mcpHosts: [],
        channelHosts: [],
      };
    }
    return compileSandboxEgressNetworkingPolicy({
      networking: found.environment.config.networking,
      mcpHosts: extractMcpServerHosts(found.session.agent),
      channelHosts: extractRepositoryChannelHosts(found.session.resources),
    });
  };
}

/**
 * Rejects Session creation with `400 invalid_request_error` when a cloud
 * Environment requests `networking.type === "limited"` on a sandbox provider
 * that does not enforce sandbox-layer networking (no `applyFirewall` or native
 * network isolation), preventing silent pass-through (#295).
 */
export class LimitedNetworkingAdmission implements SessionCreateAdmissionPort {
  constructor(
    private readonly next: SessionCreateAdmissionPort,
    private readonly deps: {
      networkEnforcement(): SandboxNetworkEnforcement;
      providerName(): string;
      environments: SessionEnvironmentSourcePort;
      allowAdvisory?: boolean;
    },
  ) {}

  async admit(input: SessionCreateAdmissionInput): Promise<SessionCreateAdmissionDecision> {
    if (!input.isLocalRuntime && this.deps.allowAdvisory !== true && this.deps.networkEnforcement() !== "enforced") {
      const environment = await this.deps.environments.find({
        workspaceId: input.workspaceId,
        environmentId: input.environmentId,
      });
      if (environment?.config.type === "cloud" && environment.config.networking.type === "limited") {
        const provider = this.deps.providerName();
        return {
          type: "invalid_request",
          message:
            `Sandbox provider "${provider}" cannot enforce limited environment networking at the sandbox layer ` +
            `(no non-bypassable firewall or network isolation). Use an enforced provider ` +
            `(cloudflare, e2b, opensandbox, mabox, or docker with --network=none/isolated egress) ` +
            `or configure an unrestricted environment.`,
        };
      }
    }
    return this.next.admit(input);
  }

  async admitVaultUpdate(input: SessionVaultAdmissionInput): Promise<SessionCreateAdmissionDecision> {
    if (this.next.admitVaultUpdate !== undefined) {
      return this.next.admitVaultUpdate(input);
    }
    return { type: "admitted" };
  }
}

/** Composes Node Session-create admission: limited networking + credential substitution + white-box quota + optional custom hook. */
export function createNodeSessionAdmission(deps: {
  substitutes(): boolean;
  credentialIds(scope: { workspaceId: string; vaultIds: readonly string[] }): Promise<readonly string[]>;
  envNames?(scope: { workspaceId: string; vaultIds: readonly string[] }): Promise<readonly string[]>;
  networkEnforcement(): SandboxNetworkEnforcement;
  providerName(): string;
  environments: SessionEnvironmentSourcePort;
  allowAdvisoryLimitedNetworking?: boolean;
  sql?: SqlClient;
  usage?: NodeUsageConfig;
  workspaceUsageSource?: WorkspaceUsageSourcePort;
  customAdmission?: SessionCreateAdmissionPort;
  clock?: { now(): Date };
  logger?: Logger | SessionCreateAdmissionLogger;
}): SessionCreateAdmissionPort {
  const base = createNodeWhiteBoxAdmission({
    sql: deps.sql,
    usage: deps.usage,
    workspaceUsageSource: deps.workspaceUsageSource,
    customAdmission: deps.customAdmission,
    clock: deps.clock,
    logger: deps.logger,
  });
  const credentials = new SandboxCredentialAdmission(base, {
    substitutes: deps.substitutes,
    credentialIds: deps.credentialIds,
    ...(deps.envNames === undefined ? {} : { envNames: deps.envNames }),
  });
  return new LimitedNetworkingAdmission(credentials, {
    networkEnforcement: deps.networkEnforcement,
    providerName: deps.providerName,
    environments: deps.environments,
    ...(deps.allowAdvisoryLimitedNetworking === true ? { allowAdvisory: true } : {}),
  });
}
