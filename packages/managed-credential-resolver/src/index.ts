export * from "./relay";
export type { ManagedCredentialResolverPorts } from "./ports";
export {
  ManagedCredentialResolver,
  type ForwardOutcome,
  type ManagedSessionScope,
} from "./resolver";
export {
  bearerOf,
  selectMcpTarget,
  selectOutboundTarget,
  type ManagedCredentialRefresh,
  type ManagedCredentialTarget,
} from "./selection";
export {
  applyRotation,
  exchangeRefreshToken,
  refreshCredential,
  type IssuedTokens,
  type TokenEndpointResult,
} from "./refresh";
export {
  EGRESS_HOP_HEADERS,
  EGRESS_SANDBOX_CONTROL_HEADERS,
  egressRequestHeaders,
} from "./egress";
export {
  MCP_PROXY_WITHHELD_HEADER_NAMES,
  MCP_PROXY_WITHHELD_HEADER_PREFIXES,
  sanitizeSafeMcpHeaders,
  validateMcpHttpHeaders,
  type McpHeaderValidationCode,
  type McpHeaderValidationError,
} from "@open-managed-agents/domain/mcp";
