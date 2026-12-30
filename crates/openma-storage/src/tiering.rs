//! Ring 2 Runtime-Agnostic EventLog Cold-Tiering & Lazy-Hydration Service (`wasm32`-clean).
//!
//! Composes `StoragePort` (hot SQL CAS) + `BlobStorePort` (immutable cold OSS/R2/LocalFS) +
//! Ring 1 `openma_core::pomdp::tiering` (Zone-Map Manifest + formal `event_log_tiering_v1` RV):
//! - **Active Partial Offload**: uploads `(archived_seq, base_seq]` to `BlobStorePort`,
//!   CAS-advances `session_threads.(archived_seq, archive_manifest_key)`, and physically GCs
//!   archived SQL rows while keeping the hot inference window `(base_seq, applied_seq]`
//!   (including the latest `session.compaction` checkpoint!) 100% in hot SQL (**0 OSS reads**).
//! - **Dormant Full Cold Freeze**: freezes quiescent idle threads all the way through
//!   `applied_seq`, physically GC'ing hot SQL down to **0 event rows**.
//! - **Zone-Map Tiered Reads & Lazy Hydration**: skips cold storage entirely when
//!   `after_seq >= archived_seq`, prunes non-matching cold segments via range + `type_counts`
//!   Zone Maps, and lazily hydrates dormant threads upon wake-on-write without blocking ingress.

use std::collections::{BTreeMap, VecDeque};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, RwLock};

use futures_util::future::try_join;
use futures_util::stream::{self, StreamExt, TryStreamExt};
use openma_core::pomdp::{
    ArchiveReadPlan, BlobRef, ColdSegmentEncoding, CompactionCheckpoint,
    DEFAULT_SEEKABLE_FRAME_MAX_EVENTS, DEFAULT_SEEKABLE_FRAME_TARGET_BYTES,
    ThreadArchiveManifest, TieringOperation, archive_manifest_blob_key,
    cold_segment_blob_key_with_encoding, cold_zstd_enabled, decode_claim_check_payload,
    decode_cold_segment, decode_zstd_frame_jsonl, encode_claim_check_payload,
    encode_cold_segment_jsonl, encode_cold_segment_seekable_zstd, extract_blob_ref,
    extract_latest_compaction_checkpoint, fnv128_hex, plan_archive_read,
    plan_segment_frame_ranges, slice_events_for_active_window, verify_event_log_tiering_rv,
};
use openma_core::protocol::{SessionEventRecord, SessionThreadHead, SessionWatermarkVector};

use crate::{BlobStorePort, NewEventInput, StorageError, StoragePort, ThreadKey};

const MAX_PARALLEL_OSS_OPS: usize = 8;

type ManifestCacheInner = (BTreeMap<String, Arc<ThreadArchiveManifest>>, VecDeque<String>);

/// Bounded in-memory LRU cache for immutable `manifest-{archived_seq}.json` objects.
/// Because archive manifests are content-pinned to a monotonic `archived_seq` and never mutated,
/// caching them eliminates the `GET manifest.json` OSS RTT completely (2 hops -> 1 Range hop).
#[derive(Debug)]
pub struct ImmutableManifestCache {
    capacity: usize,
    inner: RwLock<ManifestCacheInner>,
    hits: AtomicU64,
    misses: AtomicU64,
}

impl Default for ImmutableManifestCache {
    fn default() -> Self {
        Self::new(256)
    }
}

impl ImmutableManifestCache {
    pub fn new(capacity: usize) -> Self {
        Self {
            capacity: capacity.max(1),
            inner: RwLock::new((BTreeMap::new(), VecDeque::new())),
            hits: AtomicU64::new(0),
            misses: AtomicU64::new(0),
        }
    }

    pub fn get(&self, key: &str) -> Option<Arc<ThreadArchiveManifest>> {
        let guard = self.inner.read().ok()?;
        if let Some(m) = guard.0.get(key) {
            self.hits.fetch_add(1, Ordering::Relaxed);
            return Some(Arc::clone(m));
        }
        self.misses.fetch_add(1, Ordering::Relaxed);
        None
    }

    pub fn insert(&self, key: String, manifest: Arc<ThreadArchiveManifest>) {
        if let Ok(mut guard) = self.inner.write() {
            if let Some(existing) = guard.0.get_mut(&key) {
                *existing = manifest;
                return;
            }
            while guard.0.len() >= self.capacity {
                if let Some(evicted) = guard.1.pop_front() {
                    guard.0.remove(&evicted);
                } else {
                    break;
                }
            }
            guard.1.push_back(key.clone());
            guard.0.insert(key, manifest);
        }
    }

    pub fn hits(&self) -> u64 {
        self.hits.load(Ordering::Relaxed)
    }

    pub fn misses(&self) -> u64 {
        self.misses.load(Ordering::Relaxed)
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OffloadOutcome {
    pub operation: TieringOperation,
    pub archived_from_seq: u64,
    pub archived_to_seq: u64,
    pub archived_events: u64,
    pub segment_blob_key: String,
    pub manifest_blob_key: String,
    pub gc_deleted_rows: u64,
    pub encoding: ColdSegmentEncoding,
    pub compressed_size_bytes: u64,
    pub uncompressed_size_bytes: u64,
    pub frame_count: usize,
    pub head: SessionThreadHead,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TieredReadOutcome {
    pub events: Vec<SessionEventRecord>,
    pub cold_segments_fetched: usize,
    pub skipped_segments_by_zone_map: usize,
    pub cold_frames_fetched: usize,
    pub skipped_frames_by_zone_map: usize,
    pub cold_bytes_fetched: u64,
    pub hydrated_blobs: usize,
    pub hot_events_read: usize,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HydratedInferenceWindow {
    pub head: SessionThreadHead,
    pub summary: Option<String>,
    pub checkpoint: Option<CompactionCheckpoint>,
    pub active_events: Vec<SessionEventRecord>,
    pub cold_segments_fetched: usize,
}

/// Composable EventLog cold-tiering & Northbound OSS-First Claim-Check orchestrator.
#[derive(Clone)]
pub struct EventLogTieringService {
    storage: Arc<dyn StoragePort>,
    blobs: Arc<dyn BlobStorePort>,
    manifest_cache: Arc<ImmutableManifestCache>,
    frame_target_bytes: usize,
    frame_max_events: usize,
    claim_check_threshold_bytes: Option<usize>,
}

impl EventLogTieringService {
    pub fn new(storage: Arc<dyn StoragePort>, blobs: Arc<dyn BlobStorePort>) -> Self {
        Self {
            storage,
            blobs,
            manifest_cache: Arc::new(ImmutableManifestCache::default()),
            frame_target_bytes: DEFAULT_SEEKABLE_FRAME_TARGET_BYTES,
            frame_max_events: DEFAULT_SEEKABLE_FRAME_MAX_EVENTS,
            claim_check_threshold_bytes: None,
        }
    }

    /// Injects a shared bounded immutable manifest cache so cold reads skip `GET manifest.json`.
    pub fn with_manifest_cache(mut self, cache: Arc<ImmutableManifestCache>) -> Self {
        self.manifest_cache = cache;
        self
    }

    /// Overrides the Seekable Zstd independent frame sizing policy (`target_bytes`, `max_events`).
    pub fn with_seekable_frame_policy(
        mut self,
        target_bytes: usize,
        max_events: usize,
    ) -> Self {
        self.frame_target_bytes = target_bytes.max(1);
        self.frame_max_events = max_events.max(1);
        self
    }

    /// Configures optional Northbound OSS-First Zstd Claim-Check payload externalization.
    /// `None` (or `Some(0)`) disables Claim-Check so all payloads remain inline in Southbound DB.
    pub fn with_claim_check_threshold(mut self, threshold_bytes: Option<usize>) -> Self {
        self.claim_check_threshold_bytes = threshold_bytes.filter(|&b| b > 0);
        self
    }

    /// Optional Northbound OSS-First write-path Claim-Check (deduplicated & bounded parallel):
    /// Compresses oversized payloads (> `claim_check_threshold_bytes`) into OSS (`BlobStorePort`)
    /// concurrently BEFORE Southbound SQL CAS persistence, returning compact envelopes carrying
    /// `blob_ref` + bounded preview + control metadata so Southbound DB rows stay strictly small.
    pub async fn externalize_new_events(
        &self,
        key: &ThreadKey,
        events: &[NewEventInput],
    ) -> Result<(Vec<NewEventInput>, usize), StorageError> {
        let Some(threshold) = self.claim_check_threshold_bytes else {
            return Ok((events.to_vec(), 0));
        };
        let mut out = Vec::with_capacity(events.len());
        let mut unique_uploads: BTreeMap<String, (Vec<u8>, String)> = BTreeMap::new();
        let mut externalized = 0usize;

        for ev in events {
            if let Some((blob_key, blob_bytes, blob_ref, compact_payload)) =
                encode_claim_check_payload(
                    &key.workspace_id,
                    &key.session_id,
                    &key.thread_id,
                    &ev.event_type,
                    &ev.payload,
                    threshold,
                )
                .map_err(|e| StorageError::Backend(e.to_string()))?
            {
                unique_uploads
                    .entry(blob_key)
                    .or_insert((blob_bytes, blob_ref.sha256));
                let mut compact_ev = ev.clone();
                compact_ev.payload = compact_payload;
                out.push(compact_ev);
                externalized += 1;
            } else {
                out.push(ev.clone());
            }
        }

        if !unique_uploads.is_empty() {
            let blobs = Arc::clone(&self.blobs);
            stream::iter(unique_uploads)
                .map(|(blob_key, (blob_bytes, sha))| {
                    let blobs = Arc::clone(&blobs);
                    async move {
                        blobs.put_blob(&blob_key, blob_bytes, &sha).await?;
                        Ok::<(), StorageError>(())
                    }
                })
                .buffer_unordered(MAX_PARALLEL_OSS_OPS)
                .try_collect::<Vec<()>>()
                .await?;
        }
        Ok((out, externalized))
    }

    /// Transparently hydrates Claim-Check `blob_ref` payloads back to their exact lossless JSON
    /// values from `BlobStorePort` using deduplicated bounded parallel fetches (N blobs -> 1 RTT).
    pub async fn hydrate_event_payloads(
        &self,
        events: &mut [SessionEventRecord],
    ) -> Result<usize, StorageError> {
        let mut refs_by_idx: Vec<(usize, BlobRef)> = Vec::new();
        let mut unique_refs: BTreeMap<String, BlobRef> = BTreeMap::new();
        for (idx, ev) in events.iter().enumerate() {
            if let Some(br) = extract_blob_ref(&ev.payload) {
                unique_refs.entry(br.key.clone()).or_insert_with(|| br.clone());
                refs_by_idx.push((idx, br));
            }
        }
        if refs_by_idx.is_empty() {
            return Ok(0);
        }

        let blobs = Arc::clone(&self.blobs);
        let decoded_pairs: Vec<(String, serde_json::Value)> = stream::iter(unique_refs)
            .map(|(blob_key, br)| {
                let blobs = Arc::clone(&blobs);
                async move {
                    let bytes = blobs.get_blob(&blob_key).await?.ok_or_else(|| {
                        StorageError::NotFound(format!("claim-check blob {blob_key}"))
                    })?;
                    let original = decode_claim_check_payload(&br, &bytes)
                        .map_err(|e| StorageError::Backend(e.to_string()))?;
                    Ok::<(String, serde_json::Value), StorageError>((blob_key, original))
                }
            })
            .buffer_unordered(MAX_PARALLEL_OSS_OPS)
            .try_collect()
            .await?;

        let decoded_map: BTreeMap<String, serde_json::Value> = decoded_pairs.into_iter().collect();
        let hydrated = refs_by_idx.len();
        for (idx, br) in refs_by_idx {
            if let Some(val) = decoded_map.get(&br.key) {
                events[idx].payload = val.clone();
            }
        }
        Ok(hydrated)
    }

    /// Active partial offload: uploads compacted, settled prefix `(archived_seq, base_seq]`
    /// to immutable cold storage, CAS-advances `archived_seq <= base_seq`, and GCs archived rows.
    /// Hot active inference window `(base_seq, applied_seq]` stays 100% in SQL.
    pub async fn offload_active_prefix(
        &self,
        key: &ThreadKey,
        now_ms: i64,
    ) -> Result<Option<OffloadOutcome>, StorageError> {
        let head = self.storage.read_head(key).await?;
        let target_seq = head
            .base_seq
            .min(head.settled_seq)
            .min(head.calls_settled_seq);
        if head.open_calls_count > 0 || target_seq <= head.archived_seq {
            return Ok(None);
        }
        self.execute_offload(key, &head, target_seq, TieringOperation::ActivePrefixOffload, now_ms)
            .await
            .map(Some)
    }

    /// Dormant full cold freeze: when quiescent (`phase == "idle"`, `open_calls_count == 0`,
    /// `settled_seq == applied_seq`), uploads `(archived_seq, applied_seq]` to cold storage,
    /// CAS-advances `archived_seq == applied_seq`, and GCs hot SQL down to **0 rows**.
    pub async fn freeze_dormant_thread(
        &self,
        key: &ThreadKey,
        now_ms: i64,
    ) -> Result<Option<OffloadOutcome>, StorageError> {
        let head = self.storage.read_head(key).await?;
        if head.phase != "idle"
            || head.open_calls_count > 0
            || head.settled_seq != head.applied_seq
            || head.calls_settled_seq != head.applied_seq
            || head.applied_seq <= head.archived_seq
        {
            return Ok(None);
        }
        self.execute_offload(
            key,
            &head,
            head.applied_seq,
            TieringOperation::DormantFullFreeze,
            now_ms,
        )
        .await
        .map(Some)
    }

    /// Tiered single-thread read with Parquet-style Zone-Map predicate pushdown and transparent
    /// Claim-Check hydration (lossless Northbound default).
    pub async fn read_thread_events_tiered(
        &self,
        key: &ThreadKey,
        after_seq: u64,
        filter_types: Option<&[String]>,
    ) -> Result<TieredReadOutcome, StorageError> {
        self.read_thread_events_tiered_with_options(key, after_seq, filter_types, true)
            .await
    }

    /// Tiered single-thread read allowing callers to opt into compact Claim-Check previews
    /// (`hydrate_blobs = false`) or full lossless OSS hydration (`hydrate_blobs = true`).
    /// Skips hot SQL completely (`0` hot queries) when `archived_seq >= applied_seq` (e.g. `frozen`).
    pub async fn read_thread_events_tiered_with_options(
        &self,
        key: &ThreadKey,
        after_seq: u64,
        filter_types: Option<&[String]>,
        hydrate_blobs: bool,
    ) -> Result<TieredReadOutcome, StorageError> {
        let head = self.storage.read_head(key).await?;
        if head.archived_seq == 0 || after_seq >= head.archived_seq {
            let hot = if after_seq >= head.applied_seq {
                Vec::new()
            } else {
                self.storage.list_thread_events(key, after_seq).await?
            };
            let hot_events_read = hot.len();
            let mut filtered = apply_type_filter(hot, filter_types);
            let hydrated_blobs = if hydrate_blobs {
                self.hydrate_event_payloads(&mut filtered).await?
            } else {
                0
            };
            return Ok(TieredReadOutcome {
                events: filtered,
                cold_segments_fetched: 0,
                skipped_segments_by_zone_map: 0,
                cold_frames_fetched: 0,
                skipped_frames_by_zone_map: 0,
                cold_bytes_fetched: 0,
                hydrated_blobs,
                hot_events_read,
            });
        }

        let manifest = self.load_manifest_for_head(&head).await?;
        let plan = plan_archive_read(
            head.archived_seq,
            manifest.as_deref(),
            after_seq,
            filter_types,
        );

        match plan {
            ArchiveReadPlan::HotSqlOnly { hot_after_seq } => {
                let hot = if hot_after_seq >= head.applied_seq {
                    Vec::new()
                } else {
                    self.storage.list_thread_events(key, hot_after_seq).await?
                };
                let hot_events_read = hot.len();
                let mut filtered = apply_type_filter(hot, filter_types);
                let hydrated_blobs = if hydrate_blobs {
                    self.hydrate_event_payloads(&mut filtered).await?
                } else {
                    0
                };
                Ok(TieredReadOutcome {
                    events: filtered,
                    cold_segments_fetched: 0,
                    skipped_segments_by_zone_map: 0,
                    cold_frames_fetched: 0,
                    skipped_frames_by_zone_map: 0,
                    cold_bytes_fetched: 0,
                    hydrated_blobs,
                    hot_events_read,
                })
            }
            ArchiveReadPlan::ColdThenHot {
                segments_to_fetch,
                hot_after_seq,
                skipped_segments_by_zone_map,
            } => {
                let mut merged: BTreeMap<u64, SessionEventRecord> = BTreeMap::new();
                let mut cold_segments_fetched = 0usize;
                let mut cold_frames_fetched = 0usize;
                let mut skipped_frames_by_zone_map = 0usize;
                let mut cold_bytes_fetched = 0u64;

                enum ColdFetchJob {
                    SeekableSpan {
                        blob_key: String,
                        span: openma_core::pomdp::ByteRangeFetch,
                    },
                    WholeSegment {
                        seg: openma_core::pomdp::ColdSegmentDescriptor,
                    },
                }

                let mut jobs: Vec<ColdFetchJob> = Vec::new();
                for seg in &segments_to_fetch {
                    if seg.encoding == ColdSegmentEncoding::SeekableZstd && !seg.frames.is_empty() {
                        let (spans, skipped_frames) =
                            plan_segment_frame_ranges(seg, after_seq, filter_types);
                        skipped_frames_by_zone_map += skipped_frames;
                        if spans.is_empty() {
                            continue;
                        }
                        cold_segments_fetched += 1;
                        for span in spans {
                            jobs.push(ColdFetchJob::SeekableSpan {
                                blob_key: seg.blob_key.clone(),
                                span,
                            });
                        }
                    } else {
                        cold_segments_fetched += 1;
                        jobs.push(ColdFetchJob::WholeSegment { seg: seg.clone() });
                    }
                }

                // Execute all planned Range GETs / segment GETs concurrently (eliminates multi-segment RTT waterfall)
                let blobs = Arc::clone(&self.blobs);
                let job_results: Vec<(Vec<SessionEventRecord>, usize, u64)> =
                    stream::iter(jobs)
                        .map(|job| {
                            let blobs = Arc::clone(&blobs);
                            async move {
                                match job {
                                    ColdFetchJob::SeekableSpan { blob_key, span } => {
                                        let span_bytes = blobs
                                            .get_blob_range(
                                                &blob_key,
                                                span.byte_offset,
                                                span.byte_len,
                                            )
                                            .await?
                                            .ok_or_else(|| {
                                                StorageError::NotFound(format!(
                                                    "cold segment {blob_key}"
                                                ))
                                            })?;
                                        if span_bytes.len() as u64 != span.byte_len {
                                            return Err(StorageError::Backend(format!(
                                                "short range read for {blob_key}: expected {} bytes, got {}",
                                                span.byte_len,
                                                span_bytes.len()
                                            )));
                                        }
                                        let bytes_len = span_bytes.len() as u64;
                                        let mut out_evs = Vec::new();
                                        let mut frames_decoded = 0usize;
                                        for frame in &span.frames {
                                            let rel_start =
                                                (frame.byte_offset - span.byte_offset) as usize;
                                            let rel_end =
                                                rel_start + (frame.compressed_size as usize);
                                            let slice = span_bytes
                                                .get(rel_start..rel_end)
                                                .ok_or_else(|| {
                                                    StorageError::Backend(format!(
                                                        "frame {} bounds out of range in {blob_key}",
                                                        frame.frame_index
                                                    ))
                                                })?;
                                            frames_decoded += 1;
                                            let decoded = decode_zstd_frame_jsonl(
                                                slice,
                                                Some(&frame.compressed_digest_fnv128),
                                            )
                                            .map_err(|e| StorageError::Backend(e.to_string()))?;
                                            out_evs.extend(decoded);
                                        }
                                        Ok::<_, StorageError>((out_evs, frames_decoded, bytes_len))
                                    }
                                    ColdFetchJob::WholeSegment { seg } => {
                                        let bytes = blobs
                                            .get_blob(&seg.blob_key)
                                            .await?
                                            .ok_or_else(|| {
                                                StorageError::NotFound(format!(
                                                    "cold segment {}",
                                                    seg.blob_key
                                                ))
                                            })?;
                                        let bytes_len = bytes.len() as u64;
                                        let decoded = decode_cold_segment(&bytes, &seg)
                                            .map_err(|e| StorageError::Backend(e.to_string()))?;
                                        Ok((decoded, 0usize, bytes_len))
                                    }
                                }
                            }
                        })
                        .buffer_unordered(MAX_PARALLEL_OSS_OPS)
                        .try_collect()
                        .await?;

                for (decoded, frames_cnt, bytes_len) in job_results {
                    cold_frames_fetched += frames_cnt;
                    cold_bytes_fetched = cold_bytes_fetched.saturating_add(bytes_len);
                    for ev in decoded {
                        if ev.thread_seq > after_seq && matches_filter(&ev.event_type, filter_types)
                        {
                            merged.insert(ev.thread_seq, ev);
                        }
                    }
                }

                // Northbound OSS-First fast path: if thread is fully archived/frozen
                // (`hot_after_seq >= head.applied_seq`), perform ZERO hot SQL event queries!
                let hot = if hot_after_seq >= head.applied_seq {
                    Vec::new()
                } else {
                    self.storage.list_thread_events(key, hot_after_seq).await?
                };
                let hot_events_read = hot.len();
                for ev in hot {
                    if ev.thread_seq > after_seq && matches_filter(&ev.event_type, filter_types) {
                        merged.insert(ev.thread_seq, ev);
                    }
                }

                let mut events: Vec<SessionEventRecord> = merged.into_values().collect();
                let hydrated_blobs = if hydrate_blobs {
                    self.hydrate_event_payloads(&mut events).await?
                } else {
                    0
                };

                Ok(TieredReadOutcome {
                    events,
                    cold_segments_fetched,
                    skipped_segments_by_zone_map,
                    cold_frames_fetched,
                    skipped_frames_by_zone_map,
                    cold_bytes_fetched,
                    hydrated_blobs,
                    hot_events_read,
                })
            }
        }
    }

    /// Reconstructs the Southbound compact active inference window `(base_seq, applied_seq]`,
    /// latest compaction summary, and deterministic `CompactionCheckpoint`:
    /// - Active hot thread (`archived_seq <= base_seq`): **0 cold object reads**!
    /// - Keeps oversized Claim-Check payloads compact (`hydrate_blobs = false`) so Southbound
    ///   inference strictly operates on bounded compacted window data.
    /// - Dormant frozen thread after wake-on-write (`archived_seq > base_seq`): lazily hydrates
    ///   ONLY the cold segment(s) covering `(base_seq, archived_seq]` + hot SQL tail.
    pub async fn hydrate_window_for_inference(
        &self,
        key: &ThreadKey,
    ) -> Result<HydratedInferenceWindow, StorageError> {
        let head = self.storage.read_head(key).await?;
        let read = self
            .read_thread_events_tiered_with_options(key, head.base_seq, None, false)
            .await?;
        let checkpoint = extract_latest_compaction_checkpoint(&read.events);
        let (summary, active_events) = slice_events_for_active_window(&read.events, head.base_seq);
        Ok(HydratedInferenceWindow {
            head,
            summary,
            checkpoint,
            active_events,
            cold_segments_fetched: read.cold_segments_fetched,
        })
    }

    /// Transparent multi-thread cross-session delta reader stitching cold segments + hot SQL
    /// (with lossless Claim-Check hydration enabled by default).
    pub async fn read_session_delta_tiered(
        &self,
        workspace_id: &str,
        session_id: &str,
        watermarks: &SessionWatermarkVector,
        filter_types: Option<&[String]>,
    ) -> Result<TieredReadOutcome, StorageError> {
        self.read_session_delta_tiered_with_options(
            workspace_id,
            session_id,
            watermarks,
            filter_types,
            true,
        )
        .await
    }

    /// Multi-thread cross-session delta reader with explicit `hydrate_blobs` control.
    pub async fn read_session_delta_tiered_with_options(
        &self,
        workspace_id: &str,
        session_id: &str,
        watermarks: &SessionWatermarkVector,
        filter_types: Option<&[String]>,
        hydrate_blobs: bool,
    ) -> Result<TieredReadOutcome, StorageError> {
        let heads = self
            .storage
            .list_session_threads(workspace_id, session_id)
            .await?;
        let mut tagged: Vec<(i64, SessionEventRecord)> = Vec::new();
        let mut cold_segments_fetched = 0usize;
        let mut skipped_segments_by_zone_map = 0usize;
        let mut cold_frames_fetched = 0usize;
        let mut skipped_frames_by_zone_map = 0usize;
        let mut cold_bytes_fetched = 0u64;
        let mut hydrated_blobs = 0usize;
        let mut hot_events_read = 0usize;

        for head in heads {
            let after_seq = watermarks.seq_for(&head.thread_id);
            if after_seq >= head.applied_seq {
                continue;
            }
            let key = ThreadKey::new(workspace_id, session_id, &head.thread_id);
            let res = self
                .read_thread_events_tiered_with_options(&key, after_seq, filter_types, hydrate_blobs)
                .await?;
            cold_segments_fetched += res.cold_segments_fetched;
            skipped_segments_by_zone_map += res.skipped_segments_by_zone_map;
            cold_frames_fetched += res.cold_frames_fetched;
            skipped_frames_by_zone_map += res.skipped_frames_by_zone_map;
            cold_bytes_fetched = cold_bytes_fetched.saturating_add(res.cold_bytes_fetched);
            hydrated_blobs += res.hydrated_blobs;
            hot_events_read += res.hot_events_read;
            let mut eff_ts = i64::MIN;
            for ev in res.events {
                eff_ts = eff_ts.max(ev.created_at_ms);
                tagged.push((eff_ts, ev));
            }
        }
        tagged.sort_by(|(ta, a), (tb, b)| {
            ta.cmp(tb)
                .then_with(|| a.thread_id.cmp(&b.thread_id))
                .then_with(|| a.thread_seq.cmp(&b.thread_seq))
                .then_with(|| a.event_id.cmp(&b.event_id))
        });
        Ok(TieredReadOutcome {
            events: tagged.into_iter().map(|(_, ev)| ev).collect(),
            cold_segments_fetched,
            skipped_segments_by_zone_map,
            cold_frames_fetched,
            skipped_frames_by_zone_map,
            cold_bytes_fetched,
            hydrated_blobs,
            hot_events_read,
        })
    }

    /// Sweeps quiescent idle threads (`updated_at_ms <= idle_before_ms`) and executes
    /// Dormant Full Cold Freeze -> physical GC (leaving 0 hot SQL rows per frozen thread).
    /// Concurrent user writes safely trip CAS conflict and are skipped without error.
    pub async fn sweep_dormant_threads(
        &self,
        idle_before_ms: i64,
        now_ms: i64,
        limit: usize,
    ) -> Result<Vec<OffloadOutcome>, StorageError> {
        let candidates = self
            .storage
            .list_dormant_freeze_candidates(idle_before_ms, limit)
            .await?;
        let mut outcomes = Vec::new();
        for (key, _head) in candidates {
            match self.freeze_dormant_thread(&key, now_ms).await {
                Ok(Some(out)) => outcomes.push(out),
                Ok(None) | Err(StorageError::CasConflict { .. }) => {
                    // Thread became active concurrently; skip cleanly without failing sweep.
                }
                Err(e) => return Err(e),
            }
        }
        Ok(outcomes)
    }

    async fn load_manifest_for_head(
        &self,
        head: &SessionThreadHead,
    ) -> Result<Option<Arc<ThreadArchiveManifest>>, StorageError> {
        let Some(manifest_key) = head.archive_manifest_key.as_deref() else {
            return Ok(None);
        };
        if let Some(cached) = self.manifest_cache.get(manifest_key) {
            return Ok(Some(cached));
        }
        let bytes = self
            .blobs
            .get_blob(manifest_key)
            .await?
            .ok_or_else(|| StorageError::NotFound(format!("archive manifest {manifest_key}")))?;
        let manifest: ThreadArchiveManifest = serde_json::from_slice(&bytes)
            .map_err(|e| StorageError::Backend(format!("corrupt archive manifest: {e}")))?;
        manifest
            .validate()
            .map_err(|e| StorageError::Backend(format!("invalid archive manifest: {e}")))?;
        let arc = Arc::new(manifest);
        self.manifest_cache
            .insert(manifest_key.to_string(), Arc::clone(&arc));
        Ok(Some(arc))
    }

    async fn execute_offload(
        &self,
        key: &ThreadKey,
        head: &SessionThreadHead,
        target_seq: u64,
        operation: TieringOperation,
        now_ms: i64,
    ) -> Result<OffloadOutcome, StorageError> {
        verify_event_log_tiering_rv(
            operation,
            head.applied_seq,
            head.settled_seq,
            head.calls_settled_seq,
            head.base_seq,
            head.archived_seq,
            target_seq,
            head.open_calls_count,
            &head.phase,
        )
        .map_err(|e| StorageError::CasConflict {
            entity: "event_log_tiering_rv",
            detail: e.to_string(),
        })?;

        let hot_events = self
            .storage
            .list_thread_events(key, head.archived_seq)
            .await?;
        let slice: Vec<SessionEventRecord> = hot_events
            .into_iter()
            .filter(|ev| ev.thread_seq > head.archived_seq && ev.thread_seq <= target_seq)
            .collect();
        if slice.is_empty() {
            return Err(StorageError::CasConflict {
                entity: "session_events",
                detail: format!(
                    "no hot events available for offload range ({}, {}]",
                    head.archived_seq, target_seq
                ),
            });
        }
        let from_seq = slice[0].thread_seq;
        let to_seq = slice[slice.len() - 1].thread_seq;
        if from_seq != head.archived_seq + 1 || to_seq != target_seq {
            return Err(StorageError::CasConflict {
                entity: "session_events",
                detail: format!(
                    "non-contiguous hot slice [{from_seq}..={to_seq}] for expected ({}..={target_seq}]",
                    head.archived_seq
                ),
            });
        }

        // Step 1: Upload immutable cold segment BEFORE touching SQL (`archived_seq <= oss_uploaded_seq`).
        // Uses standard RFC 8878 Seekable Zstd (`.jsonl.zst`) when `cold-zstd` is enabled, with
        // automatic fallback to uncompressed `.jsonl` for ultra-slim builds.
        let encoding = if cold_zstd_enabled() {
            ColdSegmentEncoding::SeekableZstd
        } else {
            ColdSegmentEncoding::Jsonl
        };
        let seg_key = cold_segment_blob_key_with_encoding(
            &key.workspace_id,
            &key.session_id,
            &key.thread_id,
            from_seq,
            to_seq,
            encoding,
        );
        let (seg_bytes, seg_desc) = match encoding {
            ColdSegmentEncoding::SeekableZstd => encode_cold_segment_seekable_zstd(
                &slice,
                &seg_key,
                self.frame_target_bytes,
                self.frame_max_events,
            ),
            ColdSegmentEncoding::Jsonl => encode_cold_segment_jsonl(&slice, &seg_key),
        }
        .map_err(|e| StorageError::Backend(e.to_string()))?;
        let compressed_size_bytes = seg_desc.size_bytes;
        let uncompressed_size_bytes = seg_desc.uncompressed_size_bytes;
        let frame_count = seg_desc.frames.len();
        let seg_digest = seg_desc.digest_fnv128.clone();

        // Build updated immutable Zone-Map manifest snapshot pinned to `target_seq`
        let mut manifest = match self.load_manifest_for_head(head).await? {
            Some(m) => (*m).clone(),
            None => ThreadArchiveManifest::empty(
                &key.workspace_id,
                &key.session_id,
                &key.thread_id,
                now_ms,
            ),
        };
        manifest
            .append_segment(seg_desc, now_ms)
            .map_err(|e| StorageError::Backend(e.to_string()))?;
        let manifest_key = archive_manifest_blob_key(
            &key.workspace_id,
            &key.session_id,
            &key.thread_id,
            target_seq,
        );
        let manifest_bytes = serde_json::to_vec(&manifest)
            .map_err(|e| StorageError::Backend(format!("serialize manifest failed: {e}")))?;
        let manifest_digest = fnv128_hex(&manifest_bytes);

        // Upload immutable cold segment + immutable manifest CONCURRENTLY BEFORE touching SQL
        // (`archived_seq <= oss_uploaded_seq`, INV-S14; if either PUT fails, SQL CAS never runs!).
        try_join(
            self.blobs.put_blob(&seg_key, seg_bytes, &seg_digest),
            self.blobs
                .put_blob(&manifest_key, manifest_bytes, &manifest_digest),
        )
        .await?;
        self.manifest_cache
            .insert(manifest_key.clone(), Arc::new(manifest));

        // Step 3: Atomic SQL CAS advancing `archived_seq` + `archive_manifest_key`
        let allow_dormant_freeze = operation == TieringOperation::DormantFullFreeze;
        let next_head = self
            .storage
            .commit_archive_watermark(
                key,
                head.archived_seq,
                target_seq,
                &manifest_key,
                allow_dormant_freeze,
                now_ms,
            )
            .await?;

        // Step 4: Physical hot-table GC (`thread_seq <= session_threads.archived_seq`)
        let gc_deleted_rows = self.storage.gc_archived_events(key).await?;

        Ok(OffloadOutcome {
            operation,
            archived_from_seq: from_seq,
            archived_to_seq: to_seq,
            archived_events: slice.len() as u64,
            segment_blob_key: seg_key,
            manifest_blob_key: manifest_key,
            gc_deleted_rows,
            encoding,
            compressed_size_bytes,
            uncompressed_size_bytes,
            frame_count,
            head: next_head,
        })
    }
}

fn matches_filter(event_type: &str, filter_types: Option<&[String]>) -> bool {
    let Some(types) = filter_types else {
        return true;
    };
    if types.is_empty() {
        return true;
    }
    types.iter().any(|t| t == event_type)
}

fn apply_type_filter(
    events: Vec<SessionEventRecord>,
    filter_types: Option<&[String]>,
) -> Vec<SessionEventRecord> {
    let Some(types) = filter_types else {
        return events;
    };
    if types.is_empty() {
        return events;
    }
    events
        .into_iter()
        .filter(|e| types.iter().any(|t| t == &e.event_type))
        .collect()
}
