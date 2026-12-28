/**
 * Open Managed Agents v2 — RFC 8878 Seekable Zstd, Inline `zst1:` Payload Codec,
 * Zone-Map Frame Range Planner & FNV-128 Digest (`deploy/shared/seekable-zstd.mjs`).
 *
 * Wire-compatible byte-for-byte with Ring 1 Rust `openma_core::pomdp::tiering`
 * across Node 20+ (Vercel Serverless) and Cloudflare Workers.
 */

const TEXT_ENCODER = new TextEncoder();
const TEXT_DECODER = new TextDecoder();

export const ZSTD_FRAME_MAGIC = 0xfd2fb528;
export const ZSTD_SEEKABLE_SKIPPABLE_MAGIC = 0x184d2a5e;
export const ZSTD_SEEKABLE_FOOTER_MAGIC = 0x8f92eab1;
export const DEFAULT_SEEKABLE_FRAME_TARGET_BYTES = 64 * 1024;
export const DEFAULT_SEEKABLE_FRAME_MAX_EVENTS = 64;
export const INLINE_ZSTD_PAYLOAD_PREFIX = "zst1:";
export const INLINE_ZSTD_MIN_BYTES = 256;

export function bytesToBase64(bytes) {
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

export function base64ToBytes(b64) {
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

export function toUint8Array(data) {
  if (data instanceof Uint8Array) return data;
  if (typeof data === "string") return TEXT_ENCODER.encode(data);
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data)) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  }
  throw new Error("BlobPort expects Uint8Array, ArrayBuffer, or string");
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

export function segmentMatchesTypeFilter(seg, typeSet) {
  if (!typeSet || typeSet.size === 0) return true;
  const counts = seg.type_counts || {};
  for (const t of typeSet) {
    if (Number(counts[t] || 0) > 0) return true;
  }
  return false;
}
