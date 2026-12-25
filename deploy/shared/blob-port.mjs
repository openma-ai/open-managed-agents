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

const TEXT_ENCODER = new TextEncoder();
const TEXT_DECODER = new TextDecoder();
const EMPTY_PAYLOAD_SHA256 =
  "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

export const COLD_ARCHIVE_SCHEMA_VERSION = 1;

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

export function coldSegmentBlobKey(workspaceId, sessionId, threadId, fromSeq, toSeq) {
  return `${threadArchivePrefix(workspaceId, sessionId, threadId)}/seg-${padSeq20(fromSeq)}-${padSeq20(toSeq)}.jsonl`;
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
    },
  };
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
 * Reads archived cold events for one thread using Parquet-style range & `type_counts` Zone-Map
 * pruning. Performs **0 blob reads** when `archived_seq === 0 || afterSeq >= archived_seq`.
 */
export async function readColdThreadEvents({ blobPort, head, afterSeq = 0, typeSet = null }) {
  const archivedSeq = Number(head?.archived_seq ?? 0);
  const manifestKey = head?.archive_manifest_key || null;
  if (!blobPort || archivedSeq === 0 || afterSeq >= archivedSeq || !manifestKey) {
    return { events: [], coldSegmentsFetched: 0, skippedSegmentsByZoneMap: 0 };
  }
  const manifestBytes = await blobPort.get(manifestKey);
  if (!manifestBytes) {
    throw new Error(`missing archive manifest '${manifestKey}'`);
  }
  const manifest = JSON.parse(TEXT_DECODER.decode(manifestBytes));
  const segments = Array.isArray(manifest.segments) ? manifest.segments : [];
  const events = [];
  let coldSegmentsFetched = 0;
  let skippedSegmentsByZoneMap = 0;

  for (const seg of segments) {
    if (Number(seg.to_seq) <= afterSeq || !segmentMatchesTypeFilter(seg, typeSet)) {
      skippedSegmentsByZoneMap += 1;
      continue;
    }
    const segBytes = await blobPort.get(seg.blob_key);
    if (!segBytes) {
      throw new Error(`missing cold segment '${seg.blob_key}'`);
    }
    coldSegmentsFetched += 1;
    const decoded = decodeColdSegmentJsonl(segBytes, seg.digest_fnv128 || null);
    for (const ev of decoded) {
      if (Number(ev.thread_seq) > afterSeq && (!typeSet || typeSet.size === 0 || typeSet.has(ev.event_type))) {
        events.push(ev);
      }
    }
  }
  return { events, coldSegmentsFetched, skippedSegmentsByZoneMap };
}

/**
 * Executes upload-before-CAS-before-GC cold offloading (`INV-S14`) on any cloud shell (PG or D1):
 * - `mode === "active"`: uploads `(archived_seq, base_seq]` while keeping active window 100% hot
 * - `mode === "freeze"`: uploads `(archived_seq, applied_seq]` on quiescent idle thread -> 0 hot rows!
 */
export async function offloadThreadEvents({
  blobPort,
  head,
  loadHotEvents,
  commitArchiveWatermark,
  gcArchivedEvents,
  mode = "active",
  nowMs = Date.now(),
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

  if (openCalls > 0) {
    return { offloaded: false, reason: "open_calls_active", head };
  }
  let targetSeq = 0;
  if (isFreeze) {
    if (head.phase !== "idle" || settledSeq !== appliedSeq || callsSettledSeq !== appliedSeq) {
      return { offloaded: false, reason: "thread_not_quiescent", head };
    }
    targetSeq = appliedSeq;
  } else {
    targetSeq = Math.min(baseSeq, settledSeq, callsSettledSeq);
  }
  if (targetSeq <= archivedSeq) {
    return { offloaded: false, reason: "nothing_to_offload", head };
  }

  const hotAll = await loadHotEvents(archivedSeq);
  const slice = hotAll.filter(
    (ev) => Number(ev.thread_seq) > archivedSeq && Number(ev.thread_seq) <= targetSeq,
  );
  if (slice.length === 0) {
    return { offloaded: false, reason: "no_hot_rows_in_range", head };
  }
  const fromSeq = Number(slice[0].thread_seq);
  const toSeq = Number(slice[slice.length - 1].thread_seq);
  if (fromSeq !== archivedSeq + 1 || toSeq !== targetSeq) {
    throw new Error(
      `non-contiguous hot event range [${fromSeq}..=${toSeq}] for expected (${archivedSeq}..=${targetSeq}]`,
    );
  }

  // Step 1: Upload immutable cold JSONL segment BEFORE SQL CAS (`archived_seq <= oss_uploaded_seq`)
  const segKey = coldSegmentBlobKey(
    head.workspace_id,
    head.session_id,
    head.thread_id,
    fromSeq,
    toSeq,
  );
  const { bytes: segBytes, descriptor: segDesc } = encodeColdSegmentJsonl(slice, segKey);
  await blobPort.put(segKey, segBytes, segDesc.digest_fnv128);

  // Step 2: Load prior manifest (if any), append segment, upload new immutable manifest snapshot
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
    const prevBytes = await blobPort.get(head.archive_manifest_key);
    if (prevBytes) {
      manifest = JSON.parse(TEXT_DECODER.decode(prevBytes));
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
  await blobPort.put(manifestKey, manifestBytes, fnv128Hex(manifestBytes));

  // Step 3: Atomic SQL CAS advancing `archived_seq` + `archive_manifest_key`
  const nextHead = await commitArchiveWatermark(
    archivedSeq,
    targetSeq,
    manifestKey,
    isFreeze,
    nowMs,
  );

  // Step 4: Physical hot-table GC (`thread_seq <= session_threads.archived_seq`)
  const gcDeletedRows = await gcArchivedEvents();

  return {
    offloaded: true,
    operation: isFreeze ? "dormant_full_freeze" : "active_prefix_offload",
    backend: blobPort.backend,
    archived_from_seq: fromSeq,
    archived_to_seq: toSeq,
    archived_events: slice.length,
    segment_blob_key: segKey,
    manifest_blob_key: manifestKey,
    gc_deleted_rows: gcDeletedRows,
    head: nextHead,
  };
}
