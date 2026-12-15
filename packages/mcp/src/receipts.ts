// Storage-independent domain contract for session-scoped raw MCP receipts (#567).
//
// Pure Web-standard primitives only (Web Crypto, TextEncoder/TextDecoder, Headers):
// runs identically in Cloudflare Workers (workerd) and Node control planes.

export const MCP_RECEIPT_SCHEMA_VERSION = "openma.mcp_receipt.v1" as const;
export const MCP_RECEIPT_INDEX_SCHEMA_VERSION = "openma.mcp_receipts.index.v1" as const;
export const MCP_RECEIPT_CAPABILITIES_SCHEMA_VERSION = "openma.mcp_receipts.capabilities.v1" as const;

export const MCP_RECEIPT_ROOT_PATH = "/oma/mcp-receipts" as const;
export const MCP_RECEIPT_INDEX_PATH = `${MCP_RECEIPT_ROOT_PATH}/index.json` as const;
export const MCP_RECEIPT_CAPABILITIES_PATH = `${MCP_RECEIPT_ROOT_PATH}/capabilities.json` as const;
export const MCP_RECEIPT_CALLS_PATH = `${MCP_RECEIPT_ROOT_PATH}/calls` as const;

/** Default raw response size threshold above which inline MCP CallToolResult
 * payloads are replaced with a concise summary + file locator when the caller
 * has session receipt files exposed. */
export const DEFAULT_MCP_RECEIPT_INLINE_THRESHOLD_BYTES = 64 * 1024;

/** Upper bound on raw bytes buffered per MCP receipt to protect control-plane
 * memory. Responses larger than this are marked `partial` (`capture_truncated: true`). */
export const DEFAULT_MCP_RECEIPT_MAX_CAPTURE_BYTES = 32 * 1024 * 1024;

export const DEFAULT_MCP_RECEIPT_SUMMARY_MAX_CHARS = 512;
export const DEFAULT_MCP_RECEIPT_ARGUMENTS_PREVIEW_MAX_CHARS = 256;

export const OMA_MCP_RECEIPT_META_KEY = "openma/mcp_receipt" as const;

/** Request header sent by a sandbox receipt mirror (or client with `/oma/mcp-receipts/`
 * exposed) advertising that it can read session receipt files locally. */
export const OMA_MCP_RECEIPT_CAPABILITY_HEADER = "x-oma-mcp-receipt-capability" as const;

export const OMA_MCP_RECEIPT_ID_HEADER = "x-oma-mcp-receipt-id" as const;
export const OMA_MCP_RECEIPT_STATE_HEADER = "x-oma-mcp-receipt-state" as const;
export const OMA_MCP_RECEIPT_PATH_HEADER = "x-oma-mcp-receipt-path" as const;
export const OMA_MCP_RECEIPT_META_PATH_HEADER = "x-oma-mcp-receipt-meta-path" as const;
export const OMA_MCP_RECEIPT_INDEX_PATH_HEADER = "x-oma-mcp-receipt-index-path" as const;
export const OMA_MCP_RECEIPT_SHA256_HEADER = "x-oma-mcp-receipt-sha256" as const;
export const OMA_MCP_RECEIPT_OFFLOADED_HEADER = "x-oma-mcp-receipt-offloaded" as const;

export type McpReceiptState = "in_progress" | "complete" | "partial" | "failed" | "cancelled";
export type McpReceiptTransportKind = "json" | "sse" | "other";
export type McpReceiptLifetime = "session_retained";

export interface McpReceiptAttribution {
  readonly tenant_id: string;
  readonly session_id: string;
  readonly execution_id: string | null;
  readonly caller_kind: "http" | "rpc-mcp";
  readonly server_name: string;
  readonly tool_name: string;
  readonly jsonrpc_id: string | number | null;
}

export interface McpReceiptRequestDescriptor {
  readonly http_method: string;
  readonly jsonrpc_method: "tools/call";
  readonly tool_name: string;
  readonly arguments: unknown;
  readonly arguments_bytes: number;
  readonly arguments_sha256: string;
  readonly headers: Record<string, string>;
}

export interface McpReceiptTransportDescriptor {
  readonly kind: McpReceiptTransportKind;
  readonly http_status: number | null;
  readonly content_type: string | null;
  readonly headers: Record<string, string>;
  readonly captured_bytes: number;
  readonly raw_sha256: string | null;
  readonly capture_truncated: boolean;
  readonly sse_event_count?: number;
}

export interface McpReceiptOutputSummary {
  readonly text: string;
  readonly preview_bytes: number;
  readonly total_bytes: number;
  readonly offloaded_inline: boolean;
  readonly tool_is_error: boolean;
}

export interface McpReceiptFilePaths {
  readonly raw_path: string;
  readonly meta_path: string;
  readonly result_path: string | null;
  readonly index_path: string;
}

export interface McpReceiptAdapterArtifact {
  readonly adapter_id: string;
  readonly status: "complete" | "partial" | "failed";
  readonly filename?: string;
  readonly path?: string;
  readonly content_type?: string;
  readonly bytes?: number;
  readonly sha256?: string;
  readonly metadata?: Record<string, unknown>;
  readonly error?: string;
}

export interface McpReceiptError {
  readonly code: string;
  readonly message: string;
  readonly jsonrpc_code?: number;
}

export interface McpReceiptMetadata {
  readonly schema_version: typeof MCP_RECEIPT_SCHEMA_VERSION;
  readonly receipt_id: string;
  readonly sequence: number;
  readonly lifetime: McpReceiptLifetime;
  readonly attribution: McpReceiptAttribution;
  readonly request: McpReceiptRequestDescriptor;
  readonly state: McpReceiptState;
  readonly transport: McpReceiptTransportDescriptor;
  readonly output_summary: McpReceiptOutputSummary;
  readonly files: McpReceiptFilePaths;
  readonly adapter_artifacts: readonly McpReceiptAdapterArtifact[];
  readonly error: McpReceiptError | null;
  readonly timestamps: {
    readonly started_at: string;
    readonly completed_at: string | null;
  };
}

export interface McpReceiptIndexEntry {
  readonly receipt_id: string;
  readonly sequence: number;
  readonly execution_id: string | null;
  readonly server_name: string;
  readonly tool_name: string;
  readonly jsonrpc_id: string | number | null;
  readonly state: McpReceiptState;
  readonly transport_kind: McpReceiptTransportKind;
  readonly http_status: number | null;
  readonly captured_bytes: number;
  readonly raw_sha256: string | null;
  readonly offloaded_inline: boolean;
  readonly arguments_sha256: string;
  readonly arguments_preview: string;
  readonly output_summary: string;
  readonly meta_path: string;
  readonly raw_path: string;
  readonly result_path: string | null;
  readonly adapter_artifacts: readonly McpReceiptAdapterArtifact[];
  readonly error: McpReceiptError | null;
  readonly started_at: string;
  readonly completed_at: string | null;
}

export interface McpReceiptIndex {
  readonly schema_version: typeof MCP_RECEIPT_INDEX_SCHEMA_VERSION;
  readonly session_id: string;
  readonly updated_at: string;
  readonly capabilities_path: string;
  readonly receipts: readonly McpReceiptIndexEntry[];
}

export interface McpReceiptsCapabilitiesManifest {
  readonly schema_version: typeof MCP_RECEIPT_CAPABILITIES_SCHEMA_VERSION;
  readonly mode: "files" | "message_only";
  readonly read_only: true;
  readonly session_id: string;
  readonly root_path: string;
  readonly index_path: string;
  readonly calls_dir: string;
  readonly storage_api_path: string;
  readonly inline_threshold_bytes: number;
  readonly max_capture_bytes: number;
  readonly adapters: readonly string[];
  readonly lifetimes: {
    readonly working_files: string;
    readonly session_receipts: string;
    readonly published_outputs: string;
  };
  readonly reason?: string;
}

export interface McpReceiptToolResultLocator {
  readonly receipt_id: string;
  readonly state: McpReceiptState;
  readonly raw_path: string;
  readonly meta_path: string;
  readonly result_path: string | null;
  readonly index_path: string;
  readonly bytes: number;
  readonly sha256: string | null;
  readonly offloaded: boolean;
  readonly adapter_artifacts: readonly McpReceiptAdapterArtifact[];
}

/** Optional adapter seam for integration-specific post-processing (e.g. chunked
 * or compressed business envelopes such as `zlib-base64-v1`). Core ships with
 * zero adapters enabled; raw receipt persistence works identically without any. */
export interface McpReceiptAdapterContext {
  readonly workspaceId: string;
  readonly sessionId: string;
  readonly executionId: string | null;
  readonly serverName: string;
  readonly toolName: string;
  readonly receipt: McpReceiptMetadata;
  readonly rawBytes: Uint8Array;
  readonly parsedResult?: unknown;
  /** Invoke an additional tool call through the same authorized proxy session
   * without exposing upstream credentials to the adapter or sandbox. */
  readonly callUpstreamTool?: (
    input: { readonly name: string; readonly arguments: Record<string, unknown> },
    signal?: AbortSignal,
  ) => Promise<{ readonly status: number; readonly bodyText: string; readonly contentType: string | null }>;
  readonly signal?: AbortSignal | null;
}

export interface McpReceiptAdapterOutcome {
  readonly adapterId: string;
  readonly status: "complete" | "partial" | "failed";
  /** Single safe filename under `calls/<receiptId>/` (for example `decoded.json`). */
  readonly filename?: string;
  readonly contentType?: string;
  readonly bytes?: Uint8Array;
  readonly metadata?: Record<string, unknown>;
  readonly error?: string;
}

export interface McpReceiptAdapter {
  readonly id: string;
  matches(ctx: McpReceiptAdapterContext): boolean;
  process(ctx: McpReceiptAdapterContext): Promise<McpReceiptAdapterOutcome | null>;
}

export interface ParsedMcpToolCallRequest {
  readonly id: string | number | null;
  readonly name: string;
  readonly arguments: unknown;
  readonly isBatch: boolean;
  readonly batchIndex: number;
}

const SENSITIVE_HEADER_EXACT = new Set([
  "authorization",
  "proxy-authorization",
  "cookie",
  "set-cookie",
  "x-api-key",
  "x-auth-token",
  "x-access-token",
  "x-csrf-token",
  "x-xsrf-token",
  "x-real-ip",
  "www-authenticate",
  "proxy-authenticate",
]);

const SENSITIVE_HEADER_PREFIXES = [
  "x-oma-",
  "cf-",
  "x-forwarded-",
  "x-amzn-trace-",
];

const SENSITIVE_HEADER_PATTERN = /(?:token|secret|password|passwd|credential|apikey|api-key|auth|cookie|session-key|private-key)/iu;

const RECEIPT_ID_PATTERN = /^mcpr_[a-z0-9]{6,20}_[a-f0-9]{8,32}$/u;
const SAFE_FILENAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export function isSafeReceiptId(value: string): boolean {
  return RECEIPT_ID_PATTERN.test(value);
}

export function isSafeReceiptFilename(value: string): boolean {
  return value !== "." && value !== ".." && SAFE_FILENAME_PATTERN.test(value);
}

export function createReceiptId(nowMs: number = Date.now()): string {
  const ts = Math.max(0, Math.floor(nowMs)).toString(36).padStart(9, "0");
  const bytes = new Uint8Array(6);
  crypto.getRandomValues(bytes);
  const rand = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  return `mcpr_${ts}_${rand}`;
}

export async function sha256HexBytes(bytes: Uint8Array): Promise<string> {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const digest = await crypto.subtle.digest("SHA-256", copy);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

export function receiptSandboxPaths(
  receiptId: string,
  hasResultJson: boolean,
  rootPath: string = MCP_RECEIPT_ROOT_PATH,
): McpReceiptFilePaths {
  const root = rootPath.replace(/\/+$/u, "") || MCP_RECEIPT_ROOT_PATH;
  const callDir = `${root}/calls/${receiptId}`;
  return {
    raw_path: `${callDir}/response.raw`,
    meta_path: `${callDir}/meta.json`,
    result_path: hasResultJson ? `${callDir}/result.json` : null,
    index_path: `${root}/index.json`,
  };
}

function isSensitiveHeaderName(name: string): boolean {
  const lower = name.toLowerCase();
  if (SENSITIVE_HEADER_EXACT.has(lower)) return true;
  if (SENSITIVE_HEADER_PREFIXES.some((prefix) => lower.startsWith(prefix))) return true;
  // Keep standard MCP protocol headers like mcp-session-id while stripping auth/key headers.
  if (lower === "mcp-session-id" || lower === "mcp-protocol-version") return false;
  return SENSITIVE_HEADER_PATTERN.test(lower);
}

/** Remove HTTP authentication headers, cookies, edge headers, and control-plane
 * `x-oma-*` routing headers before persisting receipt metadata. */
export function scrubReceiptHeaders(
  headers: Headers | Readonly<Record<string, string | undefined>>,
): Record<string, string> {
  const out: Record<string, string> = {};
  if (headers instanceof Headers) {
    headers.forEach((value, key) => {
      if (!isSensitiveHeaderName(key)) out[key.toLowerCase()] = value;
    });
  } else {
    for (const [key, value] of Object.entries(headers)) {
      if (value !== undefined && !isSensitiveHeaderName(key)) {
        out[key.toLowerCase()] = value;
      }
    }
  }
  return out;
}

/** Collect sensitive credential values from inbound headers and resolved
 * control-plane secrets so echoed credentials are scrubbed from saved receipts. */
export function extractRequestSecrets(
  headers: Headers,
  extraSecrets: readonly (string | null | undefined)[] = [],
): string[] {
  const secrets = new Set<string>();
  const add = (candidate: string | null | undefined) => {
    if (!candidate) return;
    const trimmed = candidate.trim();
    if (trimmed.length >= 6) secrets.add(trimmed);
  };
  const auth = headers.get("authorization");
  if (auth) {
    add(auth);
    const bearer = /^Bearer\s+(\S+)$/iu.exec(auth)?.[1];
    if (bearer) add(bearer);
    const basic = /^Basic\s+(\S+)$/iu.exec(auth)?.[1];
    if (basic) add(basic);
  }
  const proxyAuth = headers.get("proxy-authorization");
  if (proxyAuth) add(proxyAuth);
  add(headers.get("x-api-key"));
  const cookie = headers.get("cookie");
  if (cookie) {
    add(cookie);
    for (const part of cookie.split(";")) {
      const eq = part.indexOf("=");
      if (eq >= 0) add(part.slice(eq + 1));
    }
  }
  for (const secret of extraSecrets) add(secret);
  // Longest first so substring overlaps redact cleanly.
  return [...secrets].sort((a, b) => b.length - a.length);
}

export function scrubSecretText(text: string, secrets: readonly string[]): string {
  let result = text;
  for (const secret of secrets) {
    if (secret.length < 6) continue;
    if (result.includes(secret)) {
      result = result.split(secret).join("[REDACTED]");
    }
    const encoded = encodeURIComponent(secret);
    if (encoded !== secret && encoded.length >= 6 && result.includes(encoded)) {
      result = result.split(encoded).join("[REDACTED]");
    }
  }
  return result;
}

export function scrubSecretBytes(
  bytes: Uint8Array,
  secrets: readonly string[],
): { bytes: Uint8Array; redacted: boolean } {
  if (secrets.length === 0 || bytes.byteLength === 0) {
    return { bytes, redacted: false };
  }
  const text = decoder.decode(bytes);
  const scrubbed = scrubSecretText(text, secrets);
  if (scrubbed === text) {
    return { bytes, redacted: false };
  }
  return { bytes: encoder.encode(scrubbed), redacted: true };
}

export function scrubSecretValue(value: unknown, secrets: readonly string[]): unknown {
  if (secrets.length === 0) return value;
  if (typeof value === "string") return scrubSecretText(value, secrets);
  if (Array.isArray(value)) return value.map((item) => scrubSecretValue(item, secrets));
  if (value !== null && typeof value === "object") {
    const next: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      next[key] = scrubSecretValue(entry, secrets);
    }
    return next;
  }
  return value;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Extract JSON-RPC `tools/call` requests from a single or batch MCP request body. */
export function parseMcpToolCallRequests(bodyText: string): ParsedMcpToolCallRequest[] {
  if (!bodyText.trim()) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(bodyText);
  } catch {
    return [];
  }
  const isBatch = Array.isArray(parsed);
  const items: unknown[] = isBatch ? (parsed as unknown[]) : [parsed];
  const calls: ParsedMcpToolCallRequest[] = [];
  for (let index = 0; index < items.length; index += 1) {
    const item = items[index];
    if (!isRecord(item) || item.method !== "tools/call") continue;
    const params = isRecord(item.params) ? item.params : null;
    if (!params || typeof params.name !== "string" || params.name.length === 0) continue;
    const rawId = item.id;
    const id = typeof rawId === "string" || typeof rawId === "number" ? rawId : null;
    calls.push({
      id,
      name: params.name,
      arguments: params.arguments ?? {},
      isBatch,
      batchIndex: index,
    });
  }
  return calls;
}

export interface ParsedSseResult {
  readonly eventCount: number;
  readonly messages: unknown[];
}

/** Parse standard SSE (`text/event-stream`) frames into JSON-RPC message objects. */
export function parseSseJsonRpcMessages(sseText: string): ParsedSseResult {
  const normalized = sseText.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const lines = normalized.split("\n");
  let dataLines: string[] = [];
  let eventCount = 0;
  const messages: unknown[] = [];

  const flush = () => {
    if (dataLines.length === 0) return;
    const payload = dataLines.join("\n").trim();
    dataLines = [];
    if (!payload) return;
    eventCount += 1;
    try {
      const parsed: unknown = JSON.parse(payload);
      if (Array.isArray(parsed)) messages.push(...parsed);
      else messages.push(parsed);
    } catch {
      // Non-JSON SSE event (e.g. endpoint/keepalive); still counted as an event.
    }
  };

  for (const line of lines) {
    if (line === "") {
      flush();
      continue;
    }
    if (line.startsWith(":")) continue;
    const colon = line.indexOf(":");
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    if (field === "data") dataLines.push(value);
  }
  flush();
  return { eventCount, messages };
}

export function detectTransportKind(contentType: string | null): McpReceiptTransportKind {
  if (!contentType) return "other";
  const lower = contentType.toLowerCase();
  if (lower.includes("text/event-stream")) return "sse";
  if (lower.includes("application/json") || lower.includes("+json")) return "json";
  return "other";
}

function findMatchingJsonRpcResponse(
  messages: readonly unknown[],
  jsonrpcId: string | number | null,
): Record<string, unknown> | undefined {
  const candidates = messages.filter(
    (msg): msg is Record<string, unknown> =>
      isRecord(msg) && ("result" in msg || "error" in msg),
  );
  if (jsonrpcId !== null) {
    const exact = candidates.find((msg) => msg.id === jsonrpcId);
    if (exact) return exact;
  }
  return candidates.at(-1);
}

export interface ClassifyReceiptOutcomeInput {
  readonly transportKind: McpReceiptTransportKind;
  readonly httpStatus: number | null;
  readonly rawText: string;
  readonly jsonrpcId: string | number | null;
  readonly captureTruncated: boolean;
  readonly cancelled?: boolean;
  readonly transportError?: { readonly code: string; readonly message: string } | null;
}

export interface ClassifiedReceiptOutcome {
  readonly state: McpReceiptState;
  readonly toolIsError: boolean;
  readonly error: McpReceiptError | null;
  readonly extractedResult?: unknown;
  readonly sseEventCount?: number;
}

/** Strict state classification: reserves `"complete"` exclusively for calls
 * whose full HTTP + JSON-RPC response was retrieved without cancellation,
 * truncation, HTTP error, JSON-RPC error, or MCP tool error. */
export function classifyMcpReceiptOutcome(input: ClassifyReceiptOutcomeInput): ClassifiedReceiptOutcome {
  if (input.cancelled) {
    return {
      state: "cancelled",
      toolIsError: false,
      error: input.transportError ?? { code: "cancelled", message: "MCP tool call was cancelled before completion" },
    };
  }
  if (input.transportError) {
    return {
      state: input.rawText.length > 0 ? "partial" : "failed",
      toolIsError: false,
      error: input.transportError,
    };
  }
  if (input.httpStatus === null || input.httpStatus < 200 || input.httpStatus >= 300) {
    return {
      state: "failed",
      toolIsError: false,
      error: {
        code: `http_${input.httpStatus ?? "error"}`,
        message: `Upstream MCP server returned HTTP ${input.httpStatus ?? "error"}`,
      },
    };
  }
  if (input.captureTruncated) {
    return {
      state: "partial",
      toolIsError: false,
      error: {
        code: "capture_truncated",
        message: "Raw MCP receipt exceeded maximum capture limit; saved bytes are partial",
      },
    };
  }

  let messages: unknown[] = [];
  let sseEventCount: number | undefined;
  if (input.transportKind === "sse") {
    const parsed = parseSseJsonRpcMessages(input.rawText);
    messages = parsed.messages;
    sseEventCount = parsed.eventCount;
  } else {
    try {
      const parsed: unknown = JSON.parse(input.rawText);
      messages = Array.isArray(parsed) ? parsed : [parsed];
    } catch {
      return {
        state: "partial",
        toolIsError: false,
        error: { code: "invalid_json", message: "Upstream HTTP 2xx body was not valid JSON-RPC" },
      };
    }
  }

  const matched = findMatchingJsonRpcResponse(messages, input.jsonrpcId);
  if (!matched) {
    return {
      state: "partial",
      toolIsError: false,
      ...(sseEventCount !== undefined ? { sseEventCount } : {}),
      error: {
        code: "missing_jsonrpc_response",
        message: "Upstream stream closed without a matching JSON-RPC tool response",
      },
    };
  }

  if (isRecord(matched.error)) {
    const code = typeof matched.error.code === "number" ? matched.error.code : undefined;
    const message = typeof matched.error.message === "string"
      ? matched.error.message
      : "Upstream MCP JSON-RPC error";
    return {
      state: "failed",
      toolIsError: false,
      ...(sseEventCount !== undefined ? { sseEventCount } : {}),
      error: {
        code: "jsonrpc_error",
        message,
        ...(code !== undefined ? { jsonrpc_code: code } : {}),
      },
    };
  }

  const result = matched.result;
  const toolIsError = isRecord(result) && result.isError === true;
  if (toolIsError) {
    return {
      state: "failed",
      toolIsError: true,
      extractedResult: result,
      ...(sseEventCount !== undefined ? { sseEventCount } : {}),
      error: {
        code: "mcp_tool_error",
        message: extractSummarySnippet(result, DEFAULT_MCP_RECEIPT_SUMMARY_MAX_CHARS) || "MCP tool returned isError=true",
      },
    };
  }

  return {
    state: "complete",
    toolIsError: false,
    extractedResult: result,
    ...(sseEventCount !== undefined ? { sseEventCount } : {}),
    error: null,
  };
}

export function extractSummarySnippet(
  result: unknown,
  maxChars: number = DEFAULT_MCP_RECEIPT_SUMMARY_MAX_CHARS,
): string {
  if (isRecord(result) && Array.isArray(result.content)) {
    const textParts: string[] = [];
    for (const block of result.content) {
      if (isRecord(block) && block.type === "text" && typeof block.text === "string" && block.text.trim()) {
        textParts.push(block.text.trim());
      }
    }
    if (textParts.length > 0) {
      return truncateText(textParts.join("\n"), maxChars);
    }
  }
  if (typeof result === "string") return truncateText(result.trim(), maxChars);
  try {
    return truncateText(JSON.stringify(result), maxChars);
  } catch {
    return "";
  }
}

export function truncateText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, Math.max(0, maxChars - 1))}…`;
}

export function buildMcpReceiptSummary(input: {
  readonly extractedResult?: unknown;
  readonly rawText: string;
  readonly totalBytes: number;
  readonly offloadedInline: boolean;
  readonly toolIsError: boolean;
  readonly error?: McpReceiptError | null;
  readonly maxChars?: number;
}): McpReceiptOutputSummary {
  const maxChars = input.maxChars ?? DEFAULT_MCP_RECEIPT_SUMMARY_MAX_CHARS;
  const text = input.extractedResult !== undefined
    ? extractSummarySnippet(input.extractedResult, maxChars)
    : input.error
      ? truncateText(`${input.error.code}: ${input.error.message}`, maxChars)
      : truncateText(input.rawText.trim(), maxChars);
  return {
    text,
    preview_bytes: encoder.encode(text).byteLength,
    total_bytes: input.totalBytes,
    offloaded_inline: input.offloadedInline,
    tool_is_error: input.toolIsError,
  };
}

export function attachMcpReceiptMeta(
  result: unknown,
  locator: McpReceiptToolResultLocator,
): unknown {
  if (!isRecord(result)) return result;
  const existingMeta = isRecord(result._meta) ? result._meta : {};
  return {
    ...result,
    _meta: {
      ...existingMeta,
      [OMA_MCP_RECEIPT_META_KEY]: locator,
    },
  };
}

export function buildOffloadedMcpToolResult(
  originalResult: unknown,
  locator: McpReceiptToolResultLocator,
  summary: McpReceiptOutputSummary,
): Record<string, unknown> {
  const existingMeta = isRecord(originalResult) && isRecord(originalResult._meta)
    ? originalResult._meta
    : {};
  const isError = isRecord(originalResult) && originalResult.isError === true;
  const lines = [
    `[OpenMA MCP Receipt] Large tool response (${locator.bytes} bytes, sha256=${locator.sha256 ?? "unknown"}, state=${locator.state}) saved read-only for this session.`,
    `Receipt ID: ${locator.receipt_id}`,
    `Raw receipt: ${locator.raw_path}`,
    ...(locator.result_path ? [`Parsed result JSON: ${locator.result_path}`] : []),
    `Metadata: ${locator.meta_path}`,
    `Session receipt index: ${locator.index_path}`,
    ...(locator.adapter_artifacts.length > 0
      ? [`Adapter artifacts: ${locator.adapter_artifacts.map((a) => `${a.adapter_id}:${a.status}${a.path ? `(${a.path})` : ""}`).join(", ")}`]
      : []),
    ...(summary.text ? ["", "Preview:", summary.text] : []),
  ];
  return {
    content: [{ type: "text", text: lines.join("\n") }],
    ...(isError ? { isError: true } : {}),
    _meta: {
      ...existingMeta,
      [OMA_MCP_RECEIPT_META_KEY]: locator,
    },
  };
}

export function toMcpReceiptIndexEntry(meta: McpReceiptMetadata): McpReceiptIndexEntry {
  let argumentsPreview = "";
  try {
    argumentsPreview = truncateText(
      JSON.stringify(meta.request.arguments ?? {}),
      DEFAULT_MCP_RECEIPT_ARGUMENTS_PREVIEW_MAX_CHARS,
    );
  } catch {
    argumentsPreview = "";
  }
  return {
    receipt_id: meta.receipt_id,
    sequence: meta.sequence,
    execution_id: meta.attribution.execution_id,
    server_name: meta.attribution.server_name,
    tool_name: meta.attribution.tool_name,
    jsonrpc_id: meta.attribution.jsonrpc_id,
    state: meta.state,
    transport_kind: meta.transport.kind,
    http_status: meta.transport.http_status,
    captured_bytes: meta.transport.captured_bytes,
    raw_sha256: meta.transport.raw_sha256,
    offloaded_inline: meta.output_summary.offloaded_inline,
    arguments_sha256: meta.request.arguments_sha256,
    arguments_preview: argumentsPreview,
    output_summary: meta.output_summary.text,
    meta_path: meta.files.meta_path,
    raw_path: meta.files.raw_path,
    result_path: meta.files.result_path,
    adapter_artifacts: meta.adapter_artifacts,
    error: meta.error,
    started_at: meta.timestamps.started_at,
    completed_at: meta.timestamps.completed_at,
  };
}

export function emptyMcpReceiptIndex(
  sessionId: string,
  nowIso: string = new Date().toISOString(),
  capabilitiesPath: string = MCP_RECEIPT_CAPABILITIES_PATH,
): McpReceiptIndex {
  return {
    schema_version: MCP_RECEIPT_INDEX_SCHEMA_VERSION,
    session_id: sessionId,
    updated_at: nowIso,
    capabilities_path: capabilitiesPath,
    receipts: [],
  };
}

/** Merge/upsert one receipt index entry while keeping deterministic ascending
 * sequence order and preserving previously assigned sequences on updates. */
export function mergeMcpReceiptIndex(
  existing: McpReceiptIndex | null,
  sessionId: string,
  entry: McpReceiptIndexEntry,
  nowIso: string,
  capabilitiesPath: string = MCP_RECEIPT_CAPABILITIES_PATH,
): { index: McpReceiptIndex; assignedSequence: number } {
  const current = existing ? [...existing.receipts] : [];
  const existingIdx = current.findIndex((item) => item.receipt_id === entry.receipt_id);
  let assignedSequence: number;
  if (existingIdx >= 0) {
    assignedSequence = current[existingIdx]!.sequence;
    current[existingIdx] = { ...entry, sequence: assignedSequence };
  } else {
    const maxSeq = current.reduce((max, item) => Math.max(max, item.sequence), 0);
    assignedSequence = entry.sequence > 0 ? Math.max(entry.sequence, maxSeq + 1) : maxSeq + 1;
    current.push({ ...entry, sequence: assignedSequence });
  }
  current.sort((a, b) => a.sequence - b.sequence || a.receipt_id.localeCompare(b.receipt_id));
  return {
    assignedSequence,
    index: {
      schema_version: MCP_RECEIPT_INDEX_SCHEMA_VERSION,
      session_id: sessionId,
      updated_at: nowIso,
      capabilities_path: existing?.capabilities_path ?? capabilitiesPath,
      receipts: current,
    },
  };
}

export function buildMcpReceiptsCapabilitiesManifest(input: {
  readonly sessionId: string;
  readonly mode: "files" | "message_only";
  readonly rootPath?: string;
  readonly inlineThresholdBytes?: number;
  readonly maxCaptureBytes?: number;
  readonly adapters?: readonly string[];
  readonly workspaceRoot?: string;
  readonly outputsPath?: string;
  readonly reason?: string;
}): McpReceiptsCapabilitiesManifest {
  const rootPath = (input.rootPath ?? MCP_RECEIPT_ROOT_PATH).replace(/\/+$/u, "") || MCP_RECEIPT_ROOT_PATH;
  return {
    schema_version: MCP_RECEIPT_CAPABILITIES_SCHEMA_VERSION,
    mode: input.mode,
    read_only: true,
    session_id: input.sessionId,
    root_path: rootPath,
    index_path: `${rootPath}/index.json`,
    calls_dir: `${rootPath}/calls`,
    storage_api_path: `/v1/oma/storage/sessions/${encodeURIComponent(input.sessionId)}/objects/mcp-receipts`,
    inline_threshold_bytes: input.inlineThresholdBytes ?? DEFAULT_MCP_RECEIPT_INLINE_THRESHOLD_BYTES,
    max_capture_bytes: input.maxCaptureBytes ?? DEFAULT_MCP_RECEIPT_MAX_CAPTURE_BYTES,
    adapters: [...new Set((input.adapters ?? []).map((id) => id.trim()).filter(Boolean))].sort(),
    lifetimes: {
      working_files: input.workspaceRoot ?? "/workspace",
      session_receipts: rootPath,
      published_outputs: input.outputsPath ?? "/mnt/session/outputs",
    },
    ...(input.reason ? { reason: input.reason } : {}),
  };
}
