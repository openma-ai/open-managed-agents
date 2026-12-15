import type { BlobStore } from "@open-managed-agents/blob-store";
import {
  buildMcpReceiptsCapabilitiesManifest,
  DEFAULT_MCP_RECEIPT_INLINE_THRESHOLD_BYTES,
  DEFAULT_MCP_RECEIPT_MAX_CAPTURE_BYTES,
  emptyMcpReceiptIndex,
  isSafeReceiptFilename,
  isSafeReceiptId,
  MCP_RECEIPT_CAPABILITIES_PATH,
  MCP_RECEIPT_ROOT_PATH,
  mergeMcpReceiptIndex,
  sha256HexBytes,
  toMcpReceiptIndexEntry,
  type McpReceiptAdapter,
  type McpReceiptIndex,
  type McpReceiptMetadata,
  type McpReceiptsCapabilitiesManifest,
} from "@open-managed-agents/mcp";

export interface McpReceiptScope {
  readonly workspaceId: string;
  readonly sessionId: string;
}

export interface McpReceiptStorageEntry {
  readonly path: string;
  readonly is_dir: boolean;
  readonly size: number;
  readonly mod_time: string;
  readonly sha256: string;
}

export interface McpReceiptFileMetadata {
  readonly size: number;
  readonly modTime: string;
  readonly contentType: string;
  readonly sha256: string | null;
}

export interface McpReceiptFileObject extends McpReceiptFileMetadata {
  readonly bytes: Uint8Array;
}

export interface McpReceiptFinishArtifacts {
  readonly rawBytes: Uint8Array;
  readonly rawContentType?: string | null;
  readonly resultJsonBytes?: Uint8Array | null;
  readonly adapterFiles?: ReadonlyArray<{
    readonly filename: string;
    readonly contentType: string;
    readonly bytes: Uint8Array;
  }>;
}

/** Storage-independent port for session-scoped raw MCP receipts.
 * Implementations isolate all keys by `(workspaceId, sessionId)`. */
export interface McpReceiptStore {
  readonly inlineThresholdBytes: number;
  readonly maxCaptureBytes: number;
  readonly adapters: readonly McpReceiptAdapter[];
  readonly rootPath: string;

  recordStart(scope: McpReceiptScope, meta: McpReceiptMetadata): Promise<McpReceiptMetadata>;
  recordFinish(
    scope: McpReceiptScope,
    meta: McpReceiptMetadata,
    artifacts: McpReceiptFinishArtifacts,
  ): Promise<McpReceiptMetadata>;
  getIndex(scope: McpReceiptScope): Promise<McpReceiptIndex>;
  getCapabilities(scope: McpReceiptScope): McpReceiptsCapabilitiesManifest;
  listDirectory(scope: McpReceiptScope, relativeDir: string): Promise<McpReceiptStorageEntry[] | null>;
  headFile(scope: McpReceiptScope, relativePath: string): Promise<McpReceiptFileMetadata | null>;
  getFile(scope: McpReceiptScope, relativePath: string): Promise<McpReceiptFileObject | null>;
}

export interface BlobMcpReceiptStoreOptions {
  readonly blobs: BlobStore;
  readonly inlineThresholdBytes?: number;
  readonly maxCaptureBytes?: number;
  readonly adapters?: readonly McpReceiptAdapter[];
  readonly rootPath?: string;
  readonly workspaceRoot?: string;
  readonly outputsPath?: string;
  readonly now?: () => Date;
}

const encoder = new TextEncoder();
const MAX_INDEX_CAS_RETRIES = 12;

function sessionPrefix(scope: McpReceiptScope): string {
  return `t/${encodeURIComponent(scope.workspaceId)}/sessions/${encodeURIComponent(scope.sessionId)}/mcp-receipts`;
}

function indexKey(scope: McpReceiptScope): string {
  return `${sessionPrefix(scope)}/index.json`;
}

function callFileKey(scope: McpReceiptScope, receiptId: string, filename: string): string {
  if (!isSafeReceiptId(receiptId)) throw new Error(`Invalid receipt id: ${receiptId}`);
  if (!isSafeReceiptFilename(filename)) throw new Error(`Invalid receipt filename: ${filename}`);
  return `${sessionPrefix(scope)}/calls/${receiptId}/${filename}`;
}

function normalizeRelativePath(value: string): string[] | null {
  if (value === "") return [];
  const segments: string[] = [];
  for (const raw of value.split("/")) {
    if (raw === "") continue;
    if (raw === "." || raw === ".." || raw.includes("\\") || raw.includes("\0")) return null;
    segments.push(raw);
  }
  return segments;
}

/**
 * BlobStore-backed session-scoped MCP receipt store.
 *
 * Works identically across every OpenMA storage backend:
 * - Node SQLite / PostgreSQL / MySQL (backed by LocalFS, S3, or InMemory BlobStore)
 * - Cloudflare Workers + D1 (backed by R2 `FILES_BUCKET` via `CfR2BlobStore`)
 *
 * All writes are strictly scoped under `t/<workspaceId>/sessions/<sessionId>/mcp-receipts/`.
 * Index updates use per-session in-process serialization + BlobStore CAS preconditions
 * (`ifNoneMatch` / `ifMatch`) so parallel MCP calls never clobber each other.
 */
export class BlobMcpReceiptStore implements McpReceiptStore {
  readonly inlineThresholdBytes: number;
  readonly maxCaptureBytes: number;
  readonly adapters: readonly McpReceiptAdapter[];
  readonly rootPath: string;

  private readonly blobs: BlobStore;
  private readonly workspaceRoot?: string;
  private readonly outputsPath?: string;
  private readonly now: () => Date;
  private readonly sessionLocks = new Map<string, Promise<unknown>>();

  constructor(options: BlobMcpReceiptStoreOptions) {
    this.blobs = options.blobs;
    this.inlineThresholdBytes = options.inlineThresholdBytes ?? DEFAULT_MCP_RECEIPT_INLINE_THRESHOLD_BYTES;
    this.maxCaptureBytes = options.maxCaptureBytes ?? DEFAULT_MCP_RECEIPT_MAX_CAPTURE_BYTES;
    this.adapters = [...(options.adapters ?? [])];
    this.rootPath = (options.rootPath ?? MCP_RECEIPT_ROOT_PATH).replace(/\/+$/u, "") || MCP_RECEIPT_ROOT_PATH;
    this.workspaceRoot = options.workspaceRoot;
    this.outputsPath = options.outputsPath;
    this.now = options.now ?? (() => new Date());
  }

  getCapabilities(scope: McpReceiptScope): McpReceiptsCapabilitiesManifest {
    return buildMcpReceiptsCapabilitiesManifest({
      sessionId: scope.sessionId,
      mode: "files",
      rootPath: this.rootPath,
      inlineThresholdBytes: this.inlineThresholdBytes,
      maxCaptureBytes: this.maxCaptureBytes,
      adapters: this.adapters.map((adapter) => adapter.id),
      ...(this.workspaceRoot !== undefined ? { workspaceRoot: this.workspaceRoot } : {}),
      ...(this.outputsPath !== undefined ? { outputsPath: this.outputsPath } : {}),
    });
  }

  async recordStart(scope: McpReceiptScope, meta: McpReceiptMetadata): Promise<McpReceiptMetadata> {
    const nowIso = this.now().toISOString();
    const { assignedSequence } = await this.upsertIndex(scope, meta, nowIso);
    const finalized: McpReceiptMetadata = { ...meta, sequence: assignedSequence };
    const metaBytes = encoder.encode(`${JSON.stringify(finalized, null, 2)}\n`);
    const sha256 = await sha256HexBytes(metaBytes);
    await this.blobs.put(callFileKey(scope, finalized.receipt_id, "meta.json"), metaBytes, {
      httpMetadata: { contentType: "application/json; charset=utf-8" },
      customMetadata: { oma_mod_time: nowIso, oma_sha256: sha256 },
    });
    return finalized;
  }

  async recordFinish(
    scope: McpReceiptScope,
    meta: McpReceiptMetadata,
    artifacts: McpReceiptFinishArtifacts,
  ): Promise<McpReceiptMetadata> {
    const nowIso = this.now().toISOString();
    const rawSha = meta.transport.raw_sha256 ?? await sha256HexBytes(artifacts.rawBytes);
    await this.blobs.put(callFileKey(scope, meta.receipt_id, "response.raw"), artifacts.rawBytes, {
      httpMetadata: { contentType: artifacts.rawContentType ?? "application/octet-stream" },
      customMetadata: { oma_mod_time: nowIso, oma_sha256: rawSha },
    });

    if (artifacts.resultJsonBytes) {
      const resultSha = await sha256HexBytes(artifacts.resultJsonBytes);
      await this.blobs.put(callFileKey(scope, meta.receipt_id, "result.json"), artifacts.resultJsonBytes, {
        httpMetadata: { contentType: "application/json; charset=utf-8" },
        customMetadata: { oma_mod_time: nowIso, oma_sha256: resultSha },
      });
    }

    for (const file of artifacts.adapterFiles ?? []) {
      if (!isSafeReceiptFilename(file.filename)) continue;
      const fileSha = await sha256HexBytes(file.bytes);
      await this.blobs.put(callFileKey(scope, meta.receipt_id, file.filename), file.bytes, {
        httpMetadata: { contentType: file.contentType },
        customMetadata: { oma_mod_time: nowIso, oma_sha256: fileSha },
      });
    }

    const { assignedSequence } = await this.upsertIndex(scope, meta, nowIso);
    const finalized: McpReceiptMetadata = { ...meta, sequence: assignedSequence };
    const metaBytes = encoder.encode(`${JSON.stringify(finalized, null, 2)}\n`);
    const metaSha = await sha256HexBytes(metaBytes);
    await this.blobs.put(callFileKey(scope, finalized.receipt_id, "meta.json"), metaBytes, {
      httpMetadata: { contentType: "application/json; charset=utf-8" },
      customMetadata: { oma_mod_time: nowIso, oma_sha256: metaSha },
    });
    return finalized;
  }

  async getIndex(scope: McpReceiptScope): Promise<McpReceiptIndex> {
    const existing = await this.blobs.get(indexKey(scope));
    if (!existing) {
      return emptyMcpReceiptIndex(scope.sessionId, this.now().toISOString(), `${this.rootPath}/capabilities.json`);
    }
    try {
      const parsed = JSON.parse(await existing.text()) as McpReceiptIndex;
      if (parsed && Array.isArray(parsed.receipts) && parsed.session_id === scope.sessionId) {
        return parsed;
      }
    } catch {
      // Corrupt index falls back to an empty index rather than throwing 500.
    }
    return emptyMcpReceiptIndex(scope.sessionId, this.now().toISOString(), `${this.rootPath}/capabilities.json`);
  }

  async listDirectory(scope: McpReceiptScope, relativeDir: string): Promise<McpReceiptStorageEntry[] | null> {
    const parts = normalizeRelativePath(relativeDir);
    if (parts === null) return null;

    const index = await this.getIndex(scope);
    const modTime = index.updated_at;

    if (parts.length === 0) {
      const capabilitiesBytes = encoder.encode(`${JSON.stringify(this.getCapabilities(scope), null, 2)}\n`);
      const indexBytes = encoder.encode(`${JSON.stringify(index, null, 2)}\n`);
      return [
        {
          path: "capabilities.json",
          is_dir: false,
          size: capabilitiesBytes.byteLength,
          mod_time: modTime,
          sha256: await sha256HexBytes(capabilitiesBytes),
        },
        {
          path: "index.json",
          is_dir: false,
          size: indexBytes.byteLength,
          mod_time: modTime,
          sha256: await sha256HexBytes(indexBytes),
        },
        {
          path: "calls",
          is_dir: true,
          size: -1,
          mod_time: modTime,
          sha256: "",
        },
      ];
    }

    if (parts.length === 1 && parts[0] === "calls") {
      return index.receipts.map((entry) => ({
        path: entry.receipt_id,
        is_dir: true,
        size: -1,
        mod_time: entry.completed_at ?? entry.started_at,
        sha256: "",
      }));
    }

    if (parts.length === 2 && parts[0] === "calls" && isSafeReceiptId(parts[1]!)) {
      const receiptId = parts[1]!;
      const entry = index.receipts.find((item) => item.receipt_id === receiptId);
      if (!entry) return null;
      const filenames = new Set<string>(["meta.json"]);
      if (entry.state !== "in_progress") filenames.add("response.raw");
      if (entry.result_path !== null) filenames.add("result.json");
      for (const artifact of entry.adapter_artifacts) {
        if (artifact.filename && isSafeReceiptFilename(artifact.filename)) {
          filenames.add(artifact.filename);
        }
      }
      const listed: McpReceiptStorageEntry[] = [];
      for (const filename of [...filenames].sort()) {
        const meta = await this.blobs.head(callFileKey(scope, receiptId, filename));
        if (!meta) continue;
        listed.push({
          path: filename,
          is_dir: false,
          size: meta.size,
          mod_time: meta.customMetadata?.oma_mod_time ?? entry.completed_at ?? entry.started_at,
          sha256: meta.customMetadata?.oma_sha256 ?? "",
        });
      }
      return listed;
    }

    return null;
  }

  async headFile(scope: McpReceiptScope, relativePath: string): Promise<McpReceiptFileMetadata | null> {
    const parts = normalizeRelativePath(relativePath);
    if (parts === null || parts.length === 0) return null;

    if (parts.length === 1 && parts[0] === "capabilities.json") {
      const file = await this.getCapabilitiesFile(scope);
      return { size: file.size, modTime: file.modTime, contentType: file.contentType, sha256: file.sha256 };
    }
    if (parts.length === 1 && parts[0] === "index.json") {
      const file = await this.getIndexFile(scope);
      return { size: file.size, modTime: file.modTime, contentType: file.contentType, sha256: file.sha256 };
    }
    if (parts.length === 3 && parts[0] === "calls" && isSafeReceiptId(parts[1]!) && isSafeReceiptFilename(parts[2]!)) {
      const head = await this.blobs.head(callFileKey(scope, parts[1]!, parts[2]!));
      if (!head) return null;
      return {
        size: head.size,
        modTime: head.customMetadata?.oma_mod_time ?? this.now().toISOString(),
        contentType: head.httpMetadata?.contentType ?? "application/octet-stream",
        sha256: head.customMetadata?.oma_sha256 ?? null,
      };
    }
    return null;
  }

  async getFile(scope: McpReceiptScope, relativePath: string): Promise<McpReceiptFileObject | null> {
    const parts = normalizeRelativePath(relativePath);
    if (parts === null || parts.length === 0) return null;

    if (parts.length === 1 && parts[0] === "capabilities.json") {
      return this.getCapabilitiesFile(scope);
    }
    if (parts.length === 1 && parts[0] === "index.json") {
      return this.getIndexFile(scope);
    }
    if (parts.length === 3 && parts[0] === "calls" && isSafeReceiptId(parts[1]!) && isSafeReceiptFilename(parts[2]!)) {
      const obj = await this.blobs.get(callFileKey(scope, parts[1]!, parts[2]!));
      if (!obj) return null;
      const bytes = await obj.bytes();
      return {
        bytes,
        size: bytes.byteLength,
        modTime: obj.customMetadata?.oma_mod_time ?? this.now().toISOString(),
        contentType: obj.httpMetadata?.contentType ?? "application/octet-stream",
        sha256: obj.customMetadata?.oma_sha256 ?? await sha256HexBytes(bytes),
      };
    }
    return null;
  }

  private async getCapabilitiesFile(scope: McpReceiptScope): Promise<McpReceiptFileObject> {
    const index = await this.getIndex(scope);
    const bytes = encoder.encode(`${JSON.stringify(this.getCapabilities(scope), null, 2)}\n`);
    return {
      bytes,
      size: bytes.byteLength,
      modTime: index.updated_at,
      contentType: "application/json; charset=utf-8",
      sha256: await sha256HexBytes(bytes),
    };
  }

  private async getIndexFile(scope: McpReceiptScope): Promise<McpReceiptFileObject> {
    const index = await this.getIndex(scope);
    const bytes = encoder.encode(`${JSON.stringify(index, null, 2)}\n`);
    return {
      bytes,
      size: bytes.byteLength,
      modTime: index.updated_at,
      contentType: "application/json; charset=utf-8",
      sha256: await sha256HexBytes(bytes),
    };
  }

  private upsertIndex(
    scope: McpReceiptScope,
    meta: McpReceiptMetadata,
    nowIso: string,
  ): Promise<{ index: McpReceiptIndex; assignedSequence: number }> {
    const lockKey = `${scope.workspaceId}\0${scope.sessionId}`;
    const prev = this.sessionLocks.get(lockKey) ?? Promise.resolve();
    const next = prev.catch(() => undefined).then(() => this.upsertIndexCas(scope, meta, nowIso));
    this.sessionLocks.set(lockKey, next);
    void next.finally(() => {
      if (this.sessionLocks.get(lockKey) === next) this.sessionLocks.delete(lockKey);
    });
    return next;
  }

  private async upsertIndexCas(
    scope: McpReceiptScope,
    meta: McpReceiptMetadata,
    nowIso: string,
  ): Promise<{ index: McpReceiptIndex; assignedSequence: number }> {
    const key = indexKey(scope);
    const entry = toMcpReceiptIndexEntry(meta);
    const capabilitiesPath = `${this.rootPath}/capabilities.json` || MCP_RECEIPT_CAPABILITIES_PATH;

    for (let attempt = 0; attempt < MAX_INDEX_CAS_RETRIES; attempt += 1) {
      const currentObj = await this.blobs.get(key);
      let existing: McpReceiptIndex | null = null;
      if (currentObj) {
        try {
          const parsed = JSON.parse(await currentObj.text()) as McpReceiptIndex;
          if (parsed && Array.isArray(parsed.receipts) && parsed.session_id === scope.sessionId) {
            existing = parsed;
          }
        } catch {
          existing = null;
        }
      }
      const merged = mergeMcpReceiptIndex(existing, scope.sessionId, entry, nowIso, capabilitiesPath);
      const bytes = encoder.encode(`${JSON.stringify(merged.index, null, 2)}\n`);
      const sha256 = await sha256HexBytes(bytes);
      const putResult = await this.blobs.put(key, bytes, {
        httpMetadata: { contentType: "application/json; charset=utf-8" },
        customMetadata: { oma_mod_time: nowIso, oma_sha256: sha256 },
        precondition: currentObj === null
          ? { type: "ifNoneMatch", value: "*" }
          : { type: "ifMatch", etag: currentObj.etag },
      });
      if (putResult !== null) {
        return merged;
      }
    }

    // Last-resort unconditional write after repeated CAS contention so the receipt
    // is never silently lost.
    const currentObj = await this.blobs.get(key);
    let existing: McpReceiptIndex | null = null;
    if (currentObj) {
      try {
        existing = JSON.parse(await currentObj.text()) as McpReceiptIndex;
      } catch {
        existing = null;
      }
    }
    const merged = mergeMcpReceiptIndex(existing, scope.sessionId, entry, nowIso, capabilitiesPath);
    const bytes = encoder.encode(`${JSON.stringify(merged.index, null, 2)}\n`);
    const sha256 = await sha256HexBytes(bytes);
    await this.blobs.put(key, bytes, {
      httpMetadata: { contentType: "application/json; charset=utf-8" },
      customMetadata: { oma_mod_time: nowIso, oma_sha256: sha256 },
    });
    return merged;
  }
}
