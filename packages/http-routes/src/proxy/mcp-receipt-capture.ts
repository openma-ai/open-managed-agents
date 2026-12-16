import {
  attachMcpReceiptMeta,
  buildMcpReceiptSummary,
  buildOffloadedMcpToolResult,
  classifyMcpReceiptOutcome,
  createReceiptId,
  detectTransportKind,
  extractRequestSecrets,
  isSafeReceiptFilename,
  MCP_RECEIPT_SCHEMA_VERSION,
  OMA_MCP_RECEIPT_CAPABILITY_HEADER,
  OMA_MCP_RECEIPT_ID_HEADER,
  OMA_MCP_RECEIPT_INDEX_PATH_HEADER,
  OMA_MCP_RECEIPT_META_PATH_HEADER,
  OMA_MCP_RECEIPT_OFFLOADED_HEADER,
  OMA_MCP_RECEIPT_PATH_HEADER,
  OMA_MCP_RECEIPT_SHA256_HEADER,
  OMA_MCP_RECEIPT_STATE_HEADER,
  parseMcpToolCallRequests,
  receiptSandboxPaths,
  scrubReceiptHeaders,
  scrubSecretBytes,
  scrubSecretText,
  scrubSecretValue,
  sha256HexBytes,
  type McpReceiptAdapterArtifact,
  type McpReceiptAdapterContext,
  type McpReceiptMetadata,
  type McpReceiptState,
  type McpReceiptToolResultLocator,
  type ParsedMcpToolCallRequest,
} from "@open-managed-agents/mcp";
import type { ReplayableBody } from "./forward";
import type { McpProxyLogPort } from "./mcp-proxy-ports";
import type { McpReceiptScope, McpReceiptStore } from "./mcp-receipt-store";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const RESERVED_RECEIPT_FILES = new Set([
  "meta.json",
  "response.raw",
  "result.json",
  "index.json",
  "capabilities.json",
]);

export interface CaptureMcpProxyCallInput {
  readonly store: McpReceiptStore;
  readonly log: McpProxyLogPort;
  readonly workspaceId: string;
  readonly sessionId: string;
  readonly executionId: string | null;
  readonly serverName: string;
  readonly callerKind: "http" | "rpc-mcp";
  readonly method: string;
  readonly requestHeaders: Headers;
  readonly requestBody: ReplayableBody;
  readonly signal?: AbortSignal | null;
  /** Override inline offloading; by default enabled when the request carries
   * `X-OMA-MCP-Receipt-Capability: files`. */
  readonly offloadLargeResults?: boolean;
  /** Collects upstream bearer tokens used during forwarding (including OAuth refreshes). */
  readonly getUsedUpstreamTokens: () => readonly string[];
  /** Performs the actual upstream exchange. */
  readonly forward: () => Promise<Response>;
  /** Optional helper allowing registered adapters to call follow-up MCP tools
   * through the same authorized connection without seeing upstream credentials. */
  readonly callUpstreamTool?: McpReceiptAdapterContext["callUpstreamTool"];
  readonly now?: () => Date;
}

function bodyToText(body: ReplayableBody): string {
  if (body === null) return "";
  if (typeof body === "string") return body;
  if (body instanceof Uint8Array) return decoder.decode(body);
  return decoder.decode(new Uint8Array(body));
}

function isAbortError(error: unknown, signal?: AbortSignal | null): boolean {
  if (signal?.aborted) return true;
  if (error instanceof DOMException && error.name === "AbortError") return true;
  if (error instanceof Error && error.name === "AbortError") return true;
  return false;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function concatUint8Arrays(chunks: readonly Uint8Array[]): Uint8Array {
  let total = 0;
  for (const chunk of chunks) total += chunk.byteLength;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

function cloneHeadersWithoutLength(headers: Headers): Headers {
  const next = new Headers(headers);
  for (const name of ["content-length", "content-encoding", "transfer-encoding"]) {
    next.delete(name);
  }
  return next;
}

function setReceiptHeaders(
  headers: Headers,
  meta: McpReceiptMetadata,
): void {
  headers.set(OMA_MCP_RECEIPT_ID_HEADER, meta.receipt_id);
  headers.set(OMA_MCP_RECEIPT_STATE_HEADER, meta.state);
  headers.set(OMA_MCP_RECEIPT_PATH_HEADER, meta.files.raw_path);
  headers.set(OMA_MCP_RECEIPT_META_PATH_HEADER, meta.files.meta_path);
  headers.set(OMA_MCP_RECEIPT_INDEX_PATH_HEADER, meta.files.index_path);
  if (meta.transport.raw_sha256) {
    headers.set(OMA_MCP_RECEIPT_SHA256_HEADER, meta.transport.raw_sha256);
  }
  headers.set(OMA_MCP_RECEIPT_OFFLOADED_HEADER, meta.output_summary.offloaded_inline ? "true" : "false");
}

function makeLocator(meta: McpReceiptMetadata): McpReceiptToolResultLocator {
  return {
    receipt_id: meta.receipt_id,
    state: meta.state,
    raw_path: meta.files.raw_path,
    meta_path: meta.files.meta_path,
    result_path: meta.files.result_path,
    index_path: meta.files.index_path,
    bytes: meta.transport.captured_bytes,
    sha256: meta.transport.raw_sha256,
    offloaded: meta.output_summary.offloaded_inline,
    adapter_artifacts: meta.adapter_artifacts,
  };
}

interface StartedReceipt {
  readonly call: ParsedMcpToolCallRequest;
  readonly receiptId: string;
  readonly initialMeta: McpReceiptMetadata;
  readonly startedAt: string;
}

async function runAdapters(
  input: {
    readonly store: McpReceiptStore;
    readonly scope: McpReceiptScope;
    readonly executionId: string | null;
    readonly serverName: string;
    readonly receipt: McpReceiptMetadata;
    readonly rawBytes: Uint8Array;
    readonly extractedResult: unknown;
    readonly secrets: readonly string[];
    readonly callUpstreamTool?: McpReceiptAdapterContext["callUpstreamTool"];
    readonly signal?: AbortSignal | null;
  },
): Promise<{
  readonly artifacts: McpReceiptAdapterArtifact[];
  readonly files: Array<{ filename: string; contentType: string; bytes: Uint8Array }>;
}> {
  if (input.store.adapters.length === 0) return { artifacts: [], files: [] };

  const artifacts: McpReceiptAdapterArtifact[] = [];
  const files: Array<{ filename: string; contentType: string; bytes: Uint8Array }> = [];
  const ctx: McpReceiptAdapterContext = {
    workspaceId: input.scope.workspaceId,
    sessionId: input.scope.sessionId,
    executionId: input.executionId,
    serverName: input.serverName,
    toolName: input.receipt.attribution.tool_name,
    receipt: input.receipt,
    rawBytes: input.rawBytes,
    parsedResult: input.extractedResult,
    callUpstreamTool: input.callUpstreamTool,
    signal: input.signal,
  };

  for (const adapter of input.store.adapters) {
    let matched = false;
    try {
      matched = adapter.matches(ctx);
    } catch (error) {
      artifacts.push({
        adapter_id: adapter.id,
        status: "failed",
        error: scrubSecretText(error instanceof Error ? error.message : String(error), input.secrets),
      });
      continue;
    }
    if (!matched) continue;

    try {
      const outcome = await adapter.process(ctx);
      if (outcome === null) continue;
      let path: string | undefined;
      let sha256: string | undefined;
      let bytesLen: number | undefined;
      let validFilename: string | undefined;
      if (outcome.bytes !== undefined && outcome.filename !== undefined) {
        if (!isSafeReceiptFilename(outcome.filename) || RESERVED_RECEIPT_FILES.has(outcome.filename)) {
          artifacts.push({
            adapter_id: outcome.adapterId || adapter.id,
            status: "failed",
            error: `Invalid adapter artifact filename: ${outcome.filename}`,
          });
          continue;
        }
        const scrubbed = scrubSecretBytes(outcome.bytes, input.secrets);
        validFilename = outcome.filename;
        sha256 = await sha256HexBytes(scrubbed.bytes);
        bytesLen = scrubbed.bytes.byteLength;
        path = `${input.store.rootPath}/calls/${input.receipt.receipt_id}/${validFilename}`;
        files.push({
          filename: validFilename,
          contentType: outcome.contentType ?? "application/octet-stream",
          bytes: scrubbed.bytes,
        });
      }
      artifacts.push({
        adapter_id: outcome.adapterId || adapter.id,
        status: outcome.status,
        ...(validFilename !== undefined ? { filename: validFilename } : {}),
        ...(path !== undefined ? { path } : {}),
        ...(outcome.contentType !== undefined ? { content_type: outcome.contentType } : {}),
        ...(bytesLen !== undefined ? { bytes: bytesLen } : {}),
        ...(sha256 !== undefined ? { sha256 } : {}),
        ...(outcome.metadata !== undefined ? { metadata: scrubSecretValue(outcome.metadata, input.secrets) as Record<string, unknown> } : {}),
        ...(outcome.error !== undefined ? { error: scrubSecretText(outcome.error, input.secrets) } : {}),
      });
    } catch (error) {
      artifacts.push({
        adapter_id: adapter.id,
        status: "failed",
        error: scrubSecretText(error instanceof Error ? error.message : String(error), input.secrets),
      });
    }
  }
  return { artifacts, files };
}

function rewriteJsonRpcEnvelope(
  rawText: string,
  rewrites: ReadonlyMap<string | number | null, {
    readonly locator: McpReceiptToolResultLocator;
    readonly offload: boolean;
    readonly summary: McpReceiptMetadata["output_summary"];
  }>,
): string | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return null;
  }
  let changed = false;
  const transformItem = (item: unknown): unknown => {
    if (!isRecord(item) || !("result" in item) || "error" in item) return item;
    const id = typeof item.id === "string" || typeof item.id === "number" ? item.id : null;
    const rule = rewrites.get(id) ?? (rewrites.size === 1 ? [...rewrites.values()][0] : undefined);
    if (!rule) return item;
    changed = true;
    const nextResult = rule.offload
      ? buildOffloadedMcpToolResult(item.result, rule.locator, rule.summary)
      : attachMcpReceiptMeta(item.result, rule.locator);
    return { ...item, result: nextResult };
  };
  const updated = Array.isArray(parsed) ? parsed.map(transformItem) : transformItem(parsed);
  if (!changed) return null;
  return JSON.stringify(updated);
}

async function readBoundedBody(
  response: Response,
  maxCaptureBytes: number,
  signal?: AbortSignal | null,
): Promise<{
  readonly fullChunks: Uint8Array[];
  readonly capturedBytes: Uint8Array;
  readonly totalBytes: number;
  readonly captureTruncated: boolean;
  readonly cancelled: boolean;
  readonly streamError: Error | null;
}> {
  if (!response.body) {
    return {
      fullChunks: [],
      capturedBytes: new Uint8Array(0),
      totalBytes: 0,
      captureTruncated: false,
      cancelled: false,
      streamError: null,
    };
  }
  const reader = response.body.getReader();
  const fullChunks: Uint8Array[] = [];
  const capturedChunks: Uint8Array[] = [];
  let totalBytes = 0;
  let capturedLen = 0;
  let captureTruncated = false;

  const onAbort = () => {
    void reader.cancel(signal?.reason).catch(() => undefined);
  };
  if (signal?.aborted) onAbort();
  else signal?.addEventListener("abort", onAbort, { once: true });

  try {
    while (true) {
      if (signal?.aborted) {
        return {
          fullChunks,
          capturedBytes: concatUint8Arrays(capturedChunks),
          totalBytes,
          captureTruncated,
          cancelled: true,
          streamError: null,
        };
      }
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      fullChunks.push(value);
      totalBytes += value.byteLength;
      if (capturedLen < maxCaptureBytes) {
        const remaining = maxCaptureBytes - capturedLen;
        if (value.byteLength <= remaining) {
          capturedChunks.push(value);
          capturedLen += value.byteLength;
        } else {
          capturedChunks.push(value.subarray(0, remaining));
          capturedLen += remaining;
          captureTruncated = true;
        }
      } else {
        captureTruncated = true;
      }
    }
    return {
      fullChunks,
      capturedBytes: concatUint8Arrays(capturedChunks),
      totalBytes,
      captureTruncated,
      cancelled: Boolean(signal?.aborted),
      streamError: null,
    };
  } catch (error) {
    if (isAbortError(error, signal)) {
      return {
        fullChunks,
        capturedBytes: concatUint8Arrays(capturedChunks),
        totalBytes,
        captureTruncated,
        cancelled: true,
        streamError: null,
      };
    }
    return {
      fullChunks,
      capturedBytes: concatUint8Arrays(capturedChunks),
      totalBytes,
      captureTruncated,
      cancelled: false,
      streamError: error instanceof Error ? error : new Error(String(error)),
    };
  } finally {
    signal?.removeEventListener("abort", onAbort);
  }
}

interface ParsedSseFrame {
  readonly raw: string;
  readonly dataPayload: string | null;
  readonly eventName: string | null;
  readonly eventId: string | null;
}

function parseSingleSseFrame(frameText: string): ParsedSseFrame {
  const normalized = frameText.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const dataLines: string[] = [];
  let eventName: string | null = null;
  let eventId: string | null = null;
  for (const line of normalized.split("\n")) {
    if (!line || line.startsWith(":")) continue;
    const colon = line.indexOf(":");
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    if (field === "data") dataLines.push(value);
    else if (field === "event") eventName = value;
    else if (field === "id") eventId = value;
  }
  return {
    raw: frameText,
    dataPayload: dataLines.length > 0 ? dataLines.join("\n") : null,
    eventName,
    eventId,
  };
}

function formatSseFrame(frame: ParsedSseFrame, nextData: string): string {
  const lines: string[] = [];
  if (frame.eventName !== null) lines.push(`event: ${frame.eventName}`);
  if (frame.eventId !== null) lines.push(`id: ${frame.eventId}`);
  for (const dataLine of nextData.split("\n")) {
    lines.push(`data: ${dataLine}`);
  }
  return `${lines.join("\n")}\n\n`;
}

function sseFrameMatchesToolCalls(
  dataPayload: string,
  calls: readonly ParsedMcpToolCallRequest[],
): boolean {
  let parsed: unknown;
  try {
    parsed = JSON.parse(dataPayload);
  } catch {
    return false;
  }
  const items = Array.isArray(parsed) ? parsed : [parsed];
  const ids = new Set(calls.map((c) => c.id));
  return items.some((item) => {
    if (!isRecord(item) || !("result" in item || "error" in item)) return false;
    const id = typeof item.id === "string" || typeof item.id === "number" ? item.id : null;
    return ids.has(id) || (calls.length === 1 && ids.has(null));
  });
}

/**
 * Capture raw MCP `tools/call` receipts at the shared control-plane gateway,
 * after authorization and credential resolution, while preserving JSON/SSE
 * streaming, protocol, and cancellation semantics.
 */
export async function captureMcpProxyCall(input: CaptureMcpProxyCallInput): Promise<Response> {
  if (input.method.toUpperCase() !== "POST") {
    return input.forward();
  }
  const requestText = bodyToText(input.requestBody);
  const calls = parseMcpToolCallRequests(requestText);
  if (calls.length === 0) {
    return input.forward();
  }

  const now = input.now ?? (() => new Date());
  const scope: McpReceiptScope = { workspaceId: input.workspaceId, sessionId: input.sessionId };
  const callerSupportsFiles = input.offloadLargeResults
    ?? (input.requestHeaders.get(OMA_MCP_RECEIPT_CAPABILITY_HEADER)?.trim().toLowerCase() === "files");

  const inboundSecrets = extractRequestSecrets(input.requestHeaders);
  const scrubbedReqHeaders = scrubReceiptHeaders(input.requestHeaders);
  const startedReceipts: StartedReceipt[] = [];

  for (const call of calls) {
    const startedAt = now().toISOString();
    const receiptId = createReceiptId(now().getTime());
    const scrubbedArgs = scrubSecretValue(call.arguments, inboundSecrets);
    const argsBytes = encoder.encode(JSON.stringify(scrubbedArgs ?? {}));
    const argsSha = await sha256HexBytes(argsBytes);
    const paths = receiptSandboxPaths(receiptId, false, input.store.rootPath);
    const initialMeta: McpReceiptMetadata = {
      schema_version: MCP_RECEIPT_SCHEMA_VERSION,
      receipt_id: receiptId,
      sequence: 0,
      lifetime: "session_retained",
      attribution: {
        tenant_id: input.workspaceId,
        session_id: input.sessionId,
        execution_id: input.executionId,
        caller_kind: input.callerKind,
        server_name: input.serverName,
        tool_name: call.name,
        jsonrpc_id: call.id,
      },
      request: {
        http_method: input.method.toUpperCase(),
        jsonrpc_method: "tools/call",
        tool_name: call.name,
        arguments: scrubbedArgs,
        arguments_bytes: argsBytes.byteLength,
        arguments_sha256: argsSha,
        headers: scrubbedReqHeaders,
      },
      state: "in_progress",
      transport: {
        kind: "other",
        http_status: null,
        content_type: null,
        headers: {},
        captured_bytes: 0,
        raw_sha256: null,
        capture_truncated: false,
      },
      output_summary: {
        text: "",
        preview_bytes: 0,
        total_bytes: 0,
        offloaded_inline: false,
        tool_is_error: false,
      },
      files: paths,
      adapter_artifacts: [],
      error: null,
      timestamps: { started_at: startedAt, completed_at: null },
    };

    try {
      const persisted = await input.store.recordStart(scope, initialMeta);
      startedReceipts.push({ call, receiptId, initialMeta: persisted, startedAt });
    } catch (error) {
      input.log.warn(
        { op: "mcp_receipt.record_start_failed", session_id: input.sessionId, server: input.serverName, receipt_id: receiptId, err: error instanceof Error ? error.message : String(error) },
        "Failed to record initial MCP receipt; continuing without receipt persistence",
      );
      return input.forward();
    }
  }

  const allSecrets = () => extractRequestSecrets(input.requestHeaders, input.getUsedUpstreamTokens());

  let upstream: Response;
  try {
    upstream = await input.forward();
  } catch (error) {
    const secrets = allSecrets();
    const cancelled = isAbortError(error, input.signal);
    const errMsg = scrubSecretText(error instanceof Error ? error.message : String(error), secrets);
    const completedAt = now().toISOString();
    for (const started of startedReceipts) {
      const state: McpReceiptState = cancelled ? "cancelled" : "failed";
      const receiptError = { code: cancelled ? "cancelled" : "upstream_transport_error", message: errMsg };
      const finalMeta: McpReceiptMetadata = {
        ...started.initialMeta,
        state,
        output_summary: buildMcpReceiptSummary({
          rawText: "",
          totalBytes: 0,
          offloadedInline: false,
          toolIsError: false,
          error: receiptError,
        }),
        error: receiptError,
        timestamps: { started_at: started.startedAt, completed_at: completedAt },
      };
      await input.store.recordFinish(scope, finalMeta, { rawBytes: new Uint8Array(0) }).catch((persistErr) => {
        input.log.warn(
          { op: "mcp_receipt.record_finish_failed", session_id: input.sessionId, receipt_id: started.receiptId, err: String(persistErr) },
          "Failed to persist failed/cancelled MCP receipt",
        );
      });
    }
    throw error;
  }

  const contentType = upstream.headers.get("content-type");
  const transportKind = detectTransportKind(contentType);
  const scrubbedResHeaders = scrubReceiptHeaders(upstream.headers);

  // Shared finalizer used by both JSON and SSE branches.
  const finalizeReceipts = async (params: {
    readonly rawBytes: Uint8Array;
    readonly totalBytes: number;
    readonly captureTruncated: boolean;
    readonly cancelled: boolean;
    readonly transportError: { readonly code: string; readonly message: string } | null;
    readonly allowOffload: boolean;
  }): Promise<{
    readonly persisted: McpReceiptMetadata[];
    readonly persistedOk: boolean;
  }> => {
    const secrets = allSecrets();
    const scrubbedRaw = scrubSecretBytes(params.rawBytes, secrets).bytes;
    const rawSha = await sha256HexBytes(scrubbedRaw);
    const rawText = decoder.decode(scrubbedRaw);
    const completedAt = now().toISOString();
    const persisted: McpReceiptMetadata[] = [];
    let persistedOk = true;

    for (const started of startedReceipts) {
      const classified = classifyMcpReceiptOutcome({
        transportKind,
        httpStatus: upstream.status,
        rawText,
        jsonrpcId: started.call.id,
        captureTruncated: params.captureTruncated,
        cancelled: params.cancelled,
        transportError: params.transportError
          ? { code: params.transportError.code, message: scrubSecretText(params.transportError.message, secrets) }
          : null,
      });

      const hasResultJson = classified.extractedResult !== undefined;
      const resultJsonBytes = hasResultJson
        ? encoder.encode(`${JSON.stringify(classified.extractedResult, null, 2)}\n`)
        : null;
      const paths = receiptSandboxPaths(started.receiptId, hasResultJson, input.store.rootPath);

      const provisionalMeta: McpReceiptMetadata = {
        ...started.initialMeta,
        state: classified.state,
        transport: {
          kind: transportKind,
          http_status: upstream.status,
          content_type: contentType,
          headers: scrubbedResHeaders,
          captured_bytes: scrubbedRaw.byteLength,
          raw_sha256: rawSha,
          capture_truncated: params.captureTruncated,
          ...(classified.sseEventCount !== undefined ? { sse_event_count: classified.sseEventCount } : {}),
        },
        output_summary: buildMcpReceiptSummary({
          extractedResult: classified.extractedResult,
          rawText,
          totalBytes: params.totalBytes,
          offloadedInline: false,
          toolIsError: classified.toolIsError,
          error: classified.error,
        }),
        files: paths,
        adapter_artifacts: [],
        error: classified.error,
        timestamps: { started_at: started.startedAt, completed_at: completedAt },
      };

      const adapterRun = classified.state === "complete" && !params.cancelled
        ? await runAdapters({
            store: input.store,
            scope,
            executionId: input.executionId,
            serverName: input.serverName,
            receipt: provisionalMeta,
            rawBytes: scrubbedRaw,
            extractedResult: classified.extractedResult,
            secrets,
            callUpstreamTool: input.callUpstreamTool,
            signal: input.signal,
          })
        : { artifacts: [], files: [] };

      const shouldOffload = params.allowOffload
        && callerSupportsFiles
        && classified.state === "complete"
        && hasResultJson
        && scrubbedRaw.byteLength > input.store.inlineThresholdBytes;

      const finalMeta: McpReceiptMetadata = {
        ...provisionalMeta,
        output_summary: {
          ...provisionalMeta.output_summary,
          offloaded_inline: shouldOffload,
        },
        adapter_artifacts: adapterRun.artifacts,
      };

      try {
        const saved = await input.store.recordFinish(scope, finalMeta, {
          rawBytes: scrubbedRaw,
          rawContentType: contentType ?? "application/octet-stream",
          resultJsonBytes,
          adapterFiles: adapterRun.files,
        });
        persisted.push(saved);
      } catch (persistErr) {
        persistedOk = false;
        input.log.warn(
          { op: "mcp_receipt.record_finish_failed", session_id: input.sessionId, receipt_id: started.receiptId, err: String(persistErr) },
          "Failed to persist completed MCP receipt; passing through original response without offloading",
        );
        persisted.push({
          ...finalMeta,
          output_summary: { ...finalMeta.output_summary, offloaded_inline: false },
        });
      }
    }

    return { persisted, persistedOk };
  };

  // ── SSE streaming branch: preserves real-time progress and cancellation ──
  if (transportKind === "sse" && upstream.body !== null) {
    const reader = upstream.body.getReader();
    const capturedChunks: Uint8Array[] = [];
    let capturedLen = 0;
    let totalBytes = 0;
    let captureTruncated = false;
    let streamCancelled = false;
    let finalizePromise: Promise<Awaited<ReturnType<typeof finalizeReceipts>>> | null = null;
    let sseBuffer = "";

    const finalizeOnce = (params: {
      readonly cancelled: boolean;
      readonly transportError: { readonly code: string; readonly message: string } | null;
      readonly allowOffload: boolean;
    }) => {
      if (finalizePromise === null) {
        finalizePromise = finalizeReceipts({
          rawBytes: concatUint8Arrays(capturedChunks),
          totalBytes,
          captureTruncated,
          cancelled: params.cancelled,
          transportError: params.transportError,
          allowOffload: params.allowOffload,
        });
      }
      return finalizePromise;
    };

    const appendCaptured = (chunk: Uint8Array) => {
      totalBytes += chunk.byteLength;
      if (capturedLen < input.store.maxCaptureBytes) {
        const remaining = input.store.maxCaptureBytes - capturedLen;
        if (chunk.byteLength <= remaining) {
          capturedChunks.push(chunk);
          capturedLen += chunk.byteLength;
        } else {
          capturedChunks.push(chunk.subarray(0, remaining));
          capturedLen += remaining;
          captureTruncated = true;
        }
      } else {
        captureTruncated = true;
      }
    };

    const onAbort = () => {
      streamCancelled = true;
      void reader.cancel(input.signal?.reason).catch(() => undefined);
    };
    if (input.signal?.aborted) onAbort();
    else input.signal?.addEventListener("abort", onAbort, { once: true });

    const stream = new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          while (true) {
            if (streamCancelled || input.signal?.aborted) {
              await finalizeOnce({ cancelled: true, transportError: null, allowOffload: false });
              if (input.signal?.aborted) {
                controller.error(input.signal.reason ?? new DOMException("Aborted", "AbortError"));
              }
              return;
            }

            const { done, value } = await reader.read();
            if (streamCancelled || input.signal?.aborted) {
              await finalizeOnce({ cancelled: true, transportError: null, allowOffload: false });
              if (input.signal?.aborted) {
                controller.error(input.signal.reason ?? new DOMException("Aborted", "AbortError"));
              }
              return;
            }
            if (done) {
              if (sseBuffer.length > 0) {
                const pending = sseBuffer;
                sseBuffer = "";
                const parsedFrame = parseSingleSseFrame(pending);
                if (finalizePromise === null && parsedFrame.dataPayload && sseFrameMatchesToolCalls(parsedFrame.dataPayload, calls)) {
                  const result = await finalizeOnce({ cancelled: false, transportError: null, allowOffload: true });
                  const rewritten = result.persistedOk
                    ? rewriteJsonRpcEnvelope(parsedFrame.dataPayload, new Map(result.persisted.map((meta) => [
                        meta.attribution.jsonrpc_id,
                        { locator: makeLocator(meta), offload: meta.output_summary.offloaded_inline, summary: meta.output_summary },
                      ])))
                    : null;
                  controller.enqueue(encoder.encode(rewritten !== null ? formatSseFrame(parsedFrame, rewritten) : pending));
                } else {
                  controller.enqueue(encoder.encode(pending));
                }
              }
              await finalizeOnce({
                cancelled: Boolean(streamCancelled || input.signal?.aborted),
                transportError: null,
                allowOffload: false,
              });
              input.signal?.removeEventListener("abort", onAbort);
              controller.close();
              return;
            }

            if (!value || value.byteLength === 0) continue;
            appendCaptured(value);
            sseBuffer += decoder.decode(value, { stream: true });

            // Emit complete SSE frames (delimited by blank line).
            let emittedAny = false;
            while (true) {
              const match = /\r?\n\r?\n/u.exec(sseBuffer);
              if (!match) break;
              const boundaryEnd = match.index + match[0].length;
              const rawFrame = sseBuffer.slice(0, boundaryEnd);
              sseBuffer = sseBuffer.slice(boundaryEnd);
              const parsedFrame = parseSingleSseFrame(rawFrame);

              if (finalizePromise === null && parsedFrame.dataPayload && sseFrameMatchesToolCalls(parsedFrame.dataPayload, calls)) {
                const result = await finalizeOnce({ cancelled: false, transportError: null, allowOffload: true });
                const rewritten = result.persistedOk
                  ? rewriteJsonRpcEnvelope(parsedFrame.dataPayload, new Map(result.persisted.map((meta) => [
                      meta.attribution.jsonrpc_id,
                      { locator: makeLocator(meta), offload: meta.output_summary.offloaded_inline, summary: meta.output_summary },
                    ])))
                  : null;
                controller.enqueue(encoder.encode(rewritten !== null ? formatSseFrame(parsedFrame, rewritten) : rawFrame));
              } else {
                controller.enqueue(encoder.encode(rawFrame));
              }
              emittedAny = true;
            }
            if (emittedAny) return;
          }
        } catch (error) {
          input.signal?.removeEventListener("abort", onAbort);
          const cancelled = streamCancelled || isAbortError(error, input.signal);
          await finalizeOnce({
            cancelled,
            transportError: cancelled
              ? null
              : { code: "sse_stream_error", message: error instanceof Error ? error.message : String(error) },
            allowOffload: false,
          });
          controller.error(error);
        }
      },
      async cancel(reason) {
        streamCancelled = true;
        input.signal?.removeEventListener("abort", onAbort);
        await reader.cancel(reason).catch(() => undefined);
        await finalizeOnce({ cancelled: true, transportError: null, allowOffload: false });
      },
    });

    const headers = cloneHeadersWithoutLength(upstream.headers);
    setReceiptHeaders(headers, startedReceipts[0]!.initialMeta);
    return new Response(stream, {
      status: upstream.status,
      statusText: upstream.statusText,
      headers,
    });
  }

  // ── Non-SSE branch (JSON / HTTP error / plain body) ──
  const read = await readBoundedBody(upstream, input.store.maxCaptureBytes, input.signal);
  const { persisted, persistedOk } = await finalizeReceipts({
    rawBytes: read.capturedBytes,
    totalBytes: read.totalBytes,
    captureTruncated: read.captureTruncated,
    cancelled: read.cancelled,
    transportError: read.streamError
      ? { code: "response_stream_error", message: read.streamError.message }
      : null,
    allowOffload: !read.cancelled && read.streamError === null,
  });

  if (read.cancelled) {
    throw input.signal?.reason ?? new DOMException("MCP tool call cancelled", "AbortError");
  }
  if (read.streamError) {
    throw read.streamError;
  }

  const headers = cloneHeadersWithoutLength(upstream.headers);
  if (persisted.length > 0) {
    setReceiptHeaders(headers, persisted[0]!);
  }

  const fullBytes = concatUint8Arrays(read.fullChunks);
  if (persistedOk && upstream.status >= 200 && upstream.status < 300 && transportKind === "json" && !read.captureTruncated) {
    const rewriteMap = new Map(
      persisted.map((meta) => [
        meta.attribution.jsonrpc_id,
        {
          locator: makeLocator(meta),
          offload: meta.output_summary.offloaded_inline,
          summary: meta.output_summary,
        },
      ]),
    );
    const rewritten = rewriteJsonRpcEnvelope(decoder.decode(fullBytes), rewriteMap);
    if (rewritten !== null) {
      return new Response(rewritten, {
        status: upstream.status,
        statusText: upstream.statusText,
        headers,
      });
    }
  }

  return new Response(fullBytes as unknown as BodyInit, {
    status: upstream.status,
    statusText: upstream.statusText,
    headers,
  });
}
