// Self-contained networking policy matcher and session-scoped audit logger
// for the bundled in-sandbox relay (`relay.cjs`). Mirrors
// `@open-managed-agents/domain/networking` CMA host matching semantics with
// zero workspace dependencies so the embedded bundle stays minimal.

export interface RelayNetworkingPolicy {
  type: "unrestricted" | "limited";
  allowedHosts: string[];
  packageHosts: string[];
  mcpHosts: string[];
  channelHosts: string[];
}

export type RelayEgressDecisionRule =
  | "unrestricted"
  | "allowed_host"
  | "package_manager"
  | "mcp_server"
  | "platform_channel"
  | "networking_limited";

export interface RelayEgressDecision {
  decision: "allow" | "deny";
  host: string;
  rule: RelayEgressDecisionRule;
}

export interface RelayEgressAuditEvent {
  op: "sandbox.egress.decision";
  sessionId: string;
  host: string;
  decision: "allow" | "deny";
  rule: RelayEgressDecisionRule;
  protocol: "http" | "https";
  method: string;
}

export function formatRelayBlockedMessage(host: string): string {
  return `Outbound request to host "${host}" blocked by environment networking policy`;
}

function normalizeHost(hostname: string): string | null {
  const raw = hostname.trim();
  if (raw.length === 0 || /[\s/:@?#[\]*\\]/u.test(raw)) return null;
  if (raw.startsWith(".") || raw.includes("..")) return null;
  let ascii: string;
  try {
    ascii = new URL(`https://${raw}`).hostname;
  } catch {
    return null;
  }
  ascii = ascii.replace(/\.+$/u, "").toLowerCase();
  if (ascii.length === 0 || ascii.split(".").some((label) => label.length === 0)) return null;
  return ascii;
}

function matchesPattern(hostname: string, pattern: string): boolean {
  const target = normalizeHost(hostname);
  if (target === null) return false;
  const raw = pattern.trim();
  if (raw.length === 0) return false;
  const wildcard = raw.startsWith("*.");
  const base = normalizeHost(wildcard ? raw.slice(2) : raw);
  if (base === null) return false;
  if (!wildcard) return target === base;
  const suffix = `.${base}`;
  return target.endsWith(suffix) && target.length > suffix.length;
}

function normalizeTargetHost(hostname: string): string {
  const bare = hostname.trim().replace(/^\[|\]$/gu, "").replace(/\.+$/u, "");
  return normalizeHost(bare) ?? bare.toLowerCase();
}

export function evaluateRelayNetworking(
  policy: RelayNetworkingPolicy | undefined,
  hostname: string,
): RelayEgressDecision {
  const host = normalizeTargetHost(hostname);
  if (!policy || policy.type !== "limited") {
    return { decision: "allow", host, rule: "unrestricted" };
  }
  if (policy.allowedHosts.some((p) => matchesPattern(host, p))) {
    return { decision: "allow", host, rule: "allowed_host" };
  }
  if (policy.packageHosts.some((p) => matchesPattern(host, p))) {
    return { decision: "allow", host, rule: "package_manager" };
  }
  if (policy.mcpHosts.some((p) => matchesPattern(host, p))) {
    return { decision: "allow", host, rule: "mcp_server" };
  }
  if (policy.channelHosts.some((p) => matchesPattern(host, p))) {
    return { decision: "allow", host, rule: "platform_channel" };
  }
  return { decision: "deny", host, rule: "networking_limited" };
}

export function validateRelayNetworkingPolicy(value: unknown): RelayNetworkingPolicy {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("networking policy must be an object");
  }
  const candidate = value as Record<string, unknown>;
  if (candidate.type !== "unrestricted" && candidate.type !== "limited") {
    throw new Error("networking policy type must be 'unrestricted' or 'limited'");
  }
  const readList = (name: string): string[] => {
    const list = candidate[name];
    if (list === undefined) return [];
    if (!Array.isArray(list) || list.some((item) => typeof item !== "string")) {
      throw new Error(`networking.${name} must be an array of strings`);
    }
    return [...list];
  };
  return {
    type: candidate.type,
    allowedHosts: readList("allowedHosts"),
    packageHosts: readList("packageHosts"),
    mcpHosts: readList("mcpHosts"),
    channelHosts: readList("channelHosts"),
  };
}

export function emitRelayAuditLog(event: RelayEgressAuditEvent): void {
  process.stderr.write(`${JSON.stringify({ ...event, session_id: event.sessionId })}\n`);
}
