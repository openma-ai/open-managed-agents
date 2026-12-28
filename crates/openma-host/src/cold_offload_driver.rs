//! Ring 3 Tokio Parallel Cold Offload Driver powered directly by ILVM `cold_offload_pipeline_v1`
//! (`spec/protocols/kernel/cold_offload_pipeline.ilvm`).
//!
//! Uses ILVM's `quorum(2 of 2)` structured concurrency (`cold_offload_pipeline_v1_tokio::drive_tokio`)
//! to upload immutable `ColdSegment` (`.jsonl.zst` Seekable Zstd or `.jsonl`) and immutable
//! `ArchiveManifest` concurrently BEFORE Southbound SQL CAS (`INV-S14` / `INV-S18`), canceling the
//! sibling PUT and refusing SQL CAS/GC fail-closed (`NeedsHeal`) if either upload fails.

use std::sync::{Arc, Mutex};

use openma_core::generated::cold_offload_pipeline_v1::{
    ArtifactSlot, ColdOffloadPipeline, Effect, EffectOutcome, Input, Machine, OffloadPhase,
    OnViolation, OpaqueTypes, PrepareErr,
};
use openma_core::pomdp::tiering::{
    ColdSegmentEncoding, DEFAULT_SEEKABLE_FRAME_MAX_EVENTS, DEFAULT_SEEKABLE_FRAME_TARGET_BYTES,
    ThreadArchiveManifest, TieringOperation, archive_manifest_blob_key,
    cold_segment_blob_key_with_encoding, cold_zstd_enabled, encode_cold_segment_jsonl,
    encode_cold_segment_seekable_zstd, fnv128_hex, verify_event_log_tiering_rv,
};
use openma_core::protocol::{SessionEventRecord, SessionThreadHead};
use openma_storage::blob::BlobStorePort;
use openma_storage::tiering::{ImmutableManifestCache, OffloadOutcome};
use openma_storage::{StorageError, StoragePort, ThreadKey};

use crate::generated::cold_offload_pipeline_v1_tokio::{
    ColdOffloadPipelineAsyncPort, drive_tokio,
};

/// Strongly-typed Ring 3 opaque payload bindings for `cold_offload_pipeline_v1::Machine`.
#[derive(Debug, Clone)]
pub struct HostOffloadOpaques;

#[derive(Debug, Clone)]
pub struct PreparedColdArtifact {
    pub head: SessionThreadHead,
    pub operation: TieringOperation,
    pub from_seq: u64,
    pub to_seq: u64,
    pub target_seq: u64,
    pub archived_events: usize,
    pub encoding: ColdSegmentEncoding,
    pub compressed_size_bytes: u64,
    pub uncompressed_size_bytes: u64,
    pub frame_count: usize,
    pub seg_key: String,
    pub seg_bytes: Vec<u8>,
    pub seg_digest: String,
    pub manifest_key: String,
    pub manifest_bytes: Vec<u8>,
    pub manifest_digest: String,
    pub manifest: ThreadArchiveManifest,
}

impl OpaqueTypes for HostOffloadOpaques {
    type SegmentArtifact = PreparedColdArtifact;
    type ArchiveReceipt = OffloadOutcome;
}

/// Result of executing one ILVM-driven `cold_offload_pipeline_v1` run on Rust Tokio.
#[derive(Debug, Clone)]
pub struct ColdOffloadExecution {
    pub phase: OffloadPhase,
    pub outcome: Option<OffloadOutcome>,
    pub cas_commits: u64,
    pub steps: usize,
}

/// Thin Tokio `ColdOffloadPipelineAsyncPort` bridging ILVM `quorum(2 of 2)` upload & CAS effects
/// to `StoragePort`, `BlobStorePort`, and `ImmutableManifestCache`.
pub struct HostColdOffloadPort {
    storage: Arc<dyn StoragePort>,
    blobs: Arc<dyn BlobStorePort>,
    manifest_cache: Arc<ImmutableManifestCache>,
    key: ThreadKey,
    operation: TieringOperation,
    now_ms: i64,
    frame_target_bytes: usize,
    frame_max_events: usize,
    last_error: Mutex<Option<StorageError>>,
}

impl HostColdOffloadPort {
    pub fn new(
        storage: Arc<dyn StoragePort>,
        blobs: Arc<dyn BlobStorePort>,
        manifest_cache: Arc<ImmutableManifestCache>,
        key: ThreadKey,
        operation: TieringOperation,
        now_ms: i64,
    ) -> Self {
        Self {
            storage,
            blobs,
            manifest_cache,
            key,
            operation,
            now_ms,
            frame_target_bytes: DEFAULT_SEEKABLE_FRAME_TARGET_BYTES,
            frame_max_events: DEFAULT_SEEKABLE_FRAME_MAX_EVENTS,
            last_error: Mutex::new(None),
        }
    }

    fn record_error(&self, err: StorageError) {
        if let Ok(mut slot) = self.last_error.lock()
            && slot.is_none()
        {
            *slot = Some(err);
        }
    }

    pub fn take_last_error(&self) -> Option<StorageError> {
        self.last_error.lock().ok().and_then(|mut s| s.take())
    }

    pub fn with_seekable_frame_config(
        mut self,
        target_bytes: usize,
        max_events: usize,
    ) -> Self {
        self.frame_target_bytes = target_bytes.max(1024);
        self.frame_max_events = max_events.max(1);
        self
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
}

impl ColdOffloadPipelineAsyncPort<HostOffloadOpaques> for HostColdOffloadPort {
    async fn execute<'a>(
        &'a self,
        effect: Effect<HostOffloadOpaques>,
        _state: &'a ColdOffloadPipeline<HostOffloadOpaques>,
    ) -> EffectOutcome<HostOffloadOpaques> {
        match effect {
            Effect::PrepareOffloadArtifact => {
                let head = match self.storage.read_head(&self.key).await {
                    Ok(h) => h,
                    Err(e) => {
                        self.record_error(e);
                        return EffectOutcome::Ambiguous;
                    }
                };
                if head.open_calls_count > 0 {
                    return EffectOutcome::PrepareOffloadArtifactRejected(
                        PrepareErr::OpenCallsActive,
                    );
                }
                let target_seq = match self.operation {
                    TieringOperation::ActivePrefixOffload => head
                        .base_seq
                        .min(head.settled_seq)
                        .min(head.calls_settled_seq),
                    TieringOperation::DormantFullFreeze => {
                        if head.phase != "idle"
                            || head.settled_seq != head.applied_seq
                            || head.calls_settled_seq != head.applied_seq
                        {
                            return EffectOutcome::PrepareOffloadArtifactRejected(
                                PrepareErr::NotQuiescent,
                            );
                        }
                        head.applied_seq
                    }
                };
                if target_seq <= head.archived_seq {
                    return EffectOutcome::PrepareOffloadArtifactRejected(
                        PrepareErr::NothingToOffload,
                    );
                }
                if verify_event_log_tiering_rv(
                    self.operation,
                    head.applied_seq,
                    head.settled_seq,
                    head.calls_settled_seq,
                    head.base_seq,
                    head.archived_seq,
                    target_seq,
                    head.open_calls_count,
                    &head.phase,
                )
                .is_err()
                {
                    return EffectOutcome::PrepareOffloadArtifactRejected(
                        PrepareErr::NotQuiescent,
                    );
                }

                let hot_events = match self
                    .storage
                    .list_thread_events(&self.key, head.archived_seq)
                    .await
                {
                    Ok(evs) => evs,
                    Err(e) => {
                        self.record_error(e);
                        return EffectOutcome::Ambiguous;
                    }
                };
                let slice: Vec<SessionEventRecord> = hot_events
                    .into_iter()
                    .filter(|ev| ev.thread_seq > head.archived_seq && ev.thread_seq <= target_seq)
                    .collect();
                if slice.is_empty() {
                    return EffectOutcome::PrepareOffloadArtifactRejected(
                        PrepareErr::NothingToOffload,
                    );
                }
                let from_seq = slice[0].thread_seq;
                let to_seq = slice[slice.len() - 1].thread_seq;
                if from_seq != head.archived_seq + 1 || to_seq != target_seq {
                    return EffectOutcome::Ambiguous;
                }

                let encoding = if cold_zstd_enabled() {
                    ColdSegmentEncoding::SeekableZstd
                } else {
                    ColdSegmentEncoding::Jsonl
                };
                let seg_key = cold_segment_blob_key_with_encoding(
                    &self.key.workspace_id,
                    &self.key.session_id,
                    &self.key.thread_id,
                    from_seq,
                    to_seq,
                    encoding,
                );
                let encoded = match encoding {
                    ColdSegmentEncoding::SeekableZstd => encode_cold_segment_seekable_zstd(
                        &slice,
                        &seg_key,
                        self.frame_target_bytes,
                        self.frame_max_events,
                    ),
                    ColdSegmentEncoding::Jsonl => encode_cold_segment_jsonl(&slice, &seg_key),
                };
                let Ok((seg_bytes, seg_desc)) = encoded else {
                    return EffectOutcome::Ambiguous;
                };
                let compressed_size_bytes = seg_desc.size_bytes;
                let uncompressed_size_bytes = seg_desc.uncompressed_size_bytes;
                let frame_count = seg_desc.frames.len();
                let seg_digest = seg_desc.digest_fnv128.clone();

                let mut manifest = match self.load_manifest_for_head(&head).await {
                    Ok(Some(m)) => (*m).clone(),
                    Ok(None) => ThreadArchiveManifest::empty(
                        &self.key.workspace_id,
                        &self.key.session_id,
                        &self.key.thread_id,
                        self.now_ms,
                    ),
                    Err(e) => {
                        self.record_error(e);
                        return EffectOutcome::Ambiguous;
                    }
                };
                if manifest.append_segment(seg_desc, self.now_ms).is_err() {
                    return EffectOutcome::Ambiguous;
                }
                let manifest_key = archive_manifest_blob_key(
                    &self.key.workspace_id,
                    &self.key.session_id,
                    &self.key.thread_id,
                    target_seq,
                );
                let Ok(manifest_bytes) = serde_json::to_vec(&manifest) else {
                    return EffectOutcome::Ambiguous;
                };
                let manifest_digest = fnv128_hex(&manifest_bytes);

                EffectOutcome::PrepareOffloadArtifactOk(PreparedColdArtifact {
                    head,
                    operation: self.operation,
                    from_seq,
                    to_seq,
                    target_seq,
                    archived_events: slice.len(),
                    encoding,
                    compressed_size_bytes,
                    uncompressed_size_bytes,
                    frame_count,
                    seg_key,
                    seg_bytes,
                    seg_digest,
                    manifest_key,
                    manifest_bytes,
                    manifest_digest,
                    manifest,
                })
            }

            // Executed concurrently via ILVM `quorum(2 of 2)` BEFORE SQL CAS (INV-S14 / INV-S18)!
            Effect::PutColdArtifact { slot, art } => {
                let res = match slot {
                    ArtifactSlot::ColdSegment => {
                        self.blobs
                            .put_blob(&art.seg_key, art.seg_bytes, &art.seg_digest)
                            .await
                    }
                    ArtifactSlot::ArchiveManifest => {
                        let put_res = self
                            .blobs
                            .put_blob(&art.manifest_key, art.manifest_bytes, &art.manifest_digest)
                            .await;
                        if put_res.is_ok() {
                            self.manifest_cache
                                .insert(art.manifest_key, Arc::new(art.manifest));
                        }
                        put_res
                    }
                };
                match res {
                    Ok(_) => EffectOutcome::PutColdArtifactOk,
                    Err(e) => {
                        self.record_error(e);
                        EffectOutcome::Ambiguous
                    }
                }
            }

            Effect::CommitArchiveAndGc { art } => {
                let allow_dormant_freeze = art.operation == TieringOperation::DormantFullFreeze;
                let updated_head = match self
                    .storage
                    .commit_archive_watermark(
                        &self.key,
                        art.head.archived_seq,
                        art.target_seq,
                        &art.manifest_key,
                        allow_dormant_freeze,
                        self.now_ms,
                    )
                    .await
                {
                    Ok(h) => h,
                    Err(err @ StorageError::CasConflict { .. }) => {
                        self.record_error(err);
                        return EffectOutcome::Rejected;
                    }
                    Err(e) => {
                        self.record_error(e);
                        return EffectOutcome::Ambiguous;
                    }
                };
                let gc_deleted_rows = match self.storage.gc_archived_events(&self.key).await {
                    Ok(n) => n,
                    Err(e) => {
                        self.record_error(e);
                        return EffectOutcome::Ambiguous;
                    }
                };
                EffectOutcome::CommitArchiveAndGcOk(OffloadOutcome {
                    operation: art.operation,
                    archived_from_seq: art.from_seq,
                    archived_to_seq: art.to_seq,
                    archived_events: art.archived_events as u64,
                    segment_blob_key: art.seg_key,
                    manifest_blob_key: art.manifest_key,
                    encoding: art.encoding,
                    compressed_size_bytes: art.compressed_size_bytes,
                    uncompressed_size_bytes: art.uncompressed_size_bytes,
                    frame_count: art.frame_count,
                    gc_deleted_rows,
                    head: updated_head,
                })
            }
        }
    }
}

/// Drives ONE parallel `quorum(2 of 2)` cold offload pipeline via ILVM `cold_offload_pipeline_v1_tokio`
/// under `OnViolation::FailFast`.
pub async fn execute_ilvm_cold_offload(
    port: &HostColdOffloadPort,
) -> Result<ColdOffloadExecution, &'static str> {
    let mut machine = Machine::<HostOffloadOpaques>::with_opaques();
    let drive_out = drive_tokio(
        &mut machine,
        Input::StartRunOffload,
        port,
        16,
        OnViolation::FailFast,
    )
    .await?;

    Ok(ColdOffloadExecution {
        phase: machine.state.phase,
        outcome: machine.state.receipt,
        cas_commits: machine.state.cas_commits,
        steps: drive_out.steps,
    })
}

/// High-level `StorageError`-preserving wrapper over `execute_ilvm_cold_offload` for Ring 3
/// HTTP routes and `EpisodeController` compaction/freeze paths.
pub async fn offload_thread_via_ilvm(
    storage: Arc<dyn StoragePort>,
    blobs: Arc<dyn BlobStorePort>,
    manifest_cache: Arc<ImmutableManifestCache>,
    key: ThreadKey,
    operation: TieringOperation,
    now_ms: i64,
) -> Result<Option<OffloadOutcome>, StorageError> {
    let port = HostColdOffloadPort::new(storage, blobs, manifest_cache, key, operation, now_ms);
    let exec = execute_ilvm_cold_offload(&port)
        .await
        .map_err(|msg| StorageError::Backend(format!("ilvm cold_offload_pipeline invariant: {msg}")))?;
    match exec.phase {
        OffloadPhase::Completed => Ok(exec.outcome),
        OffloadPhase::Noop => Ok(None),
        OffloadPhase::NeedsHeal => Err(port.take_last_error().unwrap_or_else(|| {
            StorageError::Backend("cold offload pipeline entered NeedsHeal".to_string())
        })),
        other => Err(StorageError::Backend(format!(
            "cold offload pipeline ended in unexpected non-terminal phase {other:?}"
        ))),
    }
}

/// Sweeps dormant idle threads using ILVM `cold_offload_pipeline_v1` `quorum(2 of 2)` per candidate.
pub async fn sweep_dormant_threads_via_ilvm(
    storage: Arc<dyn StoragePort>,
    blobs: Arc<dyn BlobStorePort>,
    manifest_cache: Arc<ImmutableManifestCache>,
    idle_before_ms: i64,
    now_ms: i64,
    limit: usize,
) -> Result<Vec<OffloadOutcome>, StorageError> {
    let candidates = storage
        .list_dormant_freeze_candidates(idle_before_ms, limit)
        .await?;
    let mut outcomes = Vec::new();
    for (key, _head) in candidates {
        match offload_thread_via_ilvm(
            Arc::clone(&storage),
            Arc::clone(&blobs),
            Arc::clone(&manifest_cache),
            key,
            TieringOperation::DormantFullFreeze,
            now_ms,
        )
        .await
        {
            Ok(Some(out)) => outcomes.push(out),
            Ok(None) | Err(StorageError::CasConflict { .. }) => {
                // Thread became active concurrently; skip cleanly without failing sweep.
            }
            Err(e) => return Err(e),
        }
    }
    Ok(outcomes)
}
