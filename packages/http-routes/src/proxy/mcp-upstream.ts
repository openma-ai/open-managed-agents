import {
  MCP_PROXY_WITHHELD_HEADER_NAMES,
  MCP_PROXY_WITHHELD_HEADER_PREFIXES,
  sanitizeSafeMcpHeaders,
} from "@open-managed-agents/managed-credential-resolver";
import { proxyUpstream } from "./forward";

/**
 * Caller headers an MCP proxy never forwards upstream: credentials that
 * authenticate the caller to OpenMA (the upstream gets the Vault bearer
 * instead), edge metadata about the caller, and OpenMA routing headers.
 * Authoritative list owned by `@open-managed-agents/domain/mcp`.
 */
export const MCP_PROXY_WITHHELD_HEADERS: readonly string[] = MCP_PROXY_WITHHELD_HEADER_NAMES;

const MCP_PROXY_WITHHELD_PREFIXES: readonly string[] = MCP_PROXY_WITHHELD_HEADER_PREFIXES;

export interface SendMcpUpstreamInput {
  readonly upstreamUrl: string;
  readonly method: string;
  readonly headers: Headers;
  /** Validated safe non-secret static HTTP headers configured on the MCP server. */
  readonly staticHeaders?: Readonly<Record<string, string>>;
  /** Buffered, so a token refresh can replay it. */
  readonly body: BodyInit | null;
  /** Vault bearer, or explicit null for an authorized anonymous target. */
  readonly accessToken: string | null;
  /** Abort the upstream request when the inbound caller disconnects. */
  readonly signal?: AbortSignal | null;
  readonly fetcher?: typeof fetch;
}

/** One MCP upstream attempt; caller credentials are withheld even without a Vault bearer. */
export function sendMcpUpstream(input: SendMcpUpstreamInput): Promise<Response> {
  const safeStaticHeaders = input.staticHeaders !== undefined
    ? sanitizeSafeMcpHeaders(input.staticHeaders)
    : {};
  const setHeaders: Record<string, string> = {
    ...safeStaticHeaders,
    ...(input.accessToken !== null && { authorization: `Bearer ${input.accessToken}` }),
  };
  return proxyUpstream({
    url: input.upstreamUrl,
    method: input.method,
    headers: input.headers,
    body: input.body,
    ...(Object.keys(setHeaders).length > 0 && { set: setHeaders }),
    drop: MCP_PROXY_WITHHELD_HEADERS,
    dropPrefixes: MCP_PROXY_WITHHELD_PREFIXES,
    ...(input.signal !== undefined ? { signal: input.signal } : {}),
    ...(input.fetcher ? { fetcher: input.fetcher } : {}),
  });
}
