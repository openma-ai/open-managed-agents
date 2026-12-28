//! End-to-end verification of ILVM `cold_offload_pipeline_v1` (`quorum(2 of 2)`) driving Ring 3
//! Rust Tokio (`cold_offload_pipeline_v1_tokio::drive_tokio`) over real `StoragePort` + `BlobStorePort`:
//!   1. Concurrent `ColdSegment` + `ArchiveManifest` PUT -> SQL CAS -> hot-table GC -> lossless readback
//!   2. Anti-vacuity partial upload failure: failing `ArchiveManifest` PUT aborts `quorum(2 of 2)`
//!      fail-closed into `NeedsHeal` with ZERO SQL watermark advances and ZERO GC deletions!

use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

use async_trait::async_trait;
use openma_core::generated::cold_offload_pipeline_v1::OffloadPhase;
use openma_core::pomdp::tiering::TieringOperation;
use openma_host::cold_offload_driver::{HostColdOffloadPort, execute_ilvm_cold_offload};
use openma_storage::blob::{BlobMeta, BlobStorePort, InMemoryBlobStore};
use openma_storage::memory::InMemoryStorage;
use openma_storage::tiering::{EventLogTieringService, ImmutableManifestCache};
use openma_storage::{NewEventInput, StorageError, StoragePort, ThreadKey};
use serde_json::json;

struct FaultInjectingBlobStore {
    inner: InMemoryBlobStore,
    fail_manifest_put: AtomicBool,
    put_calls: AtomicUsize,
}

#[async_trait]
impl BlobStorePort for FaultInjectingBlobStore {
    async fn put_blob(
        &self,
        key: &str,
        bytes: Vec<u8>,
        sha256: &str,
    ) -> Result<BlobMeta, StorageError> {
        self.put_calls.fetch_add(1, Ordering::SeqCst);
        if self.fail_manifest_put.load(Ordering::SeqCst) && key.contains("manifest-") {
            return Err(StorageError::Backend("injected manifest put failure".to_string()));
        }
        self.inner.put_blob(key, bytes, sha256).await
    }

    async fn get_blob(&self, key: &str) -> Result<Option<Vec<u8>>, StorageError> {
        self.inner.get_blob(key).await
    }

    async fn get_blob_range(
        &self,
        key: &str,
        offset: u64,
        length: u64,
    ) -> Result<Option<Vec<u8>>, StorageError> {
        self.inner.get_blob_range(key, offset, length).await
    }

    async fn head_blob(&self, key: &str) -> Result<Option<BlobMeta>, StorageError> {
        self.inner.head_blob(key).await
    }

    async fn delete_blob(&self, key: &str) -> Result<bool, StorageError> {
        self.inner.delete_blob(key).await
    }
}

async fn seed_settled_thread(storage: &Arc<dyn StoragePort>, key: &ThreadKey, count: usize) {
    storage.ensure_thread(key, 1_000).await.unwrap();
    let inputs: Vec<NewEventInput> = (1..=count)
        .map(|i| NewEventInput {
            event_id: format!("ev_{i}"),
            event_type: if i % 2 == 1 {
                "user.message".to_string()
            } else {
                "agent.message".to_string()
            },
            dedupe_key: None,
            payload: json!({
                "seq": i,
                "text": format!("seekable zstd payload #{i} ").repeat(12),
            }),
            is_user_input: true,
            created_at_ms: 1_000 + i as i64,
        })
        .collect();
    let (head, _) = storage
        .append_user_events(key, 0, &inputs, 1_100)
        .await
        .unwrap();
    let lease = storage
        .acquire_lease(key, 0, "seeder", 1_101, 30_000)
        .await
        .unwrap();
    storage
        .settle_thread(key, "seeder", lease.epoch, head.applied_seq, head.last_input_seq, 1_102)
        .await
        .unwrap();
}

#[tokio::test]
async fn ilvm_cold_offload_tokio_quorum_dormant_freeze_and_lossless_readback() {
    let storage: Arc<dyn StoragePort> = Arc::new(InMemoryStorage::new());
    let blobs_raw = Arc::new(FaultInjectingBlobStore {
        inner: InMemoryBlobStore::new(),
        fail_manifest_put: AtomicBool::new(false),
        put_calls: AtomicUsize::new(0),
    });
    let blobs: Arc<dyn BlobStorePort> = blobs_raw.clone();
    let cache = Arc::new(ImmutableManifestCache::new(64));
    let key = ThreadKey::new("default", "sess_ilvm_offload", "main");
    seed_settled_thread(&storage, &key, 6).await;

    let port = HostColdOffloadPort::new(
        Arc::clone(&storage),
        Arc::clone(&blobs),
        Arc::clone(&cache),
        key.clone(),
        TieringOperation::DormantFullFreeze,
        2_000,
    );
    let exec = execute_ilvm_cold_offload(&port).await.unwrap();
    assert_eq!(exec.phase, OffloadPhase::Completed);
    assert_eq!(exec.cas_commits, 1);
    assert_eq!(blobs_raw.put_calls.load(Ordering::SeqCst), 2, "quorum(2 of 2) must upload segment + manifest");

    let out = exec.outcome.expect("offload outcome");
    assert_eq!(out.archived_from_seq, 1);
    assert_eq!(out.archived_to_seq, 6);
    assert_eq!(out.gc_deleted_rows, 6);
    // Hot SQL table now holds ZERO rows!
    assert_eq!(storage.list_thread_events(&key, 0).await.unwrap().len(), 0);

    // Lossless readback from cold Seekable Zstd archive via EventLogTieringService
    let svc = EventLogTieringService::new(Arc::clone(&storage), Arc::clone(&blobs))
        .with_manifest_cache(cache);
    let read = svc.read_thread_events_tiered(&key, 0, None).await.unwrap();
    assert_eq!(read.events.len(), 6);
    assert_eq!(read.events[5].thread_seq, 6);
    assert!(read.cold_segments_fetched >= 1);

    // Re-running offload when nothing new exists -> clean Noop with 0 PUTs!
    let noop_exec = execute_ilvm_cold_offload(&port).await.unwrap();
    assert_eq!(noop_exec.phase, OffloadPhase::Noop);
    assert!(noop_exec.outcome.is_none());
    assert_eq!(blobs_raw.put_calls.load(Ordering::SeqCst), 2);
}

#[tokio::test]
async fn ilvm_cold_offload_tokio_partial_quorum_failure_refuses_sql_cas_and_gc() {
    let storage: Arc<dyn StoragePort> = Arc::new(InMemoryStorage::new());
    let blobs_raw = Arc::new(FaultInjectingBlobStore {
        inner: InMemoryBlobStore::new(),
        fail_manifest_put: AtomicBool::new(true),
        put_calls: AtomicUsize::new(0),
    });
    let blobs: Arc<dyn BlobStorePort> = blobs_raw.clone();
    let cache = Arc::new(ImmutableManifestCache::new(64));
    let key = ThreadKey::new("default", "sess_ilvm_fail_quorum", "main");
    seed_settled_thread(&storage, &key, 4).await;

    let port = HostColdOffloadPort::new(
        Arc::clone(&storage),
        Arc::clone(&blobs),
        Arc::clone(&cache),
        key.clone(),
        TieringOperation::DormantFullFreeze,
        2_000,
    );
    let exec = execute_ilvm_cold_offload(&port).await.unwrap();

    // Anti-vacuity (`INV_COP_QUORUM_BEFORE_SQL_CAS` / `INV-S14`):
    // Even though ColdSegment succeeded, Manifest PUT failed -> quorum(2 of 2) failed ->
    // NeedsHeal with ZERO SQL watermark advances and ALL 4 hot rows preserved!
    assert_eq!(exec.phase, OffloadPhase::NeedsHeal);
    assert_eq!(exec.cas_commits, 0);
    assert!(exec.outcome.is_none());
    let head = storage.read_head(&key).await.unwrap();
    assert_eq!(head.archived_seq, 0);
    assert_eq!(storage.list_thread_events(&key, 0).await.unwrap().len(), 4);
}
