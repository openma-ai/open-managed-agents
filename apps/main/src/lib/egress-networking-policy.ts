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
} from "@open-managed-agents/managed-agents-adapters-sql";
import { CfD1SqlClient } from "@open-managed-agents/sql-client/adapters/cf-d1";
import type { CredentialEgressScope } from "@open-managed-agents/managed-credential-resolver";

const UNRESTRICTED_POLICY: SandboxEgressNetworkingPolicy = {
  type: "unrestricted",
  allowedHosts: [],
  packageHosts: [],
  mcpHosts: [],
  channelHosts: [],
};

interface SessionRow {
  environment_id: string | null;
  document: string;
}

export async function resolveCloudflareEgressNetworkingPolicy(
  db: D1Database,
  scope: CredentialEgressScope,
): Promise<SandboxEgressNetworkingPolicy | null> {
  const client = new CfD1SqlClient(db);
  // Read the indexed `environment_id` column alongside `document` so minimal
  // rows that omit `environmentId` inside `document` never bind `undefined` to
  // Cloudflare D1 (which throws D1_TYPE_ERROR).
  const row = await client
    .prepare(
      `SELECT environment_id, document
         FROM managed_sessions
        WHERE workspace_id = ? AND id = ?`,
    )
    .bind(scope.workspaceId, scope.sessionId)
    .first<SessionRow>();
  if (row === null) return null;

  let parsed: { environmentId?: unknown; agent?: unknown; resources?: unknown } = {};
  try {
    const raw = JSON.parse(row.document);
    if (raw && typeof raw === "object") parsed = raw as typeof parsed;
  } catch {
    // Minimal or malformed document falls back to the indexed column.
  }

  const environmentId =
    (typeof parsed.environmentId === "string" && parsed.environmentId.length > 0
      ? parsed.environmentId
      : null) ??
    (typeof row.environment_id === "string" && row.environment_id.length > 0
      ? row.environment_id
      : null);
  if (environmentId === null) return UNRESTRICTED_POLICY;

  const environment = await new SqlSessionEnvironmentSource(client).find({
    workspaceId: scope.workspaceId,
    environmentId,
  });
  if (environment === null || environment.config.type !== "cloud") {
    return UNRESTRICTED_POLICY;
  }
  return compileSandboxEgressNetworkingPolicy({
    networking: environment.config.networking,
    mcpHosts: extractMcpServerHosts(parsed.agent as Parameters<typeof extractMcpServerHosts>[0]),
    channelHosts: Array.isArray(parsed.resources)
      ? extractRepositoryChannelHosts(parsed.resources)
      : [],
  });
}
