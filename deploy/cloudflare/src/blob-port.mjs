/**
 * Open Managed Agents v2 — Unified Ring 3 Cloud `BlobPort` & Zone-Map Cold Tiering Codec.
 *
 * Single source of truth (`deploy/shared/blob-port.mjs`, synced zero-drift into both
 * `deploy/vercel/src/blob-port.mjs` and `deploy/cloudflare/src/blob-port.mjs`).
 *
 * Zero npm dependencies; 100% Web Crypto (`globalThis.crypto.subtle`) so it executes
 * identically on Node 20+ (Vercel Serverless) and Cloudflare Workers:
 *  - `createR2BlobPort(env.BLOBS)` — Native Cloudflare R2 binding
 *  - `createS3BlobPort(...)`       — AWS S3 / Cloudflare R2 S3 API / Aliyun OSS / MinIO (SigV4)
 *  - `createVercelBlobPort(...)`   — Vercel Blob REST API (`BLOB_READ_WRITE_TOKEN`)
 *  - `createMemoryBlobPort()`      — Deterministic in-memory oracle
 *
 * Wire-compatible byte-for-byte with Ring 1 Rust `openma_core::pomdp::tiering`
 * (`ThreadArchiveManifest` v1, Zone Map `type_counts`, and 128-bit FNV-1a hex digests).
 */

import { driveAsync as driveColdOffloadAsync, initialMachine as initialColdOffloadMachine } from "./cold-offload-fsm.mjs";

const TEXT_ENCODER = new TextEncoder();
const TEXT_DECODER = new TextDecoder();
const EMPTY_PAYLOAD_SHA256 =
  "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

export const COLD_ARCHIVE_SCHEMA_VERSION = 1;
export const ZSTD_FRAME_MAGIC = 0xfd2fb528;
export const ZSTD_SEEKABLE_SKIPPABLE_MAGIC = 0x184d2a5e;
export const ZSTD_SEEKABLE_FOOTER_MAGIC = 0x8f92eab1;
export const DEFAULT_SEEKABLE_FRAME_TARGET_BYTES = 64 * 1024;
export const DEFAULT_SEEKABLE_FRAME_MAX_EVENTS = 64;
export const DEFAULT_OSS_FIRST_CLAIM_CHECK_BYTES = 8 * 1024;
export const CLAIM_CHECK_PREVIEW_MAX_CHARS = 512;
export const INLINE_ZSTD_PAYLOAD_PREFIX = "zst1:";
export const INLINE_ZSTD_MIN_BYTES = 256;
export const MAX_CLOUD_PARALLEL_OSS_OPS = 4;
export const IMMUTABLE_MANIFEST_CACHE_MAX = 256;

async function mapWithConcurrency(items, concurrency, fn) {
  if (!Array.isArray(items) || items.length === 0) return [];
  const limit = Math.max(1, Math.min(Number(concurrency) || MAX_CLOUD_PARALLEL_OSS_OPS, items.length));
  const results = new Array(items.length);
  let nextIdx = 0;
  const workers = Array.from({ length: limit }, async () => {
    while (true) {
      const idx = nextIdx;
      nextIdx += 1;
      if (idx >= items.length) break;
      results[idx] = await fn(items[idx], idx);
    }
  });
  await Promise.all(workers);
  return results;
}

// Immutable `manifest-{archived_seq}.json` LRU cache:
//  - Production backends (`cloudflare_r2`, `s3_sigv4`, `vercel_blob`) share a bounded 256-entry
//    isolate-level cache across requests (eliminating the `GET manifest.json` OSS RTT!).
//  - In-memory test backends (`memory`, `memory_spy`) isolate cache entries per `blobPort` instance.
const sharedManifestLru = new Map();
const perInstanceManifestCache = new WeakMap();
const manifestCacheStats = { hits: 0, misses: 0 };

function getManifestCacheMap(blobPort) {
  const backend = String(blobPort?.backend || "");
  if (backend === "cloudflare_r2" || backend === "s3_sigv4" || backend === "vercel_blob") {
    return { map: sharedManifestLru, prefix: `${backend}::` };
  }
  let map = perInstanceManifestCache.get(blobPort);
  if (!map) {
    map = new Map();
    perInstanceManifestCache.set(blobPort, map);
  }
  return { map, prefix: "" };
}

function getCachedManifest(blobPort, manifestKey) {
  if (!blobPort || !manifestKey) return null;
  const { map, prefix } = getManifestCacheMap(blobPort);
  const fullKey = `${prefix}${manifestKey}`;
  if (map.has(fullKey)) {
    const val = map.get(fullKey);
    // Refresh LRU recency
    map.delete(fullKey);
    map.set(fullKey, val);
    manifestCacheStats.hits += 1;
    return val;
  }
  manifestCacheStats.misses += 1;
  return null;
}

function putCachedManifest(blobPort, manifestKey, manifest) {
  if (!blobPort || !manifestKey || !manifest) return;
  const { map, prefix } = getManifestCacheMap(blobPort);
  const fullKey = `${prefix}${manifestKey}`;
  if (map.has(fullKey)) map.delete(fullKey);
  while (map.size >= IMMUTABLE_MANIFEST_CACHE_MAX) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
  map.set(fullKey, manifest);
}

export function getManifestCacheStats() {
  return { ...manifestCacheStats, shared_entries: sharedManifestLru.size };
}

function sliceByteRange(bytes, offset, length) {
  const start = Number(offset);
  const len = Number(length);
  if (!Number.isInteger(start) || start < 0 || !Number.isInteger(len) || len < 0) {
    throw new Error(`invalid byte range offset=${offset} length=${length}`);
  }
  if (len === 0) return new Uint8Array(0);
  const end = start + len;
  if (end > bytes.byteLength) {
    throw new Error(`byte range [${start}..${end}) out of bounds (blob size ${bytes.byteLength})`);
  }
  return bytes.slice(start, end);
}

function bytesToBase64(bytes) {
  const u8 = toUint8Array(bytes);
  if (typeof Buffer !== "undefined") {
    return Buffer.from(u8.buffer, u8.byteOffset, u8.byteLength).toString("base64");
  }
  let bin = "";
  const CHUNK = 0x8000;
  for (let i = 0; i < u8.length; i += CHUNK) {
    bin += String.fromCharCode(...u8.subarray(i, Math.min(i + CHUNK, u8.length)));
  }
  return btoa(bin);
}

function base64ToBytes(b64) {
  if (typeof Buffer !== "undefined") {
    const buf = Buffer.from(String(b64), "base64");
    return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  }
  const bin = atob(String(b64));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) {
    out[i] = bin.charCodeAt(i);
  }
  return out;
}

function toUint8Array(data) {
  if (data instanceof Uint8Array) return data;
  if (typeof data === "string") return TEXT_ENCODER.encode(data);
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data)) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  }
  throw new Error("BlobPort expects Uint8Array, ArrayBuffer, or string");
}

function bytesToHex(bytes) {
  let out = "";
  for (let i = 0; i < bytes.length; i += 1) {
    out += bytes[i].toString(16).padStart(2, "0");
  }
  return out;
}

export function validateBlobKey(raw) {
  const trimmed = String(raw || "").trim();
  if (!trimmed) throw new Error("blob key cannot be empty");
  if (trimmed.startsWith("/") || trimmed.includes("\\") || trimmed.includes("\0")) {
    throw new Error(`invalid blob key '${raw}': forbidden path character`);
  }
  const parts = trimmed.split("/");
  for (const seg of parts) {
    if (!seg || seg === "." || seg === "..") {
      throw new Error(`invalid blob key '${raw}': forbidden segment '${seg}'`);
    }
  }
  return parts.join("/");
}

export function sanitizeKeyComponent(raw) {
  const out = String(raw || "").replace(/[^A-Za-z0-9._-]/g, "_");
  if (!out || out === "." || out === "..") return "default";
  return out;
}

export function threadArchivePrefix(workspaceId, sessionId, threadId) {
  return `events/${sanitizeKeyComponent(workspaceId)}/${sanitizeKeyComponent(sessionId)}/${sanitizeKeyComponent(threadId)}`;
}

function padSeq20(seq) {
  return String(Math.max(0, Math.trunc(Number(seq) || 0))).padStart(20, "0");
}

export function coldSegmentBlobKey(
  workspaceId,
  sessionId,
  threadId,
  fromSeq,
  toSeq,
  encoding = "jsonl",
) {
  const ext = encoding === "seekable_zstd" ? "jsonl.zst" : "jsonl";
  return `${threadArchivePrefix(workspaceId, sessionId, threadId)}/seg-${padSeq20(fromSeq)}-${padSeq20(toSeq)}.${ext}`;
}

export function archiveManifestBlobKey(workspaceId, sessionId, threadId, archivedSeq) {
  return `${threadArchivePrefix(workspaceId, sessionId, threadId)}/manifest-${padSeq20(archivedSeq)}.json`;
}

/**
 * Exact 128-bit FNV-1a hex digest matching Ring 1 Rust `openma_core::pomdp::tiering::fnv128_hex`.
 */
export function fnv128Hex(input) {
  const bytes = toUint8Array(input);
  const MASK_128 = (1n << 128n) - 1n;
  const PRIME = 0x0000000001000000000000000000013bn;
  let h = 0x6c62272e07bb014262b821756295c58dn;
  for (let i = 0; i < bytes.length; i += 1) {
    h ^= BigInt(bytes[i]);
    h = (h * PRIME) & MASK_128;
  }
  return h.toString(16).padStart(32, "0");
}

async function sha256Hex(input) {
  const bytes = toUint8Array(input);
  const digest = await globalThis.crypto.subtle.digest("SHA-256", bytes);
  return bytesToHex(new Uint8Array(digest));
}

async function hmacSha256Raw(keyBytes, msgBytes) {
  const cryptoKey = await globalThis.crypto.subtle.importKey(
    "raw",
    keyBytes,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await globalThis.crypto.subtle.sign("HMAC", cryptoKey, msgBytes);
  return new Uint8Array(sig);
}

export function awsUriEncode(input, encodeSlash = true) {
  const bytes = TEXT_ENCODER.encode(String(input));
  let out = "";
  for (let i = 0; i < bytes.length; i += 1) {
    const b = bytes[i];
    const unreserved =
      (b >= 0x41 && b <= 0x5a) ||
      (b >= 0x61 && b <= 0x7a) ||
      (b >= 0x30 && b <= 0x39) ||
      b === 0x2d ||
      b === 0x5f ||
      b === 0x2e ||
      b === 0x7e ||
      (!encodeSlash && b === 0x2f);
    out += unreserved ? String.fromCharCode(b) : `%${b.toString(16).toUpperCase().padStart(2, "0")}`;
  }
  return out;
}

export function formatAmzDatetime(date = new Date()) {
  const iso = date.toISOString(); // YYYY-MM-DDTHH:mm:ss.sssZ
  const dateStamp = `${iso.slice(0, 4)}${iso.slice(5, 7)}${iso.slice(8, 10)}`;
  const amzDate = `${dateStamp}T${iso.slice(11, 13)}${iso.slice(14, 16)}${iso.slice(17, 19)}Z`;
  return { amzDate, dateStamp };
}

/**
 * Pure Web Crypto AWS Signature V4 (`AWS4-HMAC-SHA256`) signer.
 * Verified against the official AWS S3 GetObject reference test vector.
 */
export async function signAwsSigV4({
  method,
  host,
  canonicalUri,
  canonicalQuery = "",
  extraHeaders = {},
  payloadSha256 = EMPTY_PAYLOAD_SHA256,
  region,
  service = "s3",
  accessKeyId,
  secretAccessKey,
  sessionToken = null,
  amzDate,
  dateStamp,
}) {
  const headersMap = new Map();
  headersMap.set("host", String(host).trim());
  headersMap.set("x-amz-content-sha256", payloadSha256);
  headersMap.set("x-amz-date", amzDate);
  if (sessionToken) {
    headersMap.set("x-amz-security-token", String(sessionToken).trim());
  }
  for (const [k, v] of Object.entries(extraHeaders)) {
    headersMap.set(k.toLowerCase(), String(v).trim());
  }

  const sortedKeys = [...headersMap.keys()].sort();
  const canonicalHeaders = sortedKeys.map((k) => `${k}:${headersMap.get(k)}\n`).join("");
  const signedHeaders = sortedKeys.join(";");
  const canonicalRequest = [
    method.toUpperCase(),
    canonicalUri,
    canonicalQuery,
    canonicalHeaders,
    signedHeaders,
    payloadSha256,
  ].join("\n");

  const credentialScope = `${dateStamp}/${region}/${service}/aws4_request`;
  const stringToSign = [
    "AWS4-HMAC-SHA256",
    amzDate,
    credentialScope,
    await sha256Hex(canonicalRequest),
  ].join("\n");

  const kDate = await hmacSha256Raw(
    TEXT_ENCODER.encode(`AWS4${secretAccessKey}`),
    TEXT_ENCODER.encode(dateStamp),
  );
  const kRegion = await hmacSha256Raw(kDate, TEXT_ENCODER.encode(region));
  const kService = await hmacSha256Raw(kRegion, TEXT_ENCODER.encode(service));
  const kSigning = await hmacSha256Raw(kService, TEXT_ENCODER.encode("aws4_request"));
  const signature = bytesToHex(await hmacSha256Raw(kSigning, TEXT_ENCODER.encode(stringToSign)));

  const out = {};
  for (const [k, v] of headersMap.entries()) {
    if (k !== "host") out[k] = v;
  }
  out.authorization = `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${credentialScope},SignedHeaders=${signedHeaders},Signature=${signature}`;
  return out;
}

// ---------------------------------------------------------------------------
// Concrete Cloud `BlobPort` Implementations
// ---------------------------------------------------------------------------

/** Deterministic in-memory `BlobPort` oracle for tests & local verification. */
export function createMemoryBlobPort() {
  const store = new Map();
  return {
    backend: "memory",
    async put(key, data, sha256 = "") {
      const norm = validateBlobKey(key);
      const bytes = new Uint8Array(toUint8Array(data));
      store.set(norm, { bytes, sha256 });
      return { key: norm, sha256, size_bytes: bytes.byteLength };
    },
    async get(key) {
      const norm = validateBlobKey(key);
      const entry = store.get(norm);
      return entry ? new Uint8Array(entry.bytes) : null;
    },
    async getRange(key, offset, length) {
      const norm = validateBlobKey(key);
      const entry = store.get(norm);
      return entry ? sliceByteRange(entry.bytes, offset, length) : null;
    },
    async head(key) {
      const norm = validateBlobKey(key);
      const entry = store.get(norm);
      return entry ? { key: norm, sha256: entry.sha256, size_bytes: entry.bytes.byteLength } : null;
    },
    async delete(key) {
      const norm = validateBlobKey(key);
      return store.delete(norm);
    },
  };
}

/** Native Cloudflare R2 binding adapter (`env.BLOBS`). */
export function createR2BlobPort(r2Bucket) {
  if (!r2Bucket) throw new Error("R2 bucket binding is required");
  return {
    backend: "cloudflare_r2",
    async put(key, data, sha256 = "") {
      const norm = validateBlobKey(key);
      const bytes = toUint8Array(data);
      await r2Bucket.put(norm, bytes, {
        customMetadata: sha256 ? { sha256 } : undefined,
      });
      return { key: norm, sha256, size_bytes: bytes.byteLength };
    },
    async get(key) {
      const norm = validateBlobKey(key);
      const obj = await r2Bucket.get(norm);
      if (!obj) return null;
      return new Uint8Array(await obj.arrayBuffer());
    },
    async getRange(key, offset, length) {
      const norm = validateBlobKey(key);
      if (length === 0) return new Uint8Array(0);
      const obj = await r2Bucket.get(norm, { range: { offset, length } });
      if (!obj) return null;
      const bytes = new Uint8Array(await obj.arrayBuffer());
      if (bytes.byteLength === length) return bytes;
      return sliceByteRange(bytes, offset, length);
    },
    async head(key) {
      const norm = validateBlobKey(key);
      const obj = await r2Bucket.head(norm);
      if (!obj) return null;
      return {
        key: norm,
        sha256: obj.customMetadata?.sha256 || obj.etag || "",
        size_bytes: Number(obj.size ?? 0),
      };
    },
    async delete(key) {
      const norm = validateBlobKey(key);
      await r2Bucket.delete(norm);
      return true;
    },
  };
}

/**
 * Universal S3-compatible SigV4 `BlobPort` (AWS S3, Cloudflare R2 S3 API, Aliyun OSS, MinIO).
 */
export function createS3BlobPort({
  endpoint,
  bucket,
  region = "auto",
  accessKeyId,
  secretAccessKey,
  sessionToken = null,
  prefix = null,
  pathStyle = true,
  httpPort = null,
  fetchImpl = globalThis.fetch,
}) {
  const parsedEndpoint = new URL(String(endpoint).replace(/\/+$/, ""));
  const basePath = parsedEndpoint.pathname.replace(/\/+$/, "");

  function resolveTarget(key) {
    const norm = validateBlobKey(key);
    const fullKey = prefix ? `${validateBlobKey(prefix)}/${norm}` : norm;
    const encKey = awsUriEncode(fullKey, false);
    if (pathStyle) {
      const encBucket = awsUriEncode(bucket, true);
      const canonicalUri = `${basePath}/${encBucket}/${encKey}`;
      return {
        norm,
        host: parsedEndpoint.host,
        canonicalUri,
        url: `${parsedEndpoint.protocol}//${parsedEndpoint.host}${canonicalUri}`,
      };
    }
    const host = `${bucket}.${parsedEndpoint.host}`;
    const canonicalUri = `${basePath}/${encKey}`;
    return {
      norm,
      host,
      canonicalUri,
      url: `${parsedEndpoint.protocol}//${host}${canonicalUri}`,
    };
  }

  async function exec(method, key, bodyBytes = null, extraHeaders = {}) {
    const { norm, host, canonicalUri, url } = resolveTarget(key);
    const payloadSha256 =
      bodyBytes && bodyBytes.byteLength > 0 ? await sha256Hex(bodyBytes) : EMPTY_PAYLOAD_SHA256;
    const { amzDate, dateStamp } = formatAmzDatetime(new Date());
    const headers = await signAwsSigV4({
      method,
      host,
      canonicalUri,
      extraHeaders,
      payloadSha256,
      region,
      service: "s3",
      accessKeyId,
      secretAccessKey,
      sessionToken,
      amzDate,
      dateStamp,
    });
    const reqSpec = { url, method, headers, body: bodyBytes };
    if (httpPort) {
      // httpPort returns text; for binary/raw S3 responses use fetchImpl directly with timeout
    }
    const resp = await fetchImpl(reqSpec.url, {
      method: reqSpec.method,
      headers: reqSpec.headers,
      body: bodyBytes ?? undefined,
    });
    return { norm, resp };
  }

  return {
    backend: "s3_sigv4",
    async put(key, data, sha256 = "") {
      const bytes = toUint8Array(data);
      const { norm, resp } = await exec("PUT", key, bytes, {
        "content-type": "application/octet-stream",
      });
      if (!resp.ok) {
        const text = await resp.text().catch(() => "");
        throw new Error(`S3 PUT '${norm}' failed (${resp.status}): ${text}`);
      }
      return { key: norm, sha256, size_bytes: bytes.byteLength };
    },
    async get(key) {
      const { norm, resp } = await exec("GET", key, null);
      if (resp.status === 404) return null;
      if (!resp.ok) {
        const text = await resp.text().catch(() => "");
        throw new Error(`S3 GET '${norm}' failed (${resp.status}): ${text}`);
      }
      return new Uint8Array(await resp.arrayBuffer());
    },
    async getRange(key, offset, length) {
      if (length === 0) return new Uint8Array(0);
      const end = Number(offset) + Number(length) - 1;
      const rangeHeader = `bytes=${offset}-${end}`;
      const { norm, resp } = await exec("GET", key, null, { range: rangeHeader });
      if (resp.status === 404) return null;
      if (resp.status !== 206 && !resp.ok) {
        const text = await resp.text().catch(() => "");
        throw new Error(`S3 Range GET '${norm}' (${rangeHeader}) failed (${resp.status}): ${text}`);
      }
      const bytes = new Uint8Array(await resp.arrayBuffer());
      return resp.status === 206 ? bytes : sliceByteRange(bytes, offset, length);
    },
    async head(key) {
      const { norm, resp } = await exec("HEAD", key, null);
      if (resp.status === 404) return null;
      if (!resp.ok) {
        throw new Error(`S3 HEAD '${norm}' failed (${resp.status})`);
      }
      return {
        key: norm,
        sha256: (resp.headers.get("etag") || "").replaceAll('"', ""),
        size_bytes: Number(resp.headers.get("content-length") || 0),
      };
    },
    async delete(key) {
      const { norm, resp } = await exec("DELETE", key, null);
      if (resp.status === 404) return false;
      if (!resp.ok) {
        const text = await resp.text().catch(() => "");
        throw new Error(`S3 DELETE '${norm}' failed (${resp.status}): ${text}`);
      }
      return true;
    },
  };
}

/**
 * Vercel Blob REST API adapter (`BLOB_READ_WRITE_TOKEN`, zero `@vercel/blob` dependency needed).
 * Defaults to `access = "private"` (never exposes tenant EventLogs publicly) and supports
 * `OPENMA_VERCEL_BLOB_ACCESS=public` for legacy public stores.
 */
export function createVercelBlobPort({
  token,
  access = "private",
  apiBaseUrl = "https://vercel.com/api/blob",
  storeBaseUrl = null,
  fetchImpl = globalThis.fetch,
}) {
  if (!token) throw new Error("Vercel Blob BLOB_READ_WRITE_TOKEN is required");
  const apiRoot = String(apiBaseUrl).replace(/\/+$/, "");
  const normalizedAccess =
    String(access || "private").trim().toLowerCase() === "public" ? "public" : "private";
  const tokenMatch = /^vercel_blob_rw_([A-Za-z0-9]+)_/.exec(String(token).trim());
  const derivedStoreRoot = tokenMatch
    ? `https://${tokenMatch[1].toLowerCase()}.${normalizedAccess}.blob.vercel-storage.com`
    : null;
  const storeRoot = storeBaseUrl
    ? String(storeBaseUrl).replace(/\/+$/, "")
    : derivedStoreRoot;
  const urlCache = new Map();

  async function resolveBlobUrl(norm) {
    if (urlCache.has(norm)) return urlCache.get(norm);
    if (storeRoot) return `${storeRoot}/${awsUriEncode(norm, false)}`;
    const listUrl = `${apiRoot}?prefix=${encodeURIComponent(norm)}&limit=1`;
    const res = await fetchImpl(listUrl, {
      method: "GET",
      headers: {
        authorization: `Bearer ${token}`,
        "x-api-version": "13",
      },
    });
    if (!res.ok) return null;
    const json = await res.json();
    const match = (json?.blobs || []).find((b) => b.pathname === norm);
    if (!match?.url) return null;
    urlCache.set(norm, match.url);
    return match.url;
  }

  return {
    backend: "vercel_blob",
    async put(key, data, sha256 = "") {
      const norm = validateBlobKey(key);
      const bytes = toUint8Array(data);
      const putUrl = `${apiRoot}/?pathname=${encodeURIComponent(norm)}`;
      const res = await fetchImpl(putUrl, {
        method: "PUT",
        headers: {
          authorization: `Bearer ${token}`,
          "x-api-version": "13",
          "x-vercel-blob-access": normalizedAccess,
          "x-add-random-suffix": "0",
          "x-allow-overwrite": "1",
          "x-content-length": String(bytes.byteLength),
          "x-content-type": "application/octet-stream",
          "content-type": "application/octet-stream",
        },
        body: bytes,
      });
      if (!res.ok) {
        const text = await res.text().catch(() => "");
        throw new Error(`Vercel Blob PUT '${norm}' failed (${res.status}): ${text}`);
      }
      const meta = await res.json().catch(() => ({}));
      if (meta?.url) urlCache.set(norm, meta.url);
      return { key: norm, sha256, size_bytes: bytes.byteLength };
    },
    async get(key) {
      const norm = validateBlobKey(key);
      const targetUrl = await resolveBlobUrl(norm);
      if (!targetUrl) return null;
      const res = await fetchImpl(targetUrl, {
        method: "GET",
        headers: { authorization: `Bearer ${token}` },
      });
      if (res.status === 404) return null;
      if (!res.ok) {
        throw new Error(`Vercel Blob GET '${norm}' failed (${res.status})`);
      }
      return new Uint8Array(await res.arrayBuffer());
    },
    async getRange(key, offset, length) {
      const norm = validateBlobKey(key);
      if (length === 0) return new Uint8Array(0);
      const targetUrl = await resolveBlobUrl(norm);
      if (!targetUrl) return null;
      const end = Number(offset) + Number(length) - 1;
      const rangeHeader = `bytes=${offset}-${end}`;
      const res = await fetchImpl(targetUrl, {
        method: "GET",
        headers: {
          authorization: `Bearer ${token}`,
          range: rangeHeader,
        },
      });
      if (res.status === 404) return null;
      if (res.status !== 206 && !res.ok) {
        throw new Error(`Vercel Blob Range GET '${norm}' (${rangeHeader}) failed (${res.status})`);
      }
      const bytes = new Uint8Array(await res.arrayBuffer());
      return res.status === 206 ? bytes : sliceByteRange(bytes, offset, length);
    },
    async head(key) {
      const norm = validateBlobKey(key);
      const targetUrl = await resolveBlobUrl(norm);
      if (!targetUrl) return null;
      const res = await fetchImpl(targetUrl, {
        method: "HEAD",
        headers: { authorization: `Bearer ${token}` },
      });
      if (res.status === 404) return null;
      if (!res.ok) return null;
      return {
        key: norm,
        sha256: (res.headers.get("etag") || "").replaceAll('"', ""),
        size_bytes: Number(res.headers.get("content-length") || 0),
      };
    },
    async delete(key) {
      const norm = validateBlobKey(key);
      const targetUrl = await resolveBlobUrl(norm);
      if (!targetUrl) return false;
      const res = await fetchImpl(`${apiRoot}/delete`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "x-api-version": "13",
          "content-type": "application/json",
        },
        body: JSON.stringify({ urls: [targetUrl] }),
      });
      urlCache.delete(norm);
      return res.ok;
    },
  };
}

/**
 * Auto-resolves the active cloud `BlobPort` from runtime environment/bindings:
 * 1. Explicit `options.blobPort`
 * 2. Native Cloudflare R2 binding (`env.BLOBS`)
 * 3. S3 / Cloudflare R2 S3 API / Aliyun OSS SigV4 (`OPENMA_S3_BUCKET` + endpoint + keys)
 * 4. Vercel Blob REST API (`BLOB_READ_WRITE_TOKEN`)
 * 5. `null` (hot-SQL-only mode)
 */
export function resolveBlobPort(env = {}, options = {}) {
  if (options.blobPort) return options.blobPort;
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  if (env.BLOBS && typeof env.BLOBS.get === "function" && typeof env.BLOBS.put === "function") {
    return createR2BlobPort(env.BLOBS);
  }
  const s3Bucket = (env.OPENMA_S3_BUCKET || env.AWS_S3_BUCKET || env.BUCKET_NAME)?.trim();
  const s3Endpoint = (env.OPENMA_S3_ENDPOINT || env.AWS_ENDPOINT_URL_S3)?.trim();
  const s3Key = (env.OPENMA_S3_ACCESS_KEY_ID || env.AWS_ACCESS_KEY_ID)?.trim();
  const s3Secret = (env.OPENMA_S3_SECRET_ACCESS_KEY || env.AWS_SECRET_ACCESS_KEY)?.trim();
  if (s3Bucket && s3Endpoint && s3Key && s3Secret) {
    return createS3BlobPort({
      endpoint: s3Endpoint,
      bucket: s3Bucket,
      region: (env.OPENMA_S3_REGION || env.AWS_REGION || "auto").trim(),
      accessKeyId: s3Key,
      secretAccessKey: s3Secret,
      sessionToken: (env.OPENMA_S3_SESSION_TOKEN || env.AWS_SESSION_TOKEN)?.trim() || null,
      prefix: env.OPENMA_S3_PREFIX?.trim() || null,
      pathStyle: !["0", "false", "no"].includes(
        String(env.OPENMA_S3_PATH_STYLE ?? "true").trim().toLowerCase(),
      ),
      fetchImpl,
    });
  }
  const vercelToken = env.BLOB_READ_WRITE_TOKEN?.trim();
  if (vercelToken) {
    return createVercelBlobPort({
      token: vercelToken,
      access: env.OPENMA_VERCEL_BLOB_ACCESS?.trim() || "private",
      apiBaseUrl: env.OPENMA_VERCEL_BLOB_API_URL?.trim() || "https://vercel.com/api/blob",
      storeBaseUrl: env.OPENMA_VERCEL_BLOB_STORE_URL?.trim() || null,
      fetchImpl,
    });
  }
  return null;
}

// ---------------------------------------------------------------------------
// Zone-Map Manifest Codec & Tiered Read / Offload Orchestration
// ---------------------------------------------------------------------------

export function encodeColdSegmentJsonl(events, blobKey) {
  if (!Array.isArray(events) || events.length === 0) {
    throw new Error("cannot encode empty cold event segment");
  }
  const fromSeq = Number(events[0].thread_seq);
  let prevSeq = 0;
  let minTs = Number.POSITIVE_INFINITY;
  let maxTs = Number.NEGATIVE_INFINITY;
  const typeCounts = {};
  let jsonl = "";

  for (let i = 0; i < events.length; i += 1) {
    const ev = events[i];
    const seq = Number(ev.thread_seq);
    if (i > 0 && seq !== prevSeq + 1) {
      throw new Error("cold segment events must have strictly contiguous thread_seq");
    }
    prevSeq = seq;
    const ts = Number(ev.created_at_ms);
    if (ts < minTs) minTs = ts;
    if (ts > maxTs) maxTs = ts;
    typeCounts[ev.event_type] = (typeCounts[ev.event_type] || 0) + 1;
    jsonl += `${JSON.stringify(ev)}\n`;
  }

  const bytes = TEXT_ENCODER.encode(jsonl);
  const digest = fnv128Hex(bytes);
  return {
    bytes,
    descriptor: {
      from_seq: fromSeq,
      to_seq: prevSeq,
      event_count: events.length,
      min_created_at_ms: minTs,
      max_created_at_ms: maxTs,
      blob_key: blobKey,
      digest_fnv128: digest,
      size_bytes: bytes.byteLength,
      type_counts: typeCounts,
      encoding: "jsonl",
      uncompressed_size_bytes: bytes.byteLength,
    },
  };
}

/**
 * Encodes an official RFC 8878 Zstd Seekable Format trailing Skippable Seek Table Frame
 * (`0x184D2A5E`, `Checksum_Flag = 0`, 8 bytes/frame + 9-byte footer `0x8F92EAB1`).
 * Byte-for-byte identical to Ring 1 Rust `build_seekable_zstd_table_frame`.
 */
export function buildSeekableZstdTableFrame(entries) {
  const numFrames = entries.length;
  const frameSize = numFrames * 8 + 9;
  const buf = new ArrayBuffer(8 + frameSize);
  const view = new DataView(buf);
  view.setUint32(0, ZSTD_SEEKABLE_SKIPPABLE_MAGIC, true);
  view.setUint32(4, frameSize, true);
  let pos = 8;
  for (let i = 0; i < numFrames; i += 1) {
    view.setUint32(pos, entries[i].compressed_size, true);
    view.setUint32(pos + 4, entries[i].decompressed_size, true);
    pos += 8;
  }
  view.setUint32(pos, numFrames, true);
  view.setUint8(pos + 4, 0x00);
  view.setUint32(pos + 5, ZSTD_SEEKABLE_FOOTER_MAGIC, true);
  return new Uint8Array(buf);
}

/**
 * Parses and validates the trailing official Zstd Seekable Format Seek Table Frame.
 */
export function parseSeekableZstdFooter(archiveBytes) {
  const bytes = toUint8Array(archiveBytes);
  if (bytes.byteLength < 17) {
    throw new Error("seekable zstd archive too small for seek table footer");
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const footerStart = bytes.byteLength - 9;
  if (view.getUint32(footerStart + 5, true) !== ZSTD_SEEKABLE_FOOTER_MAGIC) {
    throw new Error("invalid zstd seekable footer magic");
  }
  const descriptor = view.getUint8(footerStart + 4);
  if ((descriptor & 0x7c) !== 0) {
    throw new Error("unsupported reserved bits in zstd seek table descriptor");
  }
  const entrySize = (descriptor & 0x80) !== 0 ? 12 : 8;
  const numFrames = view.getUint32(footerStart, true);
  const tablePayloadLen = numFrames * entrySize + 9;
  const totalSkippableLen = tablePayloadLen + 8;
  if (totalSkippableLen > bytes.byteLength) {
    throw new Error("zstd seek table frame exceeds archive length");
  }
  const tableStart = bytes.byteLength - totalSkippableLen;
  if (view.getUint32(tableStart, true) !== ZSTD_SEEKABLE_SKIPPABLE_MAGIC) {
    throw new Error("invalid zstd seekable skippable frame magic");
  }
  if (view.getUint32(tableStart + 4, true) !== tablePayloadLen) {
    throw new Error("zstd seek table skippable frame size mismatch");
  }
  const entries = [];
  let byteOffset = 0;
  let decompressedOffset = 0;
  let cursor = tableStart + 8;
  for (let i = 0; i < numFrames; i += 1) {
    const compressedSize = view.getUint32(cursor, true);
    const decompressedSize = view.getUint32(cursor + 4, true);
    entries.push({
      compressed_size: compressedSize,
      decompressed_size: decompressedSize,
      byte_offset: byteOffset,
      decompressed_offset: decompressedOffset,
    });
    byteOffset += compressedSize;
    decompressedOffset += decompressedSize;
    cursor += entrySize;
  }
  if (byteOffset !== tableStart) {
    throw new Error("zstd seek table compressed offsets do not match archive data section");
  }
  return entries;
}

/**
 * Wraps the pure Ring 1 Rust WASM Zstd codec (`zstd_compress_frame` / `zstd_decompress_frame`).
 * Executes identically on Cloudflare Workers, Deno, Browser, and Node.
 */
export function createWasmZstdCodec(dispatchWasm) {
  if (typeof dispatchWasm !== "function") {
    throw new Error("dispatchWasm function is required for WASM Zstd codec");
  }
  return {
    name: "openma_wasm_ruzstd",
    compressFrame(rawBytes) {
      const { parsed } = dispatchWasm({
        op: "zstd_compress_frame",
        data_b64: bytesToBase64(rawBytes),
      });
      if (!parsed?.ok) {
        throw new Error(parsed?.error || "WASM zstd_compress_frame failed");
      }
      return base64ToBytes(parsed.result.compressed_b64);
    },
    decompressFrame(compressedBytes) {
      const { parsed } = dispatchWasm({
        op: "zstd_decompress_frame",
        compressed_b64: bytesToBase64(compressedBytes),
      });
      if (!parsed?.ok) {
        throw new Error(parsed?.error || "WASM zstd_decompress_frame failed");
      }
      return base64ToBytes(parsed.result.data_b64);
    },
  };
}

let cachedNodeZstdCodec;
let defaultWasmZstdCodec = null;

/**
 * Registers the synchronous Ring 1 WASM Zstd dispatcher as a zero-async fallback for
 * inline `zst1:` payload decoding in synchronous row parsers (`parseEventRow`).
 */
export function registerDefaultWasmDispatcher(dispatchWasm) {
  if (typeof dispatchWasm === "function") {
    defaultWasmZstdCodec = createWasmZstdCodec(dispatchWasm);
  }
}

export function isInlinePayloadZstdEnabled(env = globalThis.process?.env || {}) {
  const raw = env?.OPENMA_INLINE_PAYLOAD_ZSTD;
  if (raw === undefined || raw === null || String(raw).trim() === "") return true;
  return !["0", "false", "no", "off", "disabled"].includes(String(raw).trim().toLowerCase());
}

/**
 * Encodes an event payload for `session_events.payload_json` TEXT storage:
 * compresses to `zst1:<base64>` when enabled, `raw >= 256 B`, and strictly shorter than raw JSON.
 * Zero DDL migration; 100% backwards-compatible with plaintext JSON rows.
 */
export async function encodeStoredEventPayloadAsync(
  payload,
  { env = globalThis.process?.env || {}, dispatchWasm = null, zstdCodec = null, enabled = undefined } = {},
) {
  const raw = JSON.stringify(payload ?? {});
  const allow = enabled !== undefined ? Boolean(enabled) : isInlinePayloadZstdEnabled(env);
  if (!allow) return raw;
  const rawBytes = TEXT_ENCODER.encode(raw);
  if (rawBytes.byteLength < INLINE_ZSTD_MIN_BYTES) return raw;
  const codec = await resolveZstdCodec({ dispatchWasm, zstdCodec });
  if (!codec) return raw;
  const compressed = toUint8Array(codec.compressFrame(rawBytes));
  const encoded = `${INLINE_ZSTD_PAYLOAD_PREFIX}${bytesToBase64(compressed)}`;
  return encoded.length < raw.length ? encoded : raw;
}

/**
 * Synchronously decodes a `session_events.payload_json` TEXT cell (either inline `zst1:<base64>`
 * or legacy plaintext JSON) back into its original JS object.
 */
export function decodeStoredEventPayload(rawText, { dispatchWasm = null, zstdCodec = null } = {}) {
  if (rawText === null || rawText === undefined) return {};
  if (typeof rawText !== "string") return rawText;
  if (!rawText.startsWith(INLINE_ZSTD_PAYLOAD_PREFIX)) {
    return JSON.parse(rawText);
  }
  const codec =
    zstdCodec ||
    cachedNodeZstdCodec ||
    (typeof dispatchWasm === "function" ? createWasmZstdCodec(dispatchWasm) : defaultWasmZstdCodec);
  if (!codec) {
    throw new Error("cannot decode inline zst1 event payload: no Zstd codec warmed or registered");
  }
  const compressed = base64ToBytes(rawText.slice(INLINE_ZSTD_PAYLOAD_PREFIX.length));
  const rawBytes = toUint8Array(codec.decompressFrame(compressed));
  return JSON.parse(TEXT_DECODER.decode(rawBytes));
}

/**
 * Resolves the active RFC 8878 Zstd codec:
 * 1. Explicit `zstdCodec` override
 * 2. Native Node `node:zlib` (`zstdCompressSync`/`zstdDecompressSync` on Node 22.15+/24/26, Vercel)
 * 3. Ring 1 Rust WASM (`openma_wasm.wasm`, Cloudflare Workers / Browser / Edge)
 */
export async function resolveZstdCodec({ dispatchWasm = null, zstdCodec = null } = {}) {
  if (zstdCodec) return zstdCodec;
  if (cachedNodeZstdCodec === undefined) {
    cachedNodeZstdCodec = null;
    if (globalThis.process?.versions?.node) {
      try {
        // Dynamic specifier keeps edge bundlers (Wrangler/esbuild) from statically resolving node:zlib.
        const modName = `node:${"zlib"}`;
        const zlib = await import(/* @vite-ignore */ modName);
        if (
          typeof zlib.zstdCompressSync === "function" &&
          typeof zlib.zstdDecompressSync === "function"
        ) {
          cachedNodeZstdCodec = {
            name: "node_zlib",
            compressFrame(rawBytes) {
              const out = zlib.zstdCompressSync(toUint8Array(rawBytes));
              return new Uint8Array(out.buffer, out.byteOffset, out.byteLength);
            },
            decompressFrame(compressedBytes) {
              const out = zlib.zstdDecompressSync(toUint8Array(compressedBytes));
              return new Uint8Array(out.buffer, out.byteOffset, out.byteLength);
            },
          };
        }
      } catch {
        cachedNodeZstdCodec = null;
      }
    }
  }
  if (cachedNodeZstdCodec) return cachedNodeZstdCodec;
  if (typeof dispatchWasm === "function") {
    return createWasmZstdCodec(dispatchWasm);
  }
  return null;
}

/**
 * Plans minimal coalesced HTTP `Range` spans over a Seekable Zstd segment using per-frame
 * sequence bounds and `type_counts` Zone Maps.
 */
export function planSegmentFrameRanges(seg, afterSeq = 0, typeSet = null) {
  const spans = [];
  let skippedFrames = 0;
  const frames = Array.isArray(seg?.frames) ? seg.frames : [];
  for (const frame of frames) {
    if (Number(frame.to_seq) <= afterSeq || !segmentMatchesTypeFilter(frame, typeSet)) {
      skippedFrames += 1;
      continue;
    }
    const byteOffset = Number(frame.byte_offset);
    const compressedSize = Number(frame.compressed_size);
    const last = spans[spans.length - 1];
    if (last && last.byte_offset + last.byte_len === byteOffset) {
      last.byte_len += compressedSize;
      last.frames.push(frame);
      continue;
    }
    spans.push({
      byte_offset: byteOffset,
      byte_len: compressedSize,
      frames: [frame],
    });
  }
  return { spans, skippedFrames };
}

/**
 * Encodes contiguous events into an official RFC 8878 Seekable Zstd archive (`.jsonl.zst`)
 * with frame-level Parquet-style Zone Maps & trailing Skippable Seek Table Frame.
 */
export function encodeColdSegmentSeekableZstd(
  events,
  blobKey,
  {
    zstdCodec,
    targetFrameBytes = DEFAULT_SEEKABLE_FRAME_TARGET_BYTES,
    maxEventsPerFrame = DEFAULT_SEEKABLE_FRAME_MAX_EVENTS,
  },
) {
  if (!Array.isArray(events) || events.length === 0) {
    throw new Error("cannot encode empty cold event segment");
  }
  if (!zstdCodec || typeof zstdCodec.compressFrame !== "function") {
    throw new Error("zstdCodec is required for seekable_zstd encoding");
  }
  const targetBytes = Math.max(1, Number(targetFrameBytes) || DEFAULT_SEEKABLE_FRAME_TARGET_BYTES);
  const maxEvents = Math.max(1, Number(maxEventsPerFrame) || DEFAULT_SEEKABLE_FRAME_MAX_EVENTS);

  const fromSeq = Number(events[0].thread_seq);
  let prevSeq = 0;
  let minTs = Number.POSITIVE_INFINITY;
  let maxTs = Number.NEGATIVE_INFINITY;
  const segTypeCounts = {};
  let totalUncompressed = 0;

  const chunks = [];
  let archiveOffset = 0;
  const seekEntries = [];
  const frames = [];

  let frameJsonl = "";
  let frameFromSeq = fromSeq;
  let frameToSeq = fromSeq;
  let frameEventCount = 0;
  let frameTypeCounts = {};

  function flushFrame() {
    if (frameEventCount === 0) return;
    const raw = TEXT_ENCODER.encode(frameJsonl);
    const compressed = toUint8Array(zstdCodec.compressFrame(raw));
    const byteOffset = archiveOffset;
    const compressedDigest = fnv128Hex(compressed);
    chunks.push(compressed);
    archiveOffset += compressed.byteLength;
    seekEntries.push({
      compressed_size: compressed.byteLength,
      decompressed_size: raw.byteLength,
    });
    frames.push({
      frame_index: frames.length,
      from_seq: frameFromSeq,
      to_seq: frameToSeq,
      event_count: frameEventCount,
      byte_offset: byteOffset,
      compressed_size: compressed.byteLength,
      decompressed_size: raw.byteLength,
      compressed_digest_fnv128: compressedDigest,
      type_counts: frameTypeCounts,
    });
    totalUncompressed += raw.byteLength;
    frameJsonl = "";
    frameEventCount = 0;
    frameTypeCounts = {};
  }

  for (let i = 0; i < events.length; i += 1) {
    const ev = events[i];
    const seq = Number(ev.thread_seq);
    if (i > 0 && seq !== prevSeq + 1) {
      throw new Error("cold segment events must have strictly contiguous thread_seq");
    }
    prevSeq = seq;
    const ts = Number(ev.created_at_ms);
    if (ts < minTs) minTs = ts;
    if (ts > maxTs) maxTs = ts;
    segTypeCounts[ev.event_type] = (segTypeCounts[ev.event_type] || 0) + 1;

    const line = `${JSON.stringify(ev)}\n`;
    if (
      frameEventCount > 0 &&
      (frameJsonl.length + line.length > targetBytes || frameEventCount >= maxEvents)
    ) {
      flushFrame();
      frameFromSeq = seq;
    }
    if (frameEventCount === 0) frameFromSeq = seq;
    frameToSeq = seq;
    frameEventCount += 1;
    frameTypeCounts[ev.event_type] = (frameTypeCounts[ev.event_type] || 0) + 1;
    frameJsonl += line;
  }
  flushFrame();

  const seekTable = buildSeekableZstdTableFrame(seekEntries);
  chunks.push(seekTable);
  archiveOffset += seekTable.byteLength;

  const archive = new Uint8Array(archiveOffset);
  let pos = 0;
  for (const ch of chunks) {
    archive.set(ch, pos);
    pos += ch.byteLength;
  }

  const digest = fnv128Hex(archive);
  return {
    bytes: archive,
    descriptor: {
      from_seq: fromSeq,
      to_seq: prevSeq,
      event_count: events.length,
      min_created_at_ms: minTs,
      max_created_at_ms: maxTs,
      blob_key: blobKey,
      digest_fnv128: digest,
      size_bytes: archive.byteLength,
      type_counts: segTypeCounts,
      encoding: "seekable_zstd",
      uncompressed_size_bytes: totalUncompressed,
      frames,
    },
  };
}

/**
 * Verifies one Seekable Zstd frame's compressed FNV-128 digest, decompresses it, and parses JSONL.
 */
export function decodeZstdFrameJsonl(
  frameBytes,
  { zstdCodec, expectedCompressedDigest = null },
) {
  const rawFrame = toUint8Array(frameBytes);
  if (expectedCompressedDigest) {
    const actual = fnv128Hex(rawFrame);
    if (actual !== expectedCompressedDigest) {
      throw new Error(
        `cold zstd frame integrity digest mismatch (expected ${expectedCompressedDigest}, got ${actual})`,
      );
    }
  }
  const decompressed = toUint8Array(zstdCodec.decompressFrame(rawFrame));
  return decodeColdSegmentJsonl(decompressed, null);
}

export function decodeColdSegmentJsonl(bytes, expectedDigest = null) {
  const raw = toUint8Array(bytes);
  if (expectedDigest) {
    const actual = fnv128Hex(raw);
    if (actual !== expectedDigest) {
      throw new Error(`cold segment integrity digest mismatch (expected ${expectedDigest}, got ${actual})`);
    }
  }
  const text = TEXT_DECODER.decode(raw);
  const events = [];
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    events.push(JSON.parse(trimmed));
  }
  return events;
}

function segmentMatchesTypeFilter(seg, typeSet) {
  if (!typeSet || typeSet.size === 0) return true;
  const counts = seg.type_counts || {};
  for (const t of typeSet) {
    if (Number(counts[t] || 0) > 0) return true;
  }
  return false;
}

/**
 * Reads archived cold events for one thread using Parquet-style segment & frame Zone-Map pruning:
 * - **0 blob reads** when `archived_seq === 0 || afterSeq >= archived_seq`
 * - **O(1) HTTP `Range` frame reads** for `seekable_zstd` segments (`.jsonl.zst`), skipping
 *   non-matching frames without downloading or decompressing the rest of the segment
 * - Transparent backwards compatibility with legacy uncompressed `.jsonl` segments.
 */
export async function readColdThreadEvents({
  blobPort,
  head,
  afterSeq = 0,
  typeSet = null,
  dispatchWasm = null,
  zstdCodec = null,
}) {
  const archivedSeq = Number(head?.archived_seq ?? 0);
  const manifestKey = head?.archive_manifest_key || null;
  if (!blobPort || archivedSeq === 0 || afterSeq >= archivedSeq || !manifestKey) {
    return {
      events: [],
      coldSegmentsFetched: 0,
      skippedSegmentsByZoneMap: 0,
      coldFramesFetched: 0,
      skippedFramesByZoneMap: 0,
      coldBytesFetched: 0,
    };
  }
  let manifest = getCachedManifest(blobPort, manifestKey);
  if (!manifest) {
    const manifestBytes = await blobPort.get(manifestKey);
    if (!manifestBytes) {
      throw new Error(`missing archive manifest '${manifestKey}'`);
    }
    manifest = JSON.parse(TEXT_DECODER.decode(manifestBytes));
    putCachedManifest(blobPort, manifestKey, manifest);
  }
  const segments = Array.isArray(manifest.segments) ? manifest.segments : [];
  const eventsBySeq = new Map();
  let coldSegmentsFetched = 0;
  let skippedSegmentsByZoneMap = 0;
  let coldFramesFetched = 0;
  let skippedFramesByZoneMap = 0;
  let coldBytesFetched = 0;
  let resolvedCodec = null;
  const jobs = [];

  for (const seg of segments) {
    if (Number(seg.to_seq) <= afterSeq || !segmentMatchesTypeFilter(seg, typeSet)) {
      skippedSegmentsByZoneMap += 1;
      continue;
    }

    if (seg.encoding === "seekable_zstd") {
      if (!resolvedCodec) {
        resolvedCodec = await resolveZstdCodec({ dispatchWasm, zstdCodec });
      }
      if (!resolvedCodec) {
        throw new Error(
          `cannot decode seekable_zstd segment '${seg.blob_key}': no Zstd codec (Node zlib or dispatchWasm) available`,
        );
      }
      if (Array.isArray(seg.frames) && seg.frames.length > 0) {
        const { spans, skippedFrames } = planSegmentFrameRanges(seg, afterSeq, typeSet);
        skippedFramesByZoneMap += skippedFrames;
        if (spans.length === 0) continue;
        coldSegmentsFetched += 1;
        for (const span of spans) {
          jobs.push({ kind: "seekable_span", seg, span });
        }
        continue;
      }
      coldSegmentsFetched += 1;
      jobs.push({ kind: "seekable_whole", seg });
      continue;
    }

    coldSegmentsFetched += 1;
    jobs.push({ kind: "legacy_jsonl", seg });
  }

  // Execute all planned Range GETs / legacy segment GETs concurrently (bounded to 4 in-flight)
  const jobOutputs = await mapWithConcurrency(jobs, MAX_CLOUD_PARALLEL_OSS_OPS, async (job) => {
    const { seg } = job;
    if (job.kind === "seekable_span") {
      const { span } = job;
      let spanBytes;
      if (typeof blobPort.getRange === "function") {
        spanBytes = await blobPort.getRange(seg.blob_key, span.byte_offset, span.byte_len);
      } else {
        const full = await blobPort.get(seg.blob_key);
        spanBytes = full ? sliceByteRange(full, span.byte_offset, span.byte_len) : null;
      }
      if (!spanBytes) {
        throw new Error(`missing cold segment '${seg.blob_key}'`);
      }
      if (spanBytes.byteLength !== span.byte_len) {
        throw new Error(
          `short range read for '${seg.blob_key}': expected ${span.byte_len} bytes, got ${spanBytes.byteLength}`,
        );
      }
      const decodedList = [];
      for (const frame of span.frames) {
        const relStart = Number(frame.byte_offset) - span.byte_offset;
        const relEnd = relStart + Number(frame.compressed_size);
        const slice = spanBytes.subarray(relStart, relEnd);
        const decoded = decodeZstdFrameJsonl(slice, {
          zstdCodec: resolvedCodec,
          expectedCompressedDigest: frame.compressed_digest_fnv128 || null,
        });
        for (const ev of decoded) decodedList.push(ev);
      }
      return { events: decodedList, frames: span.frames.length, bytes: spanBytes.byteLength };
    }

    const segBytes = await blobPort.get(seg.blob_key);
    if (!segBytes) {
      throw new Error(`missing cold segment '${seg.blob_key}'`);
    }
    if (job.kind === "seekable_whole") {
      if (seg.digest_fnv128) {
        const actual = fnv128Hex(segBytes);
        if (actual !== seg.digest_fnv128) {
          throw new Error(
            `cold segment integrity digest mismatch (expected ${seg.digest_fnv128}, got ${actual})`,
          );
        }
      }
      const decompressed = toUint8Array(resolvedCodec.decompressFrame(segBytes));
      return { events: decodeColdSegmentJsonl(decompressed, null), frames: 0, bytes: segBytes.byteLength };
    }
    return {
      events: decodeColdSegmentJsonl(segBytes, seg.digest_fnv128 || null),
      frames: 0,
      bytes: segBytes.byteLength,
    };
  });

  for (const out of jobOutputs) {
    coldFramesFetched += out.frames;
    coldBytesFetched += out.bytes;
    for (const ev of out.events) {
      if (
        Number(ev.thread_seq) > afterSeq &&
        (!typeSet || typeSet.size === 0 || typeSet.has(ev.event_type))
      ) {
        eventsBySeq.set(Number(ev.thread_seq), ev);
      }
    }
  }
  const events = [...eventsBySeq.values()].sort((a, b) => Number(a.thread_seq) - Number(b.thread_seq));
  return {
    events,
    coldSegmentsFetched,
    skippedSegmentsByZoneMap,
    coldFramesFetched,
    skippedFramesByZoneMap,
    coldBytesFetched,
  };
}

/**
 * Executes upload-before-CAS-before-GC cold offloading (`INV-S14`) on any cloud shell (PG or D1):
 * - `mode === "active"`: uploads `(archived_seq, base_seq]` while keeping active window 100% hot
 * - `mode === "freeze"`: uploads `(archived_seq, applied_seq]` on quiescent idle thread -> 0 hot rows!
 * - Encodes as RFC 8878 Seekable Zstd (`.jsonl.zst`) whenever a Zstd codec (`node:zlib` or
 *   `openma_wasm.wasm`) is available, gracefully falling back to `.jsonl` otherwise.
 */
export async function offloadThreadEvents({
  blobPort,
  head,
  loadHotEvents,
  commitArchiveWatermark,
  gcArchivedEvents,
  commitArchiveAndGc = null,
  mode = "active",
  nowMs = Date.now(),
  dispatchWasm = null,
  zstdCodec = null,
  encoding = "auto",
  frameTargetBytes = DEFAULT_SEEKABLE_FRAME_TARGET_BYTES,
  frameMaxEvents = DEFAULT_SEEKABLE_FRAME_MAX_EVENTS,
}) {
  if (!blobPort) {
    throw new Error("no cloud BlobPort configured (bind R2 BLOBS, S3 SigV4, or BLOB_READ_WRITE_TOKEN)");
  }
  const isFreeze = mode === "freeze" || mode === "dormant" || mode === "dormant_freeze";
  const appliedSeq = Number(head.applied_seq ?? 0);
  const settledSeq = Number(head.settled_seq ?? 0);
  const callsSettledSeq = Number(head.calls_settled_seq ?? 0);
  const baseSeq = Number(head.base_seq ?? 0);
  const archivedSeq = Number(head.archived_seq ?? 0);
  const openCalls = Number(head.open_calls_count ?? 0);

  let noopReason = null;
  let hardError = null;

  const port = {
    async execute(effect) {
      try {
        switch (effect.kind) {
        case "PrepareOffloadArtifact": {
          if (openCalls > 0) {
            noopReason = "open_calls_active";
            return { kind: "PrepareOffloadArtifactRejected", error: "OpenCallsActive" };
          }
          let targetSeq = 0;
          if (isFreeze) {
            if (head.phase !== "idle" || settledSeq !== appliedSeq || callsSettledSeq !== appliedSeq) {
              noopReason = "thread_not_quiescent";
              return { kind: "PrepareOffloadArtifactRejected", error: "NotQuiescent" };
            }
            targetSeq = appliedSeq;
          } else {
            targetSeq = Math.min(baseSeq, settledSeq, callsSettledSeq);
          }
          if (targetSeq <= archivedSeq) {
            noopReason = "nothing_to_offload";
            return { kind: "PrepareOffloadArtifactRejected", error: "NothingToOffload" };
          }

          const hotAll = await loadHotEvents(archivedSeq);
          const slice = hotAll.filter(
            (ev) => Number(ev.thread_seq) > archivedSeq && Number(ev.thread_seq) <= targetSeq,
          );
          if (slice.length === 0) {
            noopReason = "no_hot_rows_in_range";
            return { kind: "PrepareOffloadArtifactRejected", error: "NothingToOffload" };
          }
          const fromSeq = Number(slice[0].thread_seq);
          const toSeq = Number(slice[slice.length - 1].thread_seq);
          if (fromSeq !== archivedSeq + 1 || toSeq !== targetSeq) {
            hardError = new Error(
              `non-contiguous hot event range [${fromSeq}..=${toSeq}] for expected (${archivedSeq}..=${targetSeq}]`,
            );
            return { kind: "Ambiguous" };
          }

          const codec =
            encoding === "jsonl" ? null : await resolveZstdCodec({ dispatchWasm, zstdCodec });
          const resolvedEncoding = codec ? "seekable_zstd" : "jsonl";
          const segKey = coldSegmentBlobKey(
            head.workspace_id,
            head.session_id,
            head.thread_id,
            fromSeq,
            toSeq,
            resolvedEncoding,
          );
          const { bytes: segBytes, descriptor: segDesc } =
            resolvedEncoding === "seekable_zstd"
              ? encodeColdSegmentSeekableZstd(slice, segKey, {
                  zstdCodec: codec,
                  targetFrameBytes: frameTargetBytes,
                  maxEventsPerFrame: frameMaxEvents,
                })
              : encodeColdSegmentJsonl(slice, segKey);

          let manifest = {
            version: COLD_ARCHIVE_SCHEMA_VERSION,
            workspace_id: head.workspace_id,
            session_id: head.session_id,
            thread_id: head.thread_id,
            archived_seq: 0,
            updated_at_ms: nowMs,
            segments: [],
          };
          if (head.archive_manifest_key) {
            const cachedPrev = getCachedManifest(blobPort, head.archive_manifest_key);
            if (cachedPrev) {
              manifest = {
                ...cachedPrev,
                segments: [...(cachedPrev.segments || [])],
              };
            } else {
              const prevBytes = await blobPort.get(head.archive_manifest_key);
              if (prevBytes) {
                const parsed = JSON.parse(TEXT_DECODER.decode(prevBytes));
                putCachedManifest(blobPort, head.archive_manifest_key, parsed);
                manifest = {
                  ...parsed,
                  segments: [...(parsed.segments || [])],
                };
              }
            }
          }
          manifest.segments.push(segDesc);
          manifest.archived_seq = toSeq;
          manifest.updated_at_ms = nowMs;

          const manifestKey = archiveManifestBlobKey(
            head.workspace_id,
            head.session_id,
            head.thread_id,
            targetSeq,
          );
          const manifestBytes = TEXT_ENCODER.encode(JSON.stringify(manifest));

          return {
            kind: "PrepareOffloadArtifactOk",
            value: {
              fromSeq,
              toSeq,
              targetSeq,
              sliceLen: slice.length,
              codecName: codec?.name || "plain_jsonl",
              resolvedEncoding,
              segKey,
              segBytes,
              segDesc,
              manifestKey,
              manifestBytes,
              manifest,
            },
          };
        }

        // Executed concurrently via ILVM `quorum(2 of 2)` BEFORE SQL CAS (INV-S14 / INV-S18)!
        case "PutColdArtifact": {
          const { slot, art } = effect;
          if (slot === "ColdSegment") {
            await blobPort.put(art.segKey, art.segBytes, art.segDesc.digest_fnv128);
          } else {
            await blobPort.put(art.manifestKey, art.manifestBytes, fnv128Hex(art.manifestBytes));
            putCachedManifest(blobPort, art.manifestKey, art.manifest);
          }
          return { kind: "PutColdArtifactOk" };
        }

        case "CommitArchiveAndGc": {
          const art = effect.art;
          let nextHead;
          let gcDeletedRows;
          if (typeof commitArchiveAndGc === "function") {
            const res = await commitArchiveAndGc(
              archivedSeq,
              art.targetSeq,
              art.manifestKey,
              isFreeze,
              nowMs,
            );
            nextHead = res.head;
            gcDeletedRows = Number(res.gc_deleted_rows ?? 0);
          } else {
            nextHead = await commitArchiveWatermark(
              archivedSeq,
              art.targetSeq,
              art.manifestKey,
              isFreeze,
              nowMs,
            );
            gcDeletedRows = await gcArchivedEvents();
          }
          return {
            kind: "CommitArchiveAndGcOk",
            value: {
              offloaded: true,
              operation: isFreeze ? "dormant_full_freeze" : "active_prefix_offload",
              backend: blobPort.backend,
              encoding: art.resolvedEncoding,
              codec: art.codecName,
              compressed_size_bytes: art.segDesc.size_bytes,
              uncompressed_size_bytes: art.segDesc.uncompressed_size_bytes ?? art.segDesc.size_bytes,
              frame_count: Array.isArray(art.segDesc.frames) ? art.segDesc.frames.length : 0,
              archived_from_seq: art.fromSeq,
              archived_to_seq: art.toSeq,
              archived_events: art.sliceLen,
              segment_blob_key: art.segKey,
              manifest_blob_key: art.manifestKey,
              gc_deleted_rows: gcDeletedRows,
              head: nextHead,
              ilvm_protocol: "cold_offload_pipeline_v1",
            },
          };
        }

        default:
          return { kind: "Ambiguous" };
        }
      } catch (err) {
        hardError ||= err;
        return { kind: "Ambiguous" };
      }
    },
  };

  const { machine, finished } = await driveColdOffloadAsync(
    initialColdOffloadMachine(),
    { kind: "StartRunOffload" },
    port,
    { policy: "FailFast", maxSteps: 16 },
  );

  if (hardError) {
    throw hardError;
  }
  if (machine.state.phase === "Noop") {
    return { offloaded: false, reason: noopReason || "nothing_to_offload", head };
  }
  if (machine.state.phase === "Completed" && machine.state.receipt) {
    return machine.state.receipt;
  }
  throw new Error(
    `ILVM cold_offload_pipeline_v1 ended in ${machine.state.phase} (${finished && !finished.ok ? finished.error : "needs_heal"})`,
  );
}

// ---------------------------------------------------------------------------
// Optional Northbound OSS-First Zstd Claim-Check (`BlobRef` Externalization & Hydration)
// ---------------------------------------------------------------------------

const CLAIM_CHECK_CONTROL_KEYS = [
  "call_id",
  "tool_use_id",
  "tool_name",
  "name",
  "is_error",
  "ok",
  "status",
  "epoch",
  "owner_id",
  "turn_id",
  "outcome_id",
  "iteration",
  "child_thread_id",
  "parent_thread_id",
  "thread_id",
];

/**
 * Resolves the optional Northbound OSS-First Claim-Check byte threshold from env (`OPENMA_CLAIM_CHECK_BYTES`).
 * Returns `null` when explicitly disabled (`0`/`false`/`off`), otherwise positive integer (default 8 KiB).
 */
export function resolveClaimCheckThreshold(env = {}, explicitThreshold = undefined) {
  if (explicitThreshold !== undefined) {
    if (explicitThreshold === null || explicitThreshold === false) return null;
    const n = Number(explicitThreshold);
    return Number.isFinite(n) && n > 0 ? Math.trunc(n) : null;
  }
  const raw = env?.OPENMA_CLAIM_CHECK_BYTES;
  if (raw === undefined || raw === null || String(raw).trim() === "") {
    return DEFAULT_OSS_FIRST_CLAIM_CHECK_BYTES;
  }
  const norm = String(raw).trim().toLowerCase();
  if (["0", "false", "no", "off", "disabled"].includes(norm)) return null;
  const parsed = Number(norm);
  return Number.isFinite(parsed) && parsed > 0 ? Math.trunc(parsed) : DEFAULT_OSS_FIRST_CLAIM_CHECK_BYTES;
}

/**
 * Returns `true` iff `eventType` is eligible for Claim-Check externalization.
 * Control-plane, compaction checkpoint, status, and outcome-verdict events ALWAYS stay inline.
 */
export function isClaimCheckEligibleEventType(eventType) {
  const t = String(eventType || "");
  if (
    t === "session.compaction" ||
    t.startsWith("session.status_") ||
    t.startsWith("session.thread_") ||
    t === "user.compact" ||
    t === "user.interrupt" ||
    t === "user.define_outcome" ||
    t.startsWith("span.")
  ) {
    return false;
  }
  return true;
}

export function claimCheckBlobKey(workspaceId, sessionId, threadId, digestHex, encoding = "zstd_json") {
  const ext = encoding === "zstd_json" ? "json.zst" : "json";
  return `payloads/${sanitizeKeyComponent(workspaceId)}/${sanitizeKeyComponent(sessionId)}/${sanitizeKeyComponent(threadId)}/${sanitizeKeyComponent(digestHex)}.${ext}`;
}

export function extractClaimCheckControlMeta(payload) {
  const out = {};
  if (payload && typeof payload === "object" && !Array.isArray(payload)) {
    for (const k of CLAIM_CHECK_CONTROL_KEYS) {
      if (Object.prototype.hasOwnProperty.call(payload, k) && payload[k] !== undefined) {
        out[k] = payload[k];
      }
    }
  }
  return out;
}

export function buildClaimCheckPreview(payload, maxChars = CLAIM_CHECK_PREVIEW_MAX_CHARS) {
  let raw = "";
  if (typeof payload?.text === "string") raw = payload.text;
  else if (typeof payload?.content?.text === "string") raw = payload.content.text;
  else if (typeof payload?.output === "string") raw = payload.output;
  else if (typeof payload?.result === "string") raw = payload.result;
  else raw = JSON.stringify(payload ?? {});
  const limit = Math.max(16, Number(maxChars) || CLAIM_CHECK_PREVIEW_MAX_CHARS);
  const chars = [...raw];
  if (chars.length <= limit) return raw;
  return `${chars.slice(0, Math.max(1, limit - 3)).join("")}...`;
}

/**
 * Optional Northbound OSS-First write-path Claim-Check:
 * When `blobPort` is configured and a data event payload exceeds `thresholdBytes`, compresses
 * the lossless JSON directly to OSS (`payloads/...json.zst`) BEFORE the Southbound SQL CAS
 * commit and replaces `ev.payload` with a compact envelope + `blob_ref` + preview + control meta.
 * Strictly NO-OP when `!blobPort` or `!thresholdBytes` (OSS optional).
 */
export async function externalizeEventPayloads({
  blobPort,
  workspaceId,
  sessionId,
  threadId,
  events,
  thresholdBytes = DEFAULT_OSS_FIRST_CLAIM_CHECK_BYTES,
  dispatchWasm = null,
  zstdCodec = null,
}) {
  if (!blobPort || !thresholdBytes || thresholdBytes <= 0 || !Array.isArray(events) || events.length === 0) {
    return { events, externalizedCount: 0 };
  }
  let codec = undefined;
  let externalizedCount = 0;
  const out = [];
  const uniqueUploads = new Map();

  for (const ev of events) {
    const eventType = ev?.event_type || ev?.type || "";
    const payload = ev?.payload ?? {};
    if (!isClaimCheckEligibleEventType(eventType) || payload?.blob_ref) {
      out.push(ev);
      continue;
    }
    const rawJson = JSON.stringify(payload);
    const rawBytes = TEXT_ENCODER.encode(rawJson);
    if (rawBytes.byteLength <= thresholdBytes) {
      out.push(ev);
      continue;
    }
    if (codec === undefined) {
      codec = await resolveZstdCodec({ dispatchWasm, zstdCodec });
    }
    const encoding = codec ? "zstd_json" : "json";
    const storedBytes = codec ? toUint8Array(codec.compressFrame(rawBytes)) : rawBytes;
    const digest = fnv128Hex(storedBytes);
    const key = claimCheckBlobKey(workspaceId, sessionId, threadId, digest, encoding);
    if (!uniqueUploads.has(key)) {
      uniqueUploads.set(key, { key, storedBytes, digest });
    }
    const blobRef = {
      key,
      sha256: digest,
      size_bytes: storedBytes.byteLength,
      preview: buildClaimCheckPreview(payload, CLAIM_CHECK_PREVIEW_MAX_CHARS),
      encoding,
      uncompressed_size_bytes: rawBytes.byteLength,
    };
    const compactPayload = {
      ...extractClaimCheckControlMeta(payload),
      externalized: true,
      blob_ref: blobRef,
    };
    out.push({ ...ev, payload: compactPayload });
    externalizedCount += 1;
  }

  if (uniqueUploads.size > 0) {
    await mapWithConcurrency(
      [...uniqueUploads.values()],
      MAX_CLOUD_PARALLEL_OSS_OPS,
      async ({ key, storedBytes, digest }) => {
        await blobPort.put(key, storedBytes, digest);
      },
    );
  }

  return { events: out, externalizedCount };
}

/**
 * Transparently hydrates Claim-Check `blob_ref` payloads back to their exact lossless JSON
 * values from OSS using deduplicated bounded parallel GETs (N blobs -> 1 RTT).
 */
export async function hydrateEventPayloads({
  blobPort,
  events,
  dispatchWasm = null,
  zstdCodec = null,
}) {
  if (!blobPort || !Array.isArray(events) || events.length === 0) {
    return { events, hydratedCount: 0 };
  }
  const uniqueRefs = new Map();
  let needsZstd = false;
  for (const ev of events) {
    const br = ev?.payload?.blob_ref;
    if (br && typeof br.key === "string") {
      if (!uniqueRefs.has(br.key)) uniqueRefs.set(br.key, br);
      if (br.encoding === "zstd_json") needsZstd = true;
    }
  }
  if (uniqueRefs.size === 0) {
    return { events, hydratedCount: 0 };
  }

  const codec = needsZstd ? await resolveZstdCodec({ dispatchWasm, zstdCodec }) : null;
  if (needsZstd && !codec) {
    throw new Error("cannot decode zstd_json claim-check blob: no Zstd codec available");
  }

  const fetchedEntries = await mapWithConcurrency(
    [...uniqueRefs.values()],
    MAX_CLOUD_PARALLEL_OSS_OPS,
    async (br) => {
      const bytes = await blobPort.get(br.key);
      if (!bytes) {
        throw new Error(`missing claim-check blob '${br.key}'`);
      }
      if (typeof br.sha256 === "string" && /^[0-9a-fA-F]{32}$/.test(br.sha256)) {
        const actual = fnv128Hex(bytes);
        if (actual !== br.sha256.toLowerCase()) {
          throw new Error(
            `claim-check blob integrity digest mismatch for '${br.key}' (expected ${br.sha256}, got ${actual})`,
          );
        }
      }
      const rawBytes =
        br.encoding === "zstd_json" ? toUint8Array(codec.decompressFrame(bytes)) : bytes;
      return [br.key, JSON.parse(TEXT_DECODER.decode(rawBytes))];
    },
  );
  const decodedByKey = new Map(fetchedEntries);

  let hydratedCount = 0;
  const out = events.map((ev) => {
    const br = ev?.payload?.blob_ref;
    if (!br || typeof br.key !== "string" || !decodedByKey.has(br.key)) {
      return ev;
    }
    hydratedCount += 1;
    return { ...ev, payload: decodedByKey.get(br.key) };
  });

  return { events: out, hydratedCount };
}
