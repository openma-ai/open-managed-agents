// The Session's EgressPolicy (design §0.1), compiled the same way on every
// control plane: the Environment networking plus the Session's sandbox
// substitutions. Shared by the Cloudflare and Node compositions.

import {
  CMA_PACKAGE_MANAGER_HOSTS,
  PACKAGE_REGISTRY_HOSTS,
  extractMcpServerHosts,
  isIpLiteral,
  normalizeHostname,
} from "@open-managed-agents/domain/networking";
import type { EgressPolicy, Substitution } from "@open-managed-agents/sandbox";
import type { RuntimeResourceScope } from "@open-managed-agents/runtime-resource-contract";

/** Networking as stored on the Environment config. */
export interface SessionNetworking {
  type?: string;
  allowed_hosts?: string[];
  allow_package_managers?: boolean;
  allow_mcp_servers?: boolean;
}

export interface SessionEgressContext {
  /** Hostnames of MCP servers configured on the session's agent (and predefined subagents). */
  mcpHosts?: readonly string[];
}

/** Public package managers and code hosts `allow_package_managers` opens
 * (aligned with Claude Managed Agents). */
export const PACKAGE_HOSTS: readonly string[] = CMA_PACKAGE_MANAGER_HOSTS;
export { PACKAGE_REGISTRY_HOSTS, extractMcpServerHosts };

function normalizeMcpHosts(hosts: readonly string[] | undefined): string[] {
  if (!hosts || hosts.length === 0) return [];
  const out = new Set<string>();
  for (const host of hosts) {
    const normalized = normalizeHostname(host);
    if (normalized !== null && !isIpLiteral(normalized)) {
      out.add(normalized);
    }
  }
  return [...out].sort();
}

/** Environment networking + substitutions → EgressPolicy. Unrestricted (or
 * unset) without substitutions → null. */
export function sessionEgressPolicy(
  scope: RuntimeResourceScope,
  networking: SessionNetworking | undefined,
  substitutions: Substitution[] = [],
  context?: SessionEgressContext,
): EgressPolicy | null {
  if (networking?.type !== "limited" && substitutions.length === 0) return null;
  return {
    scope: { workspaceId: scope.workspaceId, sessionId: scope.sessionId, generation: 1 },
    networking: networking?.type === "limited"
      ? {
          type: "limited",
          hosts: [...(networking.allowed_hosts ?? [])],
          packageSources: networking.allow_package_managers ? [...PACKAGE_HOSTS] : [],
          mcpHosts: networking.allow_mcp_servers ? normalizeMcpHosts(context?.mcpHosts) : [],
        }
      : { type: "unrestricted" },
    substitutions,
  };
}

/** The Session's placeholder environment (what the sandbox env gets for
 * environment_variable and cap_cli credentials) as substitutions. The
 * gateway holds the hosts and values and matches them (/resolve,
 * /forward), so a substitution here only marks "this Session needs the
 * forwarder" and carries its placeholder; credentialId is a label. */
export function placeholderSubstitutions(env: Readonly<Record<string, string>>, label: string): Substitution[] {
  return Object.entries(env).map(([envName, placeholder]) => ({
    credentialId: `${label}:${envName}`,
    envName,
    placeholder,
    hosts: [],
    inject: { header: true, body: false },
  }));
}
