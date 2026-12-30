//! Pure Sans-I/O EventLog Cold Tiering, Zone-Map Manifest Codec & Lazy-Hydration Planner (Ring 1).
//!
//! Backed by `spec/protocols/kernel/event_log_tiering.ilvm` (`INV-S14`, `INV-L12`; `PROVED_UNBOUNDED`
//! via Z3 k-induction & untruncated cross-ring product compose):
//! - **Active Partial Offload**: uploads settled, compacted prefixes `[archived_seq+1 .. base_seq]`
//!   to immutable object storage and advances `session_threads.archived_seq <= base_seq`, keeping
//!   the active inference window `(base_seq, applied_seq]` 100% in hot SQL (**0 object reads**).
//! - **Dormant Full Cold Freeze**: when quiescent (`phase == "idle"`, `open_calls_count == 0`,
//!   `settled_seq == applied_seq`), uploads through `applied_seq` so physical GC leaves **0 hot SQL rows**.
//! - **Parquet-Style Zone Map Manifest**: tracks per-segment `[from_seq, to_seq]`, timestamps,
//!   byte size, FNV-128 integrity digest, and `type_counts` so filtered historical queries skip
//!   non-matching cold segments without downloading them.
//! - **100% Pure Sans-I/O**: `#![forbid(unsafe_code)]`, deterministic `BTreeMap`, `wasm32`-clean.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

use crate::generated::event_log_tiering_v1 as elt_fsm;
use crate::protocol::SessionEventRecord;

/// Current on-disk JSON manifest schema version for cold EventLog archive indices.
pub const COLD_ARCHIVE_SCHEMA_VERSION: u32 = 1;

/// Standard RFC 8878 Zstandard frame magic number (little-endian `28 B5 2F FD`).
pub const ZSTD_FRAME_MAGIC: u32 = 0xFD2F_B528;

/// Official Zstandard Seekable Format Skippable Frame magic (little-endian `5E 2A 4D 18`).
pub const ZSTD_SEEKABLE_SKIPPABLE_MAGIC: u32 = 0x184D_2A5E;

/// Official Zstandard Seekable Format 9-byte footer magic (little-endian `B1 EA 92 8F`).
pub const ZSTD_SEEKABLE_FOOTER_MAGIC: u32 = 0x8F92_EAB1;

/// Default target uncompressed byte size per independent Seekable Zstd frame (64 KiB).
pub const DEFAULT_SEEKABLE_FRAME_TARGET_BYTES: usize = 64 * 1024;

/// Default maximum events packed into a single Seekable Zstd frame before cutting a new frame.
pub const DEFAULT_SEEKABLE_FRAME_MAX_EVENTS: usize = 64;

/// Hard decompressed byte ceiling per decode call (64 MiB anti-zip-bomb safety guard).
pub const MAX_ZSTD_DECOMPRESSED_BYTES: usize = 64 * 1024 * 1024;

/// Self-describing wire prefix for inline Zstd-compressed `session_events.payload_json` TEXT rows.
/// Valid JSON values can never begin with `"zst1:"`, guaranteeing 100% zero-migration compatibility
/// across PostgreSQL, MySQL, SQLite, Cloudflare D1, and SessionDO SQLite.
pub const INLINE_ZSTD_PAYLOAD_PREFIX: &str = "zst1:";

/// Minimum UTF-8 JSON payload length before attempting inline Zstd compression (smaller payloads
/// rarely beat Zstd + base64 framing overhead and stay plaintext JSON).
pub const INLINE_ZSTD_MIN_BYTES: usize = 256;

/// Returns `true` iff the pure-Rust `cold-zstd` codec feature is compiled in.
pub const fn cold_zstd_enabled() -> bool {
    cfg!(feature = "cold-zstd")
}

/// Wire encoding of an immutable cold EventLog archive segment.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ColdSegmentEncoding {
    /// Legacy uncompressed newline-delimited JSON (`.jsonl`).
    #[default]
    Jsonl,
    /// RFC 8878 multi-frame Zstandard with official Seek Table Skippable Frame (`.jsonl.zst`).
    /// Compatible with standard `zstd -d` / `zstdcat` / `node:zlib` AND HTTP `Range` frame reads.
    SeekableZstd,
}

impl ColdSegmentEncoding {
    pub const fn file_extension(self) -> &'static str {
        match self {
            Self::Jsonl => "jsonl",
            Self::SeekableZstd => "jsonl.zst",
        }
    }
}

/// Frame-level Zone Map entry inside a Seekable Zstd segment enabling O(1) HTTP `Range` pruning.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ColdFrameDescriptor {
    pub frame_index: u32,
    pub from_seq: u64,
    pub to_seq: u64,
    pub event_count: u64,
    pub byte_offset: u64,
    pub compressed_size: u64,
    pub decompressed_size: u64,
    pub compressed_digest_fnv128: String,
    #[serde(default)]
    pub type_counts: BTreeMap<String, u64>,
}

impl ColdFrameDescriptor {
    pub const fn matches_seq_after(&self, after_seq: u64) -> bool {
        self.to_seq > after_seq
    }

    pub fn matches_type_filter(&self, filter_types: Option<&[String]>) -> bool {
        let Some(types) = filter_types else {
            return true;
        };
        if types.is_empty() {
            return true;
        }
        types
            .iter()
            .any(|t| self.type_counts.get(t).copied().unwrap_or(0) > 0)
    }
}

/// Parsed entry from the standard Zstd Seekable Format trailing Skippable Seek Table Frame.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SeekTableEntry {
    pub compressed_size: u32,
    pub decompressed_size: u32,
    pub byte_offset: u64,
    pub decompressed_offset: u64,
}

/// Coalesced byte-range span covering one or more contiguous matching Seekable Zstd frames.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ByteRangeFetch {
    pub byte_offset: u64,
    pub byte_len: u64,
    pub frames: Vec<ColdFrameDescriptor>,
}

/// Tiering operation mode checked against the formal `event_log_tiering_v1` protocol.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TieringOperation {
    /// Active session partial offload: strictly enforces `target_archived_seq <= base_seq`.
    ActivePrefixOffload,
    /// Quiescent idle session full freeze: advances `archived_seq == applied_seq` (0 hot SQL rows).
    DormantFullFreeze,
}

/// Parquet-style Zone Map descriptor for one immutable cold EventLog segment (`.jsonl` or `.jsonl.zst`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ColdSegmentDescriptor {
    pub from_seq: u64,
    pub to_seq: u64,
    pub event_count: u64,
    pub min_created_at_ms: i64,
    pub max_created_at_ms: i64,
    pub blob_key: String,
    pub digest_fnv128: String,
    pub size_bytes: u64,
    /// Zone Map histogram `{ event_type -> count }` for predicate pushdown without fetching blobs.
    #[serde(default)]
    pub type_counts: BTreeMap<String, u64>,
    /// Segment payload encoding (defaults to legacy `jsonl` for backwards compatibility).
    #[serde(default)]
    pub encoding: ColdSegmentEncoding,
    /// Total uncompressed JSONL byte length (equals `size_bytes` for legacy `jsonl`).
    #[serde(default)]
    pub uncompressed_size_bytes: u64,
    /// Frame-level Zone Map & byte offsets for `SeekableZstd` HTTP `Range` partial reads.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub frames: Vec<ColdFrameDescriptor>,
}

impl ColdSegmentDescriptor {
    /// Returns `true` iff this segment contains at least one event with `thread_seq > after_seq`.
    pub const fn matches_seq_after(&self, after_seq: u64) -> bool {
        self.to_seq > after_seq
    }

    /// Zone Map predicate pushdown: returns `true` iff `filter_types` is empty/None or intersects
    /// the event types recorded in this segment's `type_counts` summary.
    pub fn matches_type_filter(&self, filter_types: Option<&[String]>) -> bool {
        let Some(types) = filter_types else {
            return true;
        };
        if types.is_empty() {
            return true;
        }
        types
            .iter()
            .any(|t| self.type_counts.get(t).copied().unwrap_or(0) > 0)
    }
}

/// Immutable per-thread Zone-Map Manifest referenced by `session_threads.archive_manifest_key`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ThreadArchiveManifest {
    pub version: u32,
    pub workspace_id: String,
    pub session_id: String,
    pub thread_id: String,
    pub archived_seq: u64,
    pub updated_at_ms: i64,
    pub segments: Vec<ColdSegmentDescriptor>,
}

impl ThreadArchiveManifest {
    pub fn empty(
        workspace_id: impl Into<String>,
        session_id: impl Into<String>,
        thread_id: impl Into<String>,
        now_ms: i64,
    ) -> Self {
        Self {
            version: COLD_ARCHIVE_SCHEMA_VERSION,
            workspace_id: workspace_id.into(),
            session_id: session_id.into(),
            thread_id: thread_id.into(),
            archived_seq: 0,
            updated_at_ms: now_ms,
            segments: Vec::new(),
        }
    }

    /// Appends a contiguous non-overlapping cold segment and advances `archived_seq`.
    pub fn append_segment(
        &mut self,
        segment: ColdSegmentDescriptor,
        now_ms: i64,
    ) -> Result<(), &'static str> {
        if segment.event_count == 0 || segment.to_seq < segment.from_seq {
            return Err("cold segment must be non-empty with from_seq <= to_seq");
        }
        if segment.from_seq != self.archived_seq.saturating_add(1) {
            return Err("cold segment must start contiguously at archived_seq + 1");
        }
        self.archived_seq = segment.to_seq;
        self.updated_at_ms = now_ms;
        self.segments.push(segment);
        Ok(())
    }

    /// Verifies contiguous gap-free segment coverage `[1 .. archived_seq]`.
    pub fn validate(&self) -> Result<(), &'static str> {
        if self.version != COLD_ARCHIVE_SCHEMA_VERSION {
            return Err("unsupported archive manifest schema version");
        }
        let mut cursor = 0u64;
        for seg in &self.segments {
            if seg.event_count == 0 || seg.to_seq < seg.from_seq {
                return Err("invalid segment bounds in archive manifest");
            }
            if seg.from_seq != cursor.saturating_add(1) {
                return Err("non-contiguous segment gap or overlap in archive manifest");
            }
            cursor = seg.to_seq;
        }
        if cursor != self.archived_seq {
            return Err("archive manifest archived_seq does not match last segment to_seq");
        }
        Ok(())
    }
}

/// Pure query execution plan separating hot-SQL-only reads from Zone-Map-pruned cold+hot reads.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ArchiveReadPlan {
    /// Requested `after_seq >= archived_seq` (or nothing archived): **0 cold object reads**!
    HotSqlOnly { hot_after_seq: u64 },
    /// Historical read crossing `archived_seq`: fetch only matching cold segments, then tail hot SQL.
    ColdThenHot {
        segments_to_fetch: Vec<ColdSegmentDescriptor>,
        hot_after_seq: u64,
        skipped_segments_by_zone_map: usize,
    },
}

/// Sanitizes an identifier into a strict traversal-safe blob path segment (`[A-Za-z0-9._-]`).
pub fn sanitize_key_component(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    for ch in raw.chars() {
        if ch.is_ascii_alphanumeric() || ch == '-' || ch == '_' || ch == '.' {
            out.push(ch);
        } else {
            out.push('_');
        }
    }
    if out.is_empty() || out == "." || out == ".." {
        "default".to_string()
    } else {
        out
    }
}

/// Deterministic per-session object prefix `events/{ws}/{sess}/{thread}` for single-prefix GDPR/TTL cleanup.
pub fn thread_archive_prefix(workspace_id: &str, session_id: &str, thread_id: &str) -> String {
    format!(
        "events/{}/{}/{}",
        sanitize_key_component(workspace_id),
        sanitize_key_component(session_id),
        sanitize_key_component(thread_id),
    )
}

/// Deterministic immutable cold segment object key (legacy `.jsonl` extension).
pub fn cold_segment_blob_key(
    workspace_id: &str,
    session_id: &str,
    thread_id: &str,
    from_seq: u64,
    to_seq: u64,
) -> String {
    cold_segment_blob_key_with_encoding(
        workspace_id,
        session_id,
        thread_id,
        from_seq,
        to_seq,
        ColdSegmentEncoding::Jsonl,
    )
}

/// Deterministic immutable cold segment object key tagged with its payload encoding extension.
pub fn cold_segment_blob_key_with_encoding(
    workspace_id: &str,
    session_id: &str,
    thread_id: &str,
    from_seq: u64,
    to_seq: u64,
    encoding: ColdSegmentEncoding,
) -> String {
    format!(
        "{}/seg-{from_seq:020}-{to_seq:020}.{}",
        thread_archive_prefix(workspace_id, session_id, thread_id),
        encoding.file_extension(),
    )
}

/// Plans minimal coalesced HTTP `Range` spans over a Seekable Zstd segment using per-frame
/// sequence bounds and `type_counts` Zone Maps. Returns `(spans_to_fetch, skipped_frames)`.
pub fn plan_segment_frame_ranges(
    seg: &ColdSegmentDescriptor,
    after_seq: u64,
    filter_types: Option<&[String]>,
) -> (Vec<ByteRangeFetch>, usize) {
    let mut spans: Vec<ByteRangeFetch> = Vec::new();
    let mut skipped = 0usize;

    for frame in &seg.frames {
        if !frame.matches_seq_after(after_seq) || !frame.matches_type_filter(filter_types) {
            skipped += 1;
            continue;
        }
        if let Some(last) = spans.last_mut()
            && last.byte_offset.saturating_add(last.byte_len) == frame.byte_offset
        {
            last.byte_len = last.byte_len.saturating_add(frame.compressed_size);
            last.frames.push(frame.clone());
            continue;
        }
        spans.push(ByteRangeFetch {
            byte_offset: frame.byte_offset,
            byte_len: frame.compressed_size,
            frames: vec![frame.clone()],
        });
    }

    (spans, skipped)
}

/// Encodes an official RFC 8878 Zstandard Seekable Format trailing Skippable Seek Table Frame
/// (`Checksum_Flag = 0`, 8 bytes per frame entry + 9-byte footer).
pub fn build_seekable_zstd_table_frame(entries: &[(u32, u32)]) -> Vec<u8> {
    let num_frames = entries.len() as u32;
    let frame_size = num_frames.saturating_mul(8).saturating_add(9);
    let mut out = Vec::with_capacity(8 + frame_size as usize);
    out.extend_from_slice(&ZSTD_SEEKABLE_SKIPPABLE_MAGIC.to_le_bytes());
    out.extend_from_slice(&frame_size.to_le_bytes());
    for &(compressed_size, decompressed_size) in entries {
        out.extend_from_slice(&compressed_size.to_le_bytes());
        out.extend_from_slice(&decompressed_size.to_le_bytes());
    }
    out.extend_from_slice(&num_frames.to_le_bytes());
    out.push(0x00u8); // Seek_Table_Descriptor: Checksum_Flag = 0, reserved = 0
    out.extend_from_slice(&ZSTD_SEEKABLE_FOOTER_MAGIC.to_le_bytes());
    out
}

/// Parses and validates the official Zstd Seekable Format Seek Table Frame at the tail of an archive.
pub fn parse_seekable_zstd_footer(archive: &[u8]) -> Result<Vec<SeekTableEntry>, &'static str> {
    if archive.len() < 17 {
        return Err("seekable zstd archive too small for seek table footer");
    }
    let footer_start = archive.len() - 9;
    let footer_magic = u32::from_le_bytes([
        archive[footer_start + 5],
        archive[footer_start + 6],
        archive[footer_start + 7],
        archive[footer_start + 8],
    ]);
    if footer_magic != ZSTD_SEEKABLE_FOOTER_MAGIC {
        return Err("invalid zstd seekable footer magic");
    }
    let descriptor = archive[footer_start + 4];
    if (descriptor & 0x7C) != 0 {
        return Err("unsupported reserved bits in zstd seek table descriptor");
    }
    let checksum_flag = (descriptor & 0x80) != 0;
    let entry_size: usize = if checksum_flag { 12 } else { 8 };
    let num_frames = u32::from_le_bytes([
        archive[footer_start],
        archive[footer_start + 1],
        archive[footer_start + 2],
        archive[footer_start + 3],
    ]) as usize;

    let table_payload_len = num_frames
        .checked_mul(entry_size)
        .and_then(|n| n.checked_add(9))
        .ok_or("zstd seek table size overflow")?;
    let total_skippable_len = table_payload_len
        .checked_add(8)
        .ok_or("zstd seek table frame overflow")?;
    if total_skippable_len > archive.len() {
        return Err("zstd seek table frame exceeds archive length");
    }
    let table_frame_start = archive.len() - total_skippable_len;
    let skippable_magic = u32::from_le_bytes([
        archive[table_frame_start],
        archive[table_frame_start + 1],
        archive[table_frame_start + 2],
        archive[table_frame_start + 3],
    ]);
    if skippable_magic != ZSTD_SEEKABLE_SKIPPABLE_MAGIC {
        return Err("invalid zstd seekable skippable frame magic");
    }
    let declared_payload_len = u32::from_le_bytes([
        archive[table_frame_start + 4],
        archive[table_frame_start + 5],
        archive[table_frame_start + 6],
        archive[table_frame_start + 7],
    ]) as usize;
    if declared_payload_len != table_payload_len {
        return Err("zstd seek table skippable frame size mismatch");
    }

    let mut entries = Vec::with_capacity(num_frames);
    let mut byte_offset = 0u64;
    let mut decompressed_offset = 0u64;
    let mut cursor = table_frame_start + 8;
    for _ in 0..num_frames {
        let compressed_size = u32::from_le_bytes([
            archive[cursor],
            archive[cursor + 1],
            archive[cursor + 2],
            archive[cursor + 3],
        ]);
        let decompressed_size = u32::from_le_bytes([
            archive[cursor + 4],
            archive[cursor + 5],
            archive[cursor + 6],
            archive[cursor + 7],
        ]);
        entries.push(SeekTableEntry {
            compressed_size,
            decompressed_size,
            byte_offset,
            decompressed_offset,
        });
        byte_offset = byte_offset.saturating_add(compressed_size as u64);
        decompressed_offset = decompressed_offset.saturating_add(decompressed_size as u64);
        cursor += entry_size;
    }
    if byte_offset != table_frame_start as u64 {
        return Err("zstd seek table compressed offsets do not match archive data section");
    }
    Ok(entries)
}

/// Deterministic immutable manifest snapshot object key pinned to `archived_seq`.
pub fn archive_manifest_blob_key(
    workspace_id: &str,
    session_id: &str,
    thread_id: &str,
    archived_seq: u64,
) -> String {
    format!(
        "{}/manifest-{archived_seq:020}.json",
        thread_archive_prefix(workspace_id, session_id, thread_id),
    )
}

/// Computes a pure O(segments) read plan using Parquet-style range & event-type Zone Maps.
pub fn plan_archive_read(
    archived_seq: u64,
    manifest: Option<&ThreadArchiveManifest>,
    after_seq: u64,
    filter_types: Option<&[String]>,
) -> ArchiveReadPlan {
    if archived_seq == 0 || after_seq >= archived_seq {
        return ArchiveReadPlan::HotSqlOnly {
            hot_after_seq: after_seq,
        };
    }
    let mut segments_to_fetch = Vec::new();
    let mut skipped = 0usize;
    if let Some(m) = manifest {
        for seg in &m.segments {
            if !seg.matches_seq_after(after_seq) || !seg.matches_type_filter(filter_types) {
                skipped += 1;
                continue;
            }
            segments_to_fetch.push(seg.clone());
        }
    }
    ArchiveReadPlan::ColdThenHot {
        segments_to_fetch,
        hot_after_seq: after_seq.max(archived_seq),
        skipped_segments_by_zone_map: skipped,
    }
}

/// Encodes a contiguous slice of `SessionEventRecord`s into immutable newline-delimited JSON
/// and constructs its Parquet-style `ColdSegmentDescriptor` Zone Map.
pub fn encode_cold_segment_jsonl(
    events: &[SessionEventRecord],
    blob_key: impl Into<String>,
) -> Result<(Vec<u8>, ColdSegmentDescriptor), &'static str> {
    if events.is_empty() {
        return Err("cannot encode empty cold event segment");
    }
    let from_seq = events[0].thread_seq;
    let mut prev_seq = 0u64;
    let mut min_ts = i64::MAX;
    let mut max_ts = i64::MIN;
    let mut type_counts: BTreeMap<String, u64> = BTreeMap::new();
    let mut out = String::new();

    for (idx, ev) in events.iter().enumerate() {
        if idx > 0 && ev.thread_seq != prev_seq.saturating_add(1) {
            return Err("cold segment events must have strictly contiguous thread_seq");
        }
        prev_seq = ev.thread_seq;
        min_ts = min_ts.min(ev.created_at_ms);
        max_ts = max_ts.max(ev.created_at_ms);
        *type_counts.entry(ev.event_type.clone()).or_insert(0) += 1;
        let line = serde_json::to_string(ev).map_err(|_| "failed to serialize cold event")?;
        out.push_str(&line);
        out.push('\n');
    }

    let bytes = out.into_bytes();
    let digest = fnv128_hex(&bytes);
    let size_bytes = bytes.len() as u64;
    let desc = ColdSegmentDescriptor {
        from_seq,
        to_seq: prev_seq,
        event_count: events.len() as u64,
        min_created_at_ms: min_ts,
        max_created_at_ms: max_ts,
        blob_key: blob_key.into(),
        digest_fnv128: digest,
        size_bytes,
        type_counts,
        encoding: ColdSegmentEncoding::Jsonl,
        uncompressed_size_bytes: size_bytes,
        frames: Vec::new(),
    };
    Ok((bytes, desc))
}

/// Compresses raw bytes into a single standard RFC 8878 Zstandard frame (pure Rust, `wasm32`-clean).
#[cfg(feature = "cold-zstd")]
pub fn zstd_compress_frame(raw: &[u8]) -> Result<Vec<u8>, &'static str> {
    let mut cursor = raw;
    Ok(ruzstd::encoding::compress_to_vec(
        &mut cursor,
        ruzstd::encoding::CompressionLevel::Fastest,
    ))
}

#[cfg(not(feature = "cold-zstd"))]
pub fn zstd_compress_frame(_raw: &[u8]) -> Result<Vec<u8>, &'static str> {
    Err("cold-zstd feature is disabled in this build")
}

/// Decompresses one or more concatenated RFC 8878 Zstandard frames, automatically skipping any
/// Skippable Frames (including the Seekable Zstd Seek Table Frame `0x184D2A5E`) with a hard
/// `MAX_ZSTD_DECOMPRESSED_BYTES` anti-zip-bomb limit.
#[cfg(feature = "cold-zstd")]
pub fn zstd_decompress_all(mut input: &[u8]) -> Result<Vec<u8>, &'static str> {
    use ruzstd::decoding::errors::{FrameDecoderError, ReadFrameHeaderError};
    use ruzstd::decoding::{BlockDecodingStrategy, FrameDecoder};

    if input.is_empty() {
        return Ok(Vec::new());
    }
    let mut decoder = FrameDecoder::new();
    let mut out = Vec::new();
    while !input.is_empty() {
        match decoder.init(&mut input) {
            Ok(()) => {}
            Err(FrameDecoderError::ReadFrameHeaderError(ReadFrameHeaderError::SkipFrame {
                length,
                ..
            })) => {
                input = input
                    .get(length as usize..)
                    .ok_or("truncated zstd skippable frame")?;
                continue;
            }
            Err(_) => return Err("invalid zstd frame header"),
        }
        loop {
            decoder
                .decode_blocks(&mut input, BlockDecodingStrategy::UptoBytes(128 * 1024))
                .map_err(|_| "corrupt zstd compressed block")?;
            if let Some(chunk) = decoder.collect() {
                if out.len().saturating_add(chunk.len()) > MAX_ZSTD_DECOMPRESSED_BYTES {
                    return Err("zstd decompressed payload exceeds safety ceiling");
                }
                out.extend_from_slice(&chunk);
            }
            if decoder.is_finished() {
                break;
            }
        }
    }
    Ok(out)
}

#[cfg(not(feature = "cold-zstd"))]
pub fn zstd_decompress_all(_input: &[u8]) -> Result<Vec<u8>, &'static str> {
    Err("cold-zstd feature is disabled in this build")
}

/// Encodes a contiguous slice of `SessionEventRecord`s into a standard RFC 8878 Seekable Zstd
/// archive (`[Frame 0][Frame 1]...[Skippable Seek Table Frame]`) with both segment-level and
/// frame-level Parquet-style Zone Maps for O(1) HTTP `Range` partial reads.
pub fn encode_cold_segment_seekable_zstd(
    events: &[SessionEventRecord],
    blob_key: impl Into<String>,
    target_frame_bytes: usize,
    max_events_per_frame: usize,
) -> Result<(Vec<u8>, ColdSegmentDescriptor), &'static str> {
    if events.is_empty() {
        return Err("cannot encode empty cold event segment");
    }
    let target_bytes = target_frame_bytes.max(1);
    let max_events = max_events_per_frame.max(1);

    let from_seq = events[0].thread_seq;
    let mut prev_seq = 0u64;
    let mut min_ts = i64::MAX;
    let mut max_ts = i64::MIN;
    let mut seg_type_counts: BTreeMap<String, u64> = BTreeMap::new();
    let mut total_uncompressed = 0u64;

    let mut archive = Vec::new();
    let mut seek_entries: Vec<(u32, u32)> = Vec::new();
    let mut frames: Vec<ColdFrameDescriptor> = Vec::new();

    let mut frame_buf = String::new();
    let mut frame_from_seq = from_seq;
    let mut frame_to_seq = from_seq;
    let mut frame_event_count = 0u64;
    let mut frame_type_counts: BTreeMap<String, u64> = BTreeMap::new();

    let mut flush_frame = |frame_buf: &mut String,
                           frame_from_seq: u64,
                           frame_to_seq: u64,
                           frame_event_count: &mut u64,
                           frame_type_counts: &mut BTreeMap<String, u64>|
     -> Result<(), &'static str> {
        if *frame_event_count == 0 {
            return Ok(());
        }
        let raw = frame_buf.as_bytes();
        let decompressed_size = raw.len() as u64;
        let compressed = zstd_compress_frame(raw)?;
        let compressed_size = compressed.len() as u64;
        if compressed_size > u32::MAX as u64 || decompressed_size > u32::MAX as u64 {
            return Err("seekable zstd frame exceeds u32 seek table limit");
        }
        let byte_offset = archive.len() as u64;
        let compressed_digest = fnv128_hex(&compressed);
        archive.extend_from_slice(&compressed);
        seek_entries.push((compressed_size as u32, decompressed_size as u32));
        frames.push(ColdFrameDescriptor {
            frame_index: frames.len() as u32,
            from_seq: frame_from_seq,
            to_seq: frame_to_seq,
            event_count: *frame_event_count,
            byte_offset,
            compressed_size,
            decompressed_size,
            compressed_digest_fnv128: compressed_digest,
            type_counts: core::mem::take(frame_type_counts),
        });
        total_uncompressed = total_uncompressed.saturating_add(decompressed_size);
        frame_buf.clear();
        *frame_event_count = 0;
        Ok(())
    };

    for (idx, ev) in events.iter().enumerate() {
        if idx > 0 && ev.thread_seq != prev_seq.saturating_add(1) {
            return Err("cold segment events must have strictly contiguous thread_seq");
        }
        prev_seq = ev.thread_seq;
        min_ts = min_ts.min(ev.created_at_ms);
        max_ts = max_ts.max(ev.created_at_ms);
        *seg_type_counts.entry(ev.event_type.clone()).or_insert(0) += 1;

        let line = serde_json::to_string(ev).map_err(|_| "failed to serialize cold event")?;
        if frame_event_count > 0
            && (frame_buf.len().saturating_add(line.len() + 1) > target_bytes
                || frame_event_count as usize >= max_events)
        {
            flush_frame(
                &mut frame_buf,
                frame_from_seq,
                frame_to_seq,
                &mut frame_event_count,
                &mut frame_type_counts,
            )?;
            frame_from_seq = ev.thread_seq;
        }
        if frame_event_count == 0 {
            frame_from_seq = ev.thread_seq;
        }
        frame_to_seq = ev.thread_seq;
        frame_event_count += 1;
        *frame_type_counts.entry(ev.event_type.clone()).or_insert(0) += 1;
        frame_buf.push_str(&line);
        frame_buf.push('\n');
    }

    flush_frame(
        &mut frame_buf,
        frame_from_seq,
        frame_to_seq,
        &mut frame_event_count,
        &mut frame_type_counts,
    )?;

    let seek_table = build_seekable_zstd_table_frame(&seek_entries);
    archive.extend_from_slice(&seek_table);

    let digest = fnv128_hex(&archive);
    let size_bytes = archive.len() as u64;
    let desc = ColdSegmentDescriptor {
        from_seq,
        to_seq: prev_seq,
        event_count: events.len() as u64,
        min_created_at_ms: min_ts,
        max_created_at_ms: max_ts,
        blob_key: blob_key.into(),
        digest_fnv128: digest,
        size_bytes,
        type_counts: seg_type_counts,
        encoding: ColdSegmentEncoding::SeekableZstd,
        uncompressed_size_bytes: total_uncompressed,
        frames,
    };
    Ok((archive, desc))
}

/// Verifies a single Seekable Zstd frame's compressed digest, decompresses it, and parses JSONL events.
pub fn decode_zstd_frame_jsonl(
    frame_bytes: &[u8],
    expected_compressed_digest: Option<&str>,
) -> Result<Vec<SessionEventRecord>, &'static str> {
    if let Some(expected) = expected_compressed_digest {
        let actual = fnv128_hex(frame_bytes);
        if actual != expected {
            return Err("cold zstd frame integrity digest mismatch");
        }
    }
    let raw = zstd_decompress_all(frame_bytes)?;
    decode_cold_segment_jsonl(&raw, None)
}

/// Decodes a complete cold segment (either legacy `.jsonl` or `.jsonl.zst` Seekable Zstd)
/// with fail-closed whole-segment FNV-128 integrity verification.
pub fn decode_cold_segment(
    bytes: &[u8],
    seg: &ColdSegmentDescriptor,
) -> Result<Vec<SessionEventRecord>, &'static str> {
    match seg.encoding {
        ColdSegmentEncoding::Jsonl => decode_cold_segment_jsonl(bytes, Some(&seg.digest_fnv128)),
        ColdSegmentEncoding::SeekableZstd => {
            let actual = fnv128_hex(bytes);
            if actual != seg.digest_fnv128 {
                return Err("cold segment integrity digest mismatch");
            }
            let raw = zstd_decompress_all(bytes)?;
            decode_cold_segment_jsonl(&raw, None)
        }
    }
}

/// Decodes a cold JSONL segment and verifies its FNV-128 integrity digest (fail-closed).
pub fn decode_cold_segment_jsonl(
    bytes: &[u8],
    expected_digest_fnv128: Option<&str>,
) -> Result<Vec<SessionEventRecord>, &'static str> {
    if let Some(expected) = expected_digest_fnv128 {
        let actual = fnv128_hex(bytes);
        if actual != expected {
            return Err("cold segment integrity digest mismatch");
        }
    }
    let text = core::str::from_utf8(bytes).map_err(|_| "cold segment is not valid UTF-8")?;
    let mut events = Vec::new();
    for line in text.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let rec: SessionEventRecord =
            serde_json::from_str(trimmed).map_err(|_| "corrupt JSON record in cold segment")?;
        events.push(rec);
    }
    Ok(events)
}

/// Online Runtime Verification (RV) monitor binding concrete archive/freeze parameters to the
/// formally verified `event_log_tiering_v1::Machine` (`PROVED_UNBOUNDED` via Z3 k-induction).
#[allow(clippy::too_many_arguments)]
pub fn verify_event_log_tiering_rv(
    operation: TieringOperation,
    applied_seq: u64,
    settled_seq: u64,
    calls_settled_seq: u64,
    base_seq: u64,
    archived_seq: u64,
    target_archived_seq: u64,
    open_calls_count: u64,
    phase: &str,
) -> Result<(), &'static str> {
    if open_calls_count > 0 {
        return Err("INV_ELT_OPEN_CALLS_CONSERVATION: cannot archive while open calls exist");
    }
    if target_archived_seq <= archived_seq {
        return Err("INV_ELT_NEVER_DELETE_UNARCHIVED: target_archived_seq must strictly advance");
    }
    if target_archived_seq > applied_seq
        || target_archived_seq > settled_seq
        || target_archived_seq > calls_settled_seq
    {
        return Err("INV_ELT_NEVER_DELETE_UNARCHIVED: target_archived_seq exceeds settled horizon");
    }

    match operation {
        TieringOperation::ActivePrefixOffload => {
            if target_archived_seq > base_seq {
                return Err(
                    "INV_ELT_ACTIVE_RESPECTS_BASE: active offload cannot cross compaction base_seq",
                );
            }
        }
        TieringOperation::DormantFullFreeze => {
            if phase != "idle"
                || settled_seq != applied_seq
                || calls_settled_seq != applied_seq
                || target_archived_seq != applied_seq
            {
                return Err(
                    "INV_ELT_FREEZE_HYDRATE_CONSERVATION: dormant freeze requires quiescent idle thread through applied_seq",
                );
            }
        }
    }

    // Drive the generated zero-drift ILVM FSM online monitor through upload -> CAS -> GC!
    let mut machine = elt_fsm::Machine::new();
    machine
        .step_into(elt_fsm::Input::StartAppendAndSettle, |_| {})
        .map_err(|_| "ILVM tiering monitor failed append")?;
    match operation {
        TieringOperation::ActivePrefixOffload => {
            machine
                .step_into(elt_fsm::Input::StartCompactAdvanceBase, |_| {})
                .map_err(|_| "ILVM tiering monitor failed compact")?;
            machine
                .step_into(elt_fsm::Input::StartOffloadActivePrefix, |_| {})
                .map_err(|_| "ILVM tiering monitor failed offload start")?;
            machine
                .step_into(
                    elt_fsm::Input::Resume(elt_fsm::EffectOutcome::PutOssSegmentOk(true)),
                    |_| {},
                )
                .map_err(|_| "ILVM tiering monitor failed upload")?;
            machine
                .step_into(
                    elt_fsm::Input::Resume(elt_fsm::EffectOutcome::CasAdvanceArchivedSeqOk(true)),
                    |_| {},
                )
                .map_err(|_| "ILVM tiering monitor failed archive CAS")?;
        }
        TieringOperation::DormantFullFreeze => {
            machine
                .step_into(elt_fsm::Input::StartFreezeDormantThread, |_| {})
                .map_err(|_| "ILVM tiering monitor failed freeze start")?;
            machine
                .step_into(
                    elt_fsm::Input::Resume(elt_fsm::EffectOutcome::PutOssSegmentOk(true)),
                    |_| {},
                )
                .map_err(|_| "ILVM tiering monitor failed freeze upload")?;
            machine
                .step_into(
                    elt_fsm::Input::Resume(elt_fsm::EffectOutcome::CasAdvanceArchivedSeqOk(true)),
                    |_| {},
                )
                .map_err(|_| "ILVM tiering monitor failed freeze CAS")?;
        }
    }
    machine
        .step_into(elt_fsm::Input::StartGcArchivedHotRows, |_| {})
        .map_err(|_| "ILVM tiering monitor failed GC start")?;
    machine
        .step_into(
            elt_fsm::Input::Resume(elt_fsm::EffectOutcome::GcDeleteHotRowsOk(true)),
            |_| {},
        )
        .map_err(|_| "ILVM tiering monitor failed GC commit")?;
    machine.check_invariants().map_err(|(id, _)| id)?;
    Ok(())
}

/// Pure RFC 4648 standard base64 encoder (`no_std`/`wasm32`-clean, zero external crates).
pub fn base64_encode(input: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(input.len().div_ceil(3) * 4);
    for chunk in input.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = if chunk.len() > 1 { chunk[1] as u32 } else { 0 };
        let b2 = if chunk.len() > 2 { chunk[2] as u32 } else { 0 };
        let n = (b0 << 16) | (b1 << 8) | b2;
        out.push(TABLE[((n >> 18) & 63) as usize] as char);
        out.push(TABLE[((n >> 12) & 63) as usize] as char);
        if chunk.len() > 1 {
            out.push(TABLE[((n >> 6) & 63) as usize] as char);
        } else {
            out.push('=');
        }
        if chunk.len() > 2 {
            out.push(TABLE[(n & 63) as usize] as char);
        } else {
            out.push('=');
        }
    }
    out
}

/// Pure RFC 4648 standard/URL-safe base64 decoder (`no_std`/`wasm32`-clean, zero external crates).
pub fn base64_decode(input: &str) -> Result<Vec<u8>, &'static str> {
    let mut vals = Vec::with_capacity(input.len());
    let mut pad = 0usize;
    for b in input.bytes() {
        if b.is_ascii_whitespace() {
            continue;
        }
        if b == b'=' {
            pad += 1;
            vals.push(0u8);
            continue;
        }
        if pad > 0 {
            return Err("invalid base64 padding");
        }
        let v = match b {
            b'A'..=b'Z' => b - b'A',
            b'a'..=b'z' => b - b'a' + 26,
            b'0'..=b'9' => b - b'0' + 52,
            b'+' | b'-' => 62,
            b'/' | b'_' => 63,
            _ => return Err("invalid base64 character"),
        };
        vals.push(v);
    }
    if vals.len() % 4 != 0 || pad > 2 {
        return Err("invalid base64 length");
    }
    let mut out = Vec::with_capacity((vals.len() / 4) * 3);
    for (idx, chunk) in vals.as_chunks::<4>().0.iter().enumerate() {
        let is_last = (idx + 1) * 4 == vals.len();
        let n = ((chunk[0] as u32) << 18)
            | ((chunk[1] as u32) << 12)
            | ((chunk[2] as u32) << 6)
            | (chunk[3] as u32);
        out.push(((n >> 16) & 0xff) as u8);
        if !is_last || pad < 2 {
            out.push(((n >> 8) & 0xff) as u8);
        }
        if !is_last || pad == 0 {
            out.push((n & 0xff) as u8);
        }
    }
    Ok(out)
}

/// Encodes an event payload for `session_events.payload_json` TEXT storage:
/// - When `compress_inline == true`, `cold-zstd` is compiled in, and `raw.len() >= INLINE_ZSTD_MIN_BYTES`,
///   compresses to `zst1:<base64>` and emits it **only if strictly shorter than raw JSON** (zero bloat!).
/// - Otherwise returns raw compact JSON text.
pub fn encode_stored_event_payload(payload: &serde_json::Value, compress_inline: bool) -> String {
    let raw = payload.to_string();
    if !compress_inline || !cold_zstd_enabled() || raw.len() < INLINE_ZSTD_MIN_BYTES {
        return raw;
    }
    if let Ok(compressed) = zstd_compress_frame(raw.as_bytes()) {
        let b64 = base64_encode(&compressed);
        if INLINE_ZSTD_PAYLOAD_PREFIX.len() + b64.len() < raw.len() {
            let mut out = String::with_capacity(INLINE_ZSTD_PAYLOAD_PREFIX.len() + b64.len());
            out.push_str(INLINE_ZSTD_PAYLOAD_PREFIX);
            out.push_str(&b64);
            return out;
        }
    }
    raw
}

/// Decodes a `session_events.payload_json` TEXT cell back into its original `serde_json::Value`:
/// - Transparently handles both inline `zst1:<base64>` Zstd rows and legacy plaintext JSON rows.
pub fn decode_stored_event_payload(raw: &str) -> Result<serde_json::Value, &'static str> {
    if let Some(b64) = raw.strip_prefix(INLINE_ZSTD_PAYLOAD_PREFIX) {
        let compressed = base64_decode(b64)?;
        let decompressed = zstd_decompress_all(&compressed)?;
        return serde_json::from_slice(&decompressed)
            .map_err(|_| "corrupt JSON inside zst1 inline event payload");
    }
    serde_json::from_str(raw).map_err(|_| "corrupt JSON in stored event payload")
}

/// Deterministic 128-bit FNV-1a hex digest (`wasm32`-clean, zero external crates).
pub fn fnv128_hex(bytes: &[u8]) -> String {
    const OFFSET: u128 = 0x6c62272e07bb014262b821756295c58d;
    const PRIME: u128 = 0x0000000001000000000000000000013b;
    let mut h = OFFSET;
    for &b in bytes {
        h ^= b as u128;
        h = h.wrapping_mul(PRIME);
    }
    format!("{h:032x}")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn mk_ev(seq: u64, etype: &str, ts: i64) -> SessionEventRecord {
        SessionEventRecord {
            workspace_id: "ws_1".into(),
            session_id: "sess_1".into(),
            thread_id: "main".into(),
            thread_seq: seq,
            event_id: format!("ev_{seq}"),
            event_type: etype.into(),
            dedupe_key: None,
            payload: serde_json::json!({ "seq": seq }),
            created_at_ms: ts,
        }
    }

    #[test]
    fn event_log_tiering_ilvm_anti_vacuity_catches_unarchived_gc_and_base_breach() {
        // 1. Physical GC past archived_seq -> MUST fail INV_ELT_NEVER_DELETE_UNARCHIVED
        let mut bad_gc = elt_fsm::EventLogTiering::initial();
        bad_gc.applied_seq = 2;
        bad_gc.settled_seq = 2;
        bad_gc.base_seq = 2;
        bad_gc.oss_uploaded_seq = 1;
        bad_gc.archived_seq = 1;
        bad_gc.hot_floor_seq = 2; // deleted unarchived seq 2!
        bad_gc.gc_runs = 1;
        let err1 = elt_fsm::check_state_invariants(&bad_gc)
            .expect_err("must reject GC deleting unarchived SQL row");
        assert_eq!(err1.0, "INV_ELT_NEVER_DELETE_UNARCHIVED");

        // 2. ActiveHot archived_seq > base_seq -> MUST fail INV_ELT_ACTIVE_RESPECTS_BASE
        let mut bad_base = elt_fsm::EventLogTiering::initial();
        bad_base.applied_seq = 2;
        bad_base.settled_seq = 2;
        bad_base.base_seq = 1;
        bad_base.compactions = 1;
        bad_base.oss_uploaded_seq = 2;
        bad_base.archived_seq = 2;
        bad_base.tier_mode = elt_fsm::TierMode::ActiveHot;
        let err2 = elt_fsm::check_state_invariants(&bad_base)
            .expect_err("must reject ActiveHot archived_seq crossing base_seq");
        assert_eq!(err2.0, "INV_ELT_ACTIVE_RESPECTS_BASE");

        // 3. ColdFrozen while open_calls == true -> MUST fail INV_ELT_FREEZE_HYDRATE_CONSERVATION
        let mut bad_freeze = elt_fsm::EventLogTiering::initial();
        bad_freeze.applied_seq = 2;
        bad_freeze.settled_seq = 1;
        bad_freeze.calls_opened = 1;
        bad_freeze.open_calls = true;
        bad_freeze.freezes = 1;
        bad_freeze.tier_mode = elt_fsm::TierMode::ColdFrozen;
        let err3 = elt_fsm::check_state_invariants(&bad_freeze)
            .expect_err("must reject ColdFrozen with open calls");
        assert_eq!(err3.0, "INV_ELT_FREEZE_HYDRATE_CONSERVATION");
    }

    #[test]
    fn event_log_tiering_ilvm_freeze_gc_wake_and_lazy_hydrate_lifecycle() {
        let mut m = elt_fsm::Machine::new();
        let mut port = elt_fsm::InMemoryPort::new();

        // Append seq 1 -> full dormant freeze -> GC deletes hot row 1 (0 hot rows left!)
        elt_fsm::drive_with_port(&mut m, elt_fsm::Input::StartAppendAndSettle, &mut port, 8)
            .unwrap()
            .unwrap()
            .unwrap();
        elt_fsm::drive_with_port(
            &mut m,
            elt_fsm::Input::StartFreezeDormantThread,
            &mut port,
            8,
        )
        .unwrap()
        .unwrap()
        .unwrap();
        assert_eq!(m.state.tier_mode, elt_fsm::TierMode::ColdFrozen);
        assert_eq!(m.state.archived_seq, 1);

        elt_fsm::drive_with_port(&mut m, elt_fsm::Input::StartGcArchivedHotRows, &mut port, 8)
            .unwrap()
            .unwrap()
            .unwrap();
        assert_eq!(m.state.hot_floor_seq, 1);

        // Zero-blocking wake-on-write appends seq 2 while ColdFrozen -> lazy hydration back to ActiveHot!
        elt_fsm::drive_with_port(&mut m, elt_fsm::Input::StartAppendAndSettle, &mut port, 8)
            .unwrap()
            .unwrap()
            .unwrap();
        assert_eq!(m.state.applied_seq, 2);
        elt_fsm::drive_with_port(
            &mut m,
            elt_fsm::Input::StartHydrateFrozenThread,
            &mut port,
            8,
        )
        .unwrap()
        .unwrap()
        .unwrap();
        assert_eq!(m.state.tier_mode, elt_fsm::TierMode::ActiveHot);
        assert_eq!(m.state.base_seq, 1);
        assert_eq!(m.state.freezes, 1);
        assert_eq!(m.state.hydrations, 1);
        assert!(m.check_invariants().is_ok());
    }

    #[test]
    fn zone_map_manifest_prunes_segments_and_codec_detects_corruption() {
        let seg1_events = vec![
            mk_ev(1, "user.message", 1000),
            mk_ev(2, "agent.message", 1010),
        ];
        let seg2_events = vec![
            mk_ev(3, "agent.tool_use", 2000),
            mk_ev(4, "agent.tool_result", 2010),
        ];

        let k1 = cold_segment_blob_key("ws_1", "sess_1", "main", 1, 2);
        let k2 = cold_segment_blob_key("ws_1", "sess_1", "main", 3, 4);
        let (bytes1, d1) = encode_cold_segment_jsonl(&seg1_events, &k1).unwrap();
        let (_bytes2, d2) = encode_cold_segment_jsonl(&seg2_events, &k2).unwrap();

        // Roundtrip + tamper rejection
        let decoded = decode_cold_segment_jsonl(&bytes1, Some(&d1.digest_fnv128)).unwrap();
        assert_eq!(decoded, seg1_events);
        assert!(decode_cold_segment_jsonl(&bytes1, Some("deadbeef")).is_err());

        let mut manifest = ThreadArchiveManifest::empty("ws_1", "sess_1", "main", 2020);
        manifest.append_segment(d1, 2020).unwrap();
        manifest.append_segment(d2, 2020).unwrap();
        manifest.validate().unwrap();

        // 1. Hot inference read (`after_seq >= archived_seq`): 0 cold reads!
        assert_eq!(
            plan_archive_read(4, Some(&manifest), 4, None),
            ArchiveReadPlan::HotSqlOnly { hot_after_seq: 4 }
        );

        // 2. Range Zone Map skips seg1 (to_seq=2 <= after_seq=2)
        match plan_archive_read(4, Some(&manifest), 2, None) {
            ArchiveReadPlan::ColdThenHot {
                segments_to_fetch,
                hot_after_seq,
                skipped_segments_by_zone_map,
            } => {
                assert_eq!(segments_to_fetch.len(), 1);
                assert_eq!(segments_to_fetch[0].from_seq, 3);
                assert_eq!(hot_after_seq, 4);
                assert_eq!(skipped_segments_by_zone_map, 1);
            }
            other => panic!("expected ColdThenHot, got {other:?}"),
        }

        // 3. Type Zone Map predicate pushdown skips seg1 when filtering for `agent.tool_result`!
        let filter = vec!["agent.tool_result".to_string()];
        match plan_archive_read(4, Some(&manifest), 0, Some(&filter)) {
            ArchiveReadPlan::ColdThenHot {
                segments_to_fetch,
                skipped_segments_by_zone_map,
                ..
            } => {
                assert_eq!(segments_to_fetch.len(), 1);
                assert_eq!(segments_to_fetch[0].blob_key, k2);
                assert_eq!(skipped_segments_by_zone_map, 1);
            }
            other => panic!("expected ColdThenHot, got {other:?}"),
        }

        // 4. Online RV monitor accepts valid offload/freeze and rejects crossing base_seq
        verify_event_log_tiering_rv(
            TieringOperation::ActivePrefixOffload,
            10,
            10,
            10,
            4,
            0,
            4,
            0,
            "idle",
        )
        .unwrap();
        assert!(
            verify_event_log_tiering_rv(
                TieringOperation::ActivePrefixOffload,
                10,
                10,
                10,
                4,
                0,
                5,
                0,
                "idle",
            )
            .is_err()
        );
        verify_event_log_tiering_rv(
            TieringOperation::DormantFullFreeze,
            10,
            10,
            10,
            4,
            4,
            10,
            0,
            "idle",
        )
        .unwrap();
    }

    #[cfg(feature = "cold-zstd")]
    #[test]
    fn seekable_zstd_multi_frame_codec_range_planner_and_legacy_compat() {
        // 1. Build 12 realistic events across 3 independent frames (4 events/frame)
        let mut events = Vec::new();
        for seq in 1..=12u64 {
            let etype = match seq {
                1..=4 => "user.message",
                5..=8 => "agent.tool_result",
                _ => "agent.message",
            };
            let mut ev = mk_ev(seq, etype, 10_000 + (seq as i64) * 10);
            ev.payload = serde_json::json!({
                "seq": seq,
                "text": "repeated structured payload for high zstd compression ratio ".repeat(8),
                "metadata": { "workspace": "ws_1", "thread": "main", "phase": "active" }
            });
            events.push(ev);
        }

        let key = cold_segment_blob_key_with_encoding(
            "ws_1",
            "sess_1",
            "main",
            1,
            12,
            ColdSegmentEncoding::SeekableZstd,
        );
        assert!(key.ends_with(".jsonl.zst"));

        let (archive, desc) =
            encode_cold_segment_seekable_zstd(&events, &key, 1024 * 1024, 4).unwrap();
        assert_eq!(desc.encoding, ColdSegmentEncoding::SeekableZstd);
        assert_eq!(desc.frames.len(), 3);
        assert!(
            desc.size_bytes * 3 < desc.uncompressed_size_bytes,
            "expected >3x zstd compression ratio (compressed={}, uncompressed={})",
            desc.size_bytes,
            desc.uncompressed_size_bytes
        );

        // 2. Official RFC 8878 Zstd Seekable Format footer parses cleanly & matches manifest offsets
        let seek_entries = parse_seekable_zstd_footer(&archive).unwrap();
        assert_eq!(seek_entries.len(), 3);
        for (i, entry) in seek_entries.iter().enumerate() {
            assert_eq!(entry.byte_offset, desc.frames[i].byte_offset);
            assert_eq!(entry.compressed_size as u64, desc.frames[i].compressed_size);
            assert_eq!(
                entry.decompressed_size as u64,
                desc.frames[i].decompressed_size
            );
        }

        // 3. Full archive decode automatically skips trailing Skippable Seek Table Frame
        let full_decoded = decode_cold_segment(&archive, &desc).unwrap();
        assert_eq!(full_decoded, events);

        // 4. Frame-level Range planner prunes frames 0 & 2 when filtering for `agent.tool_result`!
        let filter = vec!["agent.tool_result".to_string()];
        let (spans, skipped_frames) = plan_segment_frame_ranges(&desc, 0, Some(&filter));
        assert_eq!(skipped_frames, 2);
        assert_eq!(spans.len(), 1);
        assert_eq!(spans[0].frames.len(), 1);
        assert_eq!(spans[0].frames[0].frame_index, 1);
        assert!(
            spans[0].byte_len < desc.size_bytes,
            "partial frame fetch must transfer strictly fewer bytes than full segment"
        );

        // Slice ONLY that single frame byte range from the archive and decode independently!
        let start = spans[0].byte_offset as usize;
        let end = start + spans[0].byte_len as usize;
        let frame_decoded = decode_zstd_frame_jsonl(
            &archive[start..end],
            Some(&spans[0].frames[0].compressed_digest_fnv128),
        )
        .unwrap();
        assert_eq!(frame_decoded.len(), 4);
        assert_eq!(frame_decoded[0].thread_seq, 5);
        assert_eq!(frame_decoded[3].thread_seq, 8);

        // 5. Coalescing check: after_seq=4 matches frames 1 & 2 -> coalesced into 1 contiguous Range!
        let (tail_spans, tail_skipped) = plan_segment_frame_ranges(&desc, 4, None);
        assert_eq!(tail_skipped, 1);
        assert_eq!(tail_spans.len(), 1);
        assert_eq!(tail_spans[0].frames.len(), 2);
        assert_eq!(
            tail_spans[0].byte_len,
            desc.frames[1].compressed_size + desc.frames[2].compressed_size
        );

        // 6. Tamper rejection (fail-closed) on single frame & whole archive
        let mut tampered_frame = archive[start..end].to_vec();
        tampered_frame[0] ^= 0xFF;
        assert!(
            decode_zstd_frame_jsonl(
                &tampered_frame,
                Some(&spans[0].frames[0].compressed_digest_fnv128)
            )
            .is_err()
        );

        // 7. Legacy `.jsonl` manifest JSON (without `encoding`/`frames`/`uncompressed_size_bytes`)
        //    deserializes cleanly with `ColdSegmentEncoding::Jsonl` default!
        let legacy_json = serde_json::json!({
            "from_seq": 1,
            "to_seq": 2,
            "event_count": 2,
            "min_created_at_ms": 1000,
            "max_created_at_ms": 1010,
            "blob_key": "events/ws_1/sess_1/main/seg-00000000000000000001-00000000000000000002.jsonl",
            "digest_fnv128": "00000000000000000000000000000000",
            "size_bytes": 42,
            "type_counts": { "user.message": 2 }
        });
        let legacy_desc: ColdSegmentDescriptor = serde_json::from_value(legacy_json).unwrap();
        assert_eq!(legacy_desc.encoding, ColdSegmentEncoding::Jsonl);
        assert!(legacy_desc.frames.is_empty());
    }

    #[test]
    fn inline_zst1_stored_payload_compresses_strictly_smaller_and_keeps_legacy_json_compat() {
        // 1. Small control payload stays readable plaintext JSON (zero expansion!)
        let small = serde_json::json!({ "epoch": 1, "owner_id": "ctrl_1" });
        let small_enc = encode_stored_event_payload(&small, true);
        assert!(!small_enc.starts_with(INLINE_ZSTD_PAYLOAD_PREFIX));
        assert_eq!(decode_stored_event_payload(&small_enc).unwrap(), small);

        // 2. Medium/large payload compresses with `zst1:<base64>` strictly smaller than raw JSON
        let medium = serde_json::json!({
            "call_id": "c_42",
            "tool_name": "read_file",
            "text": "fn pure_sans_io_kernel_step() { /* deterministic transition */ }\n".repeat(40)
        });
        let raw_len = medium.to_string().len();
        let med_enc = encode_stored_event_payload(&medium, true);
        #[cfg(feature = "cold-zstd")]
        {
            assert!(med_enc.starts_with(INLINE_ZSTD_PAYLOAD_PREFIX));
            assert!(
                med_enc.len() * 4 < raw_len,
                "expected >4x inline zst1 reduction ({} vs raw {})",
                med_enc.len(),
                raw_len
            );
        }
        assert_eq!(decode_stored_event_payload(&med_enc).unwrap(), medium);

        // 3. Explicit opt-out (`compress_inline = false`) produces plaintext JSON
        let plain_enc = encode_stored_event_payload(&medium, false);
        assert!(!plain_enc.starts_with(INLINE_ZSTD_PAYLOAD_PREFIX));
        assert_eq!(decode_stored_event_payload(&plain_enc).unwrap(), medium);

        // 4. Legacy plaintext JSON decodes identically
        assert_eq!(
            decode_stored_event_payload(r#"{"legacy":true,"n":7}"#).unwrap(),
            serde_json::json!({ "legacy": true, "n": 7 })
        );
    }
}
