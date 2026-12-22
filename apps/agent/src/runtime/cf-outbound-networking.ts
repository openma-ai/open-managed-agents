/**
 * Cloudflare sandbox outbound networking helpers (#295).
 *
 * Kept out of `session-do.ts` to respect the strict line ratchet in
 * `scripts/check-session-ratchets.mjs`. Compiles Environment networking
 * (`limited` / `unrestricted`, `allowed_hosts`, `allow_package_managers`,
 * `allow_mcp_servers` MCP hosts, and attached `github_repository` channels)
 * into serializable `OutboundContextParams.networking` and evaluates + audits
 * every outbound request in `OmaOutbound`.
 */

import {
  compileSandboxEgressNetworkingPolicy,
  createSandboxEgressAuditEvent,
  evaluateSandboxEgressHost,
  formatBlockedEgressMessage,
  type EnvironmentNetworkingLike,
  type SandboxEgressAuditEvent,
  type SandboxEgressDecision,
  type SandboxEgressNetworkingPolicy,
} from "@open-managed-agents/domain/networking";
import type { EgressPolicy } from "@open-managed-agents/sandbox";
import { log, logWarn } from "@open-managed-agents/shared";

/** JSON-serializable networking policy stored on OmaSandbox's outbound rules. */
export interface OutboundNetworkingPolicy {
  type: "unrestricted" | "limited";
  allowedHosts: string[];
  packageHosts: string[];
  mcpHosts: string[];
  channelHosts: string[];
}

type AuditObserver = (event: SandboxEgressAuditEvent) => void;
let auditObserverForTest: AuditObserver | null = null;

/** Test-only hook to observe deterministic session-scoped egress audit events. */
export function setCloudflareEgressAuditObserverForTest(observer: AuditObserver | null): void {
  auditObserverForTest = observer;
}

/**
 * Compile an `EgressPolicy` plus attached platform channels (e.g.
 * `github_repository` hosts) into a serializable `OutboundNetworkingPolicy`.
 * Returns `undefined` for `null` or `unrestricted` policies so unrestricted
 * bindings remain minimal and byte-compatible with existing tests.
 */
export function outboundNetworkingFromEgressPolicy(
  policy: EgressPolicy | null | undefined,
  channelHosts: readonly string[] = [],
): OutboundNetworkingPolicy | undefined {
  if (!policy || policy.networking.type !== "limited") return undefined;
  return {
    type: "limited",
    allowedHosts: [...policy.networking.hosts],
    packageHosts: [...policy.networking.packageSources],
    mcpHosts: [...policy.networking.mcpHosts],
    channelHosts: [...new Set(channelHosts.map((h) => h.trim().toLowerCase()).filter(Boolean))].sort(),
  };
}

/**
 * Compile raw Environment networking config + MCP/channel hosts into an
 * `OutboundNetworkingPolicy`. Returns `undefined` when `unrestricted` or unset.
 */
export function outboundNetworkingFromEnvironment(input: {
  networking?: EnvironmentNetworkingLike | null;
  mcpHosts?: readonly string[];
  channelHosts?: readonly string[];
}): OutboundNetworkingPolicy | undefined {
  const compiled = compileSandboxEgressNetworkingPolicy(input);
  if (compiled.type !== "limited") return undefined;
  return {
    type: "limited",
    allowedHosts: [...compiled.allowedHosts],
    packageHosts: [...compiled.packageHosts],
    mcpHosts: [...compiled.mcpHosts],
    channelHosts: [...compiled.channelHosts],
  };
}

export function emitCloudflareEgressAudit(event: SandboxEgressAuditEvent): void {
  auditObserverForTest?.(event);
  const ctx = {
    ...event,
    session_id: event.sessionId,
    ...(event.workspaceId !== undefined ? { tenant_id: event.workspaceId } : {}),
  };
  if (event.decision === "deny") {
    logWarn(ctx, "Outbound request blocked by environment networking policy");
  } else {
    log(ctx, "Outbound request allowed by environment networking policy");
  }
}

export function evaluateCloudflareOutboundNetworking(
  params: {
    sessionId?: string;
    tenantId?: string;
    networking?: SandboxEgressNetworkingPolicy | null;
  },
  request: Request,
): { decision: SandboxEgressDecision; blockedResponse: Response | null } {
  const url = new URL(request.url);
  const decision = evaluateSandboxEgressHost(params.networking, url.hostname);
  const audit = createSandboxEgressAuditEvent(decision, {
    sessionId: params.sessionId ?? "unknown",
    ...(params.tenantId !== undefined ? { workspaceId: params.tenantId } : {}),
    protocol: url.protocol.replace(/:$/u, ""),
    method: request.method,
  });
  emitCloudflareEgressAudit(audit);
  if (decision.decision === "deny") {
    return {
      decision,
      blockedResponse: new Response(formatBlockedEgressMessage(decision.host), {
        status: 403,
        headers: { "content-type": "text/plain; charset=utf-8" },
      }),
    };
  }
  return { decision, blockedResponse: null };
}
