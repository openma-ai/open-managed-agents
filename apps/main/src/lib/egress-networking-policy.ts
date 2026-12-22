/**
 * Cloudflare main-worker helper resolving a Session's compiled Environment
 * networking policy for `/v1/oma/egress` and `McpProxyRpc.credentialEgress`.
 */

import {
  compileSandboxEgressNetworkingPolicy,
  extractMcpServerHosts,
  extractRepositoryChannelHosts,
  type SandboxEgressNetworkingPolicy,
} from "@open-managed-agents/domain/networking";
import {
  SqlSessionEnvironmentSource,
  SqlSessionSource,
} from "@open-managed-agents/managed-agents-adapters-sql";
import { CfD1SqlClient } from "@open-managed-agents/sql-client/adapters/cf-d1";
import type { CredentialEgressScope } from "@open-managed-agents/managed-credential-resolver";

export async function resolveCloudflareEgressNetworkingPolicy(
  db: D1Database,
  scope: CredentialEgressScope,
): Promise<SandboxEgressNetworkingPolicy | null> {
  const client = new CfD1SqlClient(db);
  const session = await new SqlSessionSource(client).find({
    workspaceId: scope.workspaceId,
    sessionId: scope.sessionId,
  });
  if (session === null) return null;
  const environment = await new SqlSessionEnvironmentSource(client).find({
    workspaceId: scope.workspaceId,
    environmentId: session.environmentId,
  });
  if (environment === null || environment.config.type !== "cloud") {
    return {
      type: "unrestricted",
      allowedHosts: [],
      packageHosts: [],
      mcpHosts: [],
      channelHosts: [],
    };
  }
  return compileSandboxEgressNetworkingPolicy({
    networking: environment.config.networking,
    mcpHosts: extractMcpServerHosts(session.agent),
    channelHosts: extractRepositoryChannelHosts(session.resources),
  });
}
