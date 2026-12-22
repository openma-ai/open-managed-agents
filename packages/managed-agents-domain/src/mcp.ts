/**
 * Authoritative MCP configuration, header safety, option capability audit, and
 * public projection contract shared across Node and Cloudflare hosts.
 *
 * Pure zero-dependency domain logic (issue #542):
 * - Clearly distinguishes saved configuration, executable configuration, and
 *   public response projection (standalone Agent vs embedded Session vs CMA).
 * - Enforces one sensitive/malformed/reserved HTTP header policy everywhere
 *   (agent create/update, session admission, and defense-in-depth proxy send).
 * - Owns the canonical withheld-header set for the shared MCP proxy.
 */

import type { AgentMcpServer, AgentMcpServerInput } from "./agents/definition";

export type McpTransportKind = "http" | "stdio";
export type McpConnectionOrigin = "service" | "environment";
export type McpPublicProjectionTarget =
  | "standalone_agent"
  | "session_agent"
  | "cma_agent";

export type McpHeaderValidationCode =
  | "sensitive_mcp_header"
  | "invalid_mcp_header";

export interface McpHeaderValidationError {
  readonly code: McpHeaderValidationCode;
  readonly headerName?: string;
  readonly message: string;
}

export type McpUnsupportedCapability =
  | "mcp_stdio"
  | "mcp_environment_origin"
  | "mcp_credential_selection"
  | "mcp_required_initialization"
  | "mcp_request_metadata";

export interface McpOptionAuditFinding {
  readonly path: string;
  readonly capability: McpUnsupportedCapability;
}

/** Saved HTTP MCP transport configuration on a standalone Agent. */
export interface SavedHttpMcpTransport {
  readonly type: "http";
  readonly server_url: string;
  readonly headers: Readonly<Record<string, string>>;
}

/** Saved stdio MCP transport configuration on a standalone Agent. */
export interface SavedStdioMcpTransport {
  readonly type: "stdio";
  readonly command: string;
  readonly cwd: string;
  readonly args: readonly string[];
  readonly env_vars: readonly string[];
}

/** Saved MCP tool configuration (OpenAI Agents API shape). */
export interface SavedMcpToolConfig {
  readonly type: "mcp";
  readonly server_label: string;
  readonly transport: SavedHttpMcpTransport | SavedStdioMcpTransport;
  readonly allowed_tools: readonly string[] | null;
  readonly connection_origin: McpConnectionOrigin;
  readonly credential_id: string | null;
  readonly required: boolean;
  readonly request_metadata: Readonly<Record<string, unknown>>;
}

/** Executable MCP server pinned in a Session's immutable agent snapshot. */
export type ExecutableMcpServerConfig = AgentMcpServer;

/** RFC 9110 §5.6.2 HTTP header field-name token (`tchar+`). */
export const HTTP_HEADER_NAME_PATTERN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/u;

/** Maximum static headers allowed on a single HTTP MCP server. */
export const MAX_MCP_STATIC_HEADERS = 32;
export const MAX_MCP_HEADER_NAME_LENGTH = 128;
export const MAX_MCP_HEADER_VALUE_LENGTH = 4096;

/**
 * Caller headers the shared MCP proxy NEVER forwards upstream: caller
 * credentials authenticating to OpenMA, edge identity headers, and cookies.
 */
export const MCP_PROXY_WITHHELD_HEADER_NAMES: readonly string[] = [
  "authorization",
  "proxy-authorization",
  "cookie",
  "set-cookie",
  "x-api-key",
  "api-key",
  "x-auth-token",
  "x-access-token",
  "x-active-tenant",
  "cf-connecting-ip",
  "cf-ray",
  "x-forwarded-for",
  "x-forwarded-proto",
  "x-forwarded-host",
  "x-real-ip",
];

/** Caller header prefixes withheld from upstream MCP servers. */
export const MCP_PROXY_WITHHELD_HEADER_PREFIXES: readonly string[] = ["x-oma-"];

/**
 * Exact lowercased header names classified as sensitive credentials/secrets.
 * Sensitive headers are rejected on static MCP configurations; secrets must be
 * stored in a Vault credential and injected by the trusted proxy.
 */
export const MCP_SENSITIVE_HEADER_NAMES: ReadonlySet<string> = new Set([
  "authorization",
  "proxy-authorization",
  "www-authenticate",
  "proxy-authenticate",
  "cookie",
  "set-cookie",
  "x-api-key",
  "api-key",
  "apikey",
  "x-apikey",
  "x-auth-token",
  "x-access-token",
  "x-csrf-token",
  "x-xsrf-token",
  "x-session-token",
  "x-session-id",
  "x-secret-key",
  "x-private-key",
  "x-client-secret",
]);

/**
 * Hop-by-hop, HTTP framing, edge-spoofing, and MCP protocol headers that may
 * not be set statically on an MCP server configuration.
 */
export const MCP_RESERVED_HEADER_NAMES: ReadonlySet<string> = new Set([
  "accept",
  "host",
  "connection",
  "keep-alive",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "content-length",
  "content-encoding",
  "content-type",
  "expect",
  "x-active-tenant",
  "cf-connecting-ip",
  "cf-ray",
  "x-forwarded-for",
  "x-forwarded-proto",
  "x-forwarded-host",
  "x-real-ip",
  "mcp-session-id",
  "mcp-protocol-version",
  "last-event-id",
]);

export const MCP_RESERVED_HEADER_PREFIXES: readonly string[] = [
  "x-oma-",
  "cf-",
  "x-forwarded-",
];

const SENSITIVE_HEADER_SUBSTRING =
  /(?:token|secret|password|passwd|passphrase|credential|apikey|cookie|bearer|oauth|jwt)/u;

const SENSITIVE_COMPOUND_KEY =
  /(?:^|[-_.])(?:api|access|private|secret|session|signing|client|auth|master|encryption)[-_.]key(?:$|[-_.])/u;

const SENSITIVE_AUTH_SEGMENTS = new Set([
  "auth",
  "authn",
  "authz",
  "authorization",
  "authenticate",
]);

const SENSITIVE_VALUE_PREFIXES: readonly string[] = [
  "oma_vault_",
  "oma_sbx_",
  "sk-ant-req-",
];

export function isValidHttpHeaderName(name: string): boolean {
  return (
    name.length > 0 &&
    name.length <= MAX_MCP_HEADER_NAME_LENGTH &&
    HTTP_HEADER_NAME_PATTERN.test(name)
  );
}

/**
 * Valid Fetch / RFC 9110 header value: string within byte-string range
 * (`0x09` HTAB or `0x20..0x7E` / `0x80..0xFF`), no CR/LF/NUL/CTL characters.
 */
export function isValidHttpHeaderValue(value: string): boolean {
  if (value.length > MAX_MCP_HEADER_VALUE_LENGTH) return false;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code === 0x09) continue;
    if (code < 0x20 || code === 0x7f || code > 0xff) return false;
  }
  return true;
}

export function isSensitiveMcpHeaderName(name: string): boolean {
  const lower = name.toLowerCase();
  if (MCP_SENSITIVE_HEADER_NAMES.has(lower)) return true;
  if (SENSITIVE_HEADER_SUBSTRING.test(lower)) return true;
  if (SENSITIVE_COMPOUND_KEY.test(lower)) return true;
  return lower
    .split(/[-_.]+/u)
    .some((segment) => SENSITIVE_AUTH_SEGMENTS.has(segment));
}

export function isSensitiveMcpHeaderValue(value: string): boolean {
  return SENSITIVE_VALUE_PREFIXES.some((prefix) => value.includes(prefix));
}

export function isReservedMcpHeaderName(name: string): boolean {
  const lower = name.toLowerCase();
  if (MCP_RESERVED_HEADER_NAMES.has(lower)) return true;
  return MCP_RESERVED_HEADER_PREFIXES.some((prefix) => lower.startsWith(prefix));
}

/**
 * Validate a static HTTP MCP headers map.
 *
 * Returns a typed domain error or `null` when every entry is a valid, safe,
 * non-secret, non-reserved HTTP header. Error messages NEVER include header
 * values so secrets attempted in headers cannot leak into logs or responses.
 */
export function validateMcpHttpHeaders(
  headers: unknown,
  fieldLabel = "transport.headers",
): McpHeaderValidationError | null {
  if (headers === undefined || headers === null) return null;
  if (typeof headers !== "object" || Array.isArray(headers)) {
    return {
      code: "invalid_mcp_header",
      message: `${fieldLabel} must be an object mapping header names to string values`,
    };
  }
  const entries = Object.entries(headers as Record<string, unknown>);
  if (entries.length > MAX_MCP_STATIC_HEADERS) {
    return {
      code: "invalid_mcp_header",
      message: `${fieldLabel} may contain at most ${MAX_MCP_STATIC_HEADERS} headers`,
    };
  }
  const seenLower = new Set<string>();
  for (const [name, value] of entries) {
    if (!isValidHttpHeaderName(name)) {
      return {
        code: "invalid_mcp_header",
        message: `${fieldLabel} contains a malformed HTTP header name`,
      };
    }
    const lower = name.toLowerCase();
    if (seenLower.has(lower)) {
      return {
        code: "invalid_mcp_header",
        headerName: name,
        message: `${fieldLabel} contains duplicate header "${name}" (HTTP header names are case-insensitive)`,
      };
    }
    seenLower.add(lower);
    if (typeof value !== "string" || !isValidHttpHeaderValue(value)) {
      return {
        code: "invalid_mcp_header",
        headerName: name,
        message: `${fieldLabel} contains a malformed HTTP header value for "${name}"`,
      };
    }
    if (isSensitiveMcpHeaderName(name)) {
      return {
        code: "sensitive_mcp_header",
        headerName: name,
        message: `${fieldLabel} cannot include sensitive header "${name}"; store upstream MCP credentials in a Vault instead`,
      };
    }
    if (isSensitiveMcpHeaderValue(value)) {
      return {
        code: "sensitive_mcp_header",
        headerName: name,
        message: `${fieldLabel} cannot include a secret or platform token value in header "${name}"`,
      };
    }
    if (isReservedMcpHeaderName(name)) {
      return {
        code: "invalid_mcp_header",
        headerName: name,
        message: `${fieldLabel} cannot set reserved transport or control header "${name}"`,
      };
    }
  }
  return null;
}

/**
 * Defense-in-depth sanitizer used at the MCP proxy forwarding boundary: keeps
 * only validated safe, non-secret, non-reserved static HTTP headers.
 */
export function sanitizeSafeMcpHeaders(
  headers: Readonly<Record<string, string>> | undefined | null,
): Record<string, string> {
  if (headers === undefined || headers === null || typeof headers !== "object" || Array.isArray(headers)) {
    return {};
  }
  const safe: Record<string, string> = {};
  const seenLower = new Set<string>();
  for (const [name, value] of Object.entries(headers)) {
    if (typeof value !== "string") continue;
    if (!isValidHttpHeaderName(name) || !isValidHttpHeaderValue(value)) continue;
    const lower = name.toLowerCase();
    if (seenLower.has(lower)) continue;
    if (isSensitiveMcpHeaderName(name) || isSensitiveMcpHeaderValue(value) || isReservedMcpHeaderName(name)) {
      continue;
    }
    seenLower.add(lower);
    safe[name] = value;
  }
  return safe;
}

/** Validate static HTTP headers across every URL MCP server on an Agent/Session. */
export function validateAgentMcpServerHeaders(
  mcpServers: readonly Pick<AgentMcpServerInput, "name" | "type">[],
): McpHeaderValidationError | null {
  for (const server of mcpServers) {
    if (server.type !== "url") continue;
    const candidate = server as { headers?: unknown };
    if (candidate.headers === undefined) continue;
    const error = validateMcpHttpHeaders(
      candidate.headers,
      `mcp_servers[${server.name}].headers`,
    );
    if (error !== null) return error;
  }
  return null;
}

/**
 * Audit an OpenAI-shaped MCP tool entry for runtime options not enacted by the
 * shared MCP gateway. Safe non-secret HTTP headers ARE enacted end-to-end by
 * the shared proxy and are NOT reported as unsupported; sensitive or malformed
 * headers must be rejected earlier with `validateMcpHttpHeaders`.
 */
export function auditMcpToolOptions(
  tool: {
    readonly type?: string;
    readonly transport?: { readonly type?: string };
    readonly connection_origin?: string | null;
    readonly credential_id?: string | null;
    readonly required?: boolean | null;
    readonly request_metadata?: Readonly<Record<string, unknown>> | null;
  },
  toolIndex: number,
): McpOptionAuditFinding[] {
  if (tool.type !== "mcp") return [];
  const findings: McpOptionAuditFinding[] = [];
  const add = (field: string, capability: McpUnsupportedCapability) =>
    findings.push({ path: `tools.${toolIndex}${field}`, capability });
  if (tool.transport?.type === "stdio") add(".transport", "mcp_stdio");
  if (tool.connection_origin === "environment") {
    add(".connection_origin", "mcp_environment_origin");
  }
  if (tool.credential_id != null) {
    add(".credential_id", "mcp_credential_selection");
  }
  if (tool.required) add(".required", "mcp_required_initialization");
  if (tool.request_metadata && Object.keys(tool.request_metadata).length > 0) {
    add(".request_metadata", "mcp_request_metadata");
  }
  return findings;
}

/**
 * Public response projection for an HTTP MCP transport.
 *
 * Preserves the official SDK contract distinction:
 * - `"standalone_agent"` (`Agent.tools[*].transport`): includes safe non-secret `headers` (never sensitive headers).
 * - `"session_agent"` (`AgentSession.agent.tools[*].transport`): omits `headers`.
 */
export function projectPublicHttpMcpTransport(
  transport: { readonly type: "http"; readonly server_url: string; readonly headers?: Readonly<Record<string, string>> },
  target: "standalone_agent",
): { type: "http"; server_url: string; headers: Record<string, string> };
export function projectPublicHttpMcpTransport(
  transport: { readonly type: "http"; readonly server_url: string; readonly headers?: Readonly<Record<string, string>> },
  target: "session_agent",
): { type: "http"; server_url: string };
export function projectPublicHttpMcpTransport(
  transport: { readonly type: "http"; readonly server_url: string; readonly headers?: Readonly<Record<string, string>> },
  target: "standalone_agent" | "session_agent",
): { type: "http"; server_url: string; headers?: Record<string, string> } {
  if (target === "session_agent") {
    return { type: "http", server_url: transport.server_url };
  }
  return {
    type: "http",
    server_url: transport.server_url,
    headers: { ...(transport.headers ?? {}) },
  };
}
