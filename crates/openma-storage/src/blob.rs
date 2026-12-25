//! Ring 2 Narrow `BlobStorePort` for immutable content-addressed blobs (`files`, `skill_versions`,
//! Claim-Check oversized event payloads, and cold compacted EventLog archive segments).
//!
//! Keeps `InMemoryBlobStore` 100% `wasm32`-clean while providing atomic `LocalFsBlobStore`
//! (write-temp + rename, strict path-traversal rejection) for single-binary & Docker hosts.

use std::collections::BTreeMap;
use std::sync::RwLock;

use async_trait::async_trait;

use crate::StorageError;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BlobMeta {
    pub key: String,
    pub sha256: String,
    pub size_bytes: u64,
}

/// Validates and normalizes a logical blob key (e.g. `ws_1/files/sha256_abc` or
/// `events/ws_1/sess_1/main/1-42.jsonl.zst`), strictly rejecting traversal (`..`), NUL,
/// backslashes, and leading slashes.
pub fn validate_blob_key(raw: &str) -> Result<String, StorageError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(StorageError::Backend("blob key cannot be empty".into()));
    }
    if trimmed.starts_with('/') || trimmed.contains('\\') || trimmed.contains('\0') {
        return Err(StorageError::Backend(format!(
            "invalid blob key `{raw}`: forbidden path character"
        )));
    }
    let mut parts = Vec::new();
    for seg in trimmed.split('/') {
        if seg.is_empty() || seg == "." || seg == ".." {
            return Err(StorageError::Backend(format!(
                "invalid blob key `{raw}`: forbidden segment `{seg}`"
            )));
        }
        parts.push(seg);
    }
    Ok(parts.join("/"))
}

/// Unified Ring 2 Object / Blob Storage Port (InMemory, LocalFs, S3/OSS/R2 adapters).
#[async_trait]
pub trait BlobStorePort: Send + Sync {
    async fn put_blob(
        &self,
        key: &str,
        bytes: Vec<u8>,
        sha256: &str,
    ) -> Result<BlobMeta, StorageError>;

    async fn get_blob(&self, key: &str) -> Result<Option<Vec<u8>>, StorageError>;

    async fn head_blob(&self, key: &str) -> Result<Option<BlobMeta>, StorageError>;

    async fn delete_blob(&self, key: &str) -> Result<bool, StorageError>;
}

/// Deterministic In-Memory `BlobStorePort` oracle (`wasm32`-clean, zero I/O).
#[derive(Debug, Default)]
pub struct InMemoryBlobStore {
    blobs: RwLock<BTreeMap<String, (Vec<u8>, String)>>,
}

impl InMemoryBlobStore {
    pub fn new() -> Self {
        Self::default()
    }
}

#[async_trait]
impl BlobStorePort for InMemoryBlobStore {
    async fn put_blob(
        &self,
        key: &str,
        bytes: Vec<u8>,
        sha256: &str,
    ) -> Result<BlobMeta, StorageError> {
        let norm = validate_blob_key(key)?;
        let size_bytes = bytes.len() as u64;
        let mut guard = self
            .blobs
            .write()
            .map_err(|_| StorageError::Backend("blob lock poisoned".into()))?;
        guard.insert(norm.clone(), (bytes, sha256.to_string()));
        Ok(BlobMeta {
            key: norm,
            sha256: sha256.to_string(),
            size_bytes,
        })
    }

    async fn get_blob(&self, key: &str) -> Result<Option<Vec<u8>>, StorageError> {
        let norm = validate_blob_key(key)?;
        let guard = self
            .blobs
            .read()
            .map_err(|_| StorageError::Backend("blob lock poisoned".into()))?;
        Ok(guard.get(&norm).map(|(b, _)| b.clone()))
    }

    async fn head_blob(&self, key: &str) -> Result<Option<BlobMeta>, StorageError> {
        let norm = validate_blob_key(key)?;
        let guard = self
            .blobs
            .read()
            .map_err(|_| StorageError::Backend("blob lock poisoned".into()))?;
        Ok(guard.get(&norm).map(|(b, sha)| BlobMeta {
            key: norm,
            sha256: sha.clone(),
            size_bytes: b.len() as u64,
        }))
    }

    async fn delete_blob(&self, key: &str) -> Result<bool, StorageError> {
        let norm = validate_blob_key(key)?;
        let mut guard = self
            .blobs
            .write()
            .map_err(|_| StorageError::Backend("blob lock poisoned".into()))?;
        Ok(guard.remove(&norm).is_some())
    }
}

/// Atomic local-filesystem `BlobStorePort` for single-machine / Docker hosts.
/// Writes to a sibling `.tmp` file before atomic `rename` so partial writes are never observable.
#[cfg(not(target_arch = "wasm32"))]
#[derive(Debug, Clone)]
pub struct LocalFsBlobStore {
    root: std::path::PathBuf,
}

#[cfg(not(target_arch = "wasm32"))]
impl LocalFsBlobStore {
    pub fn new(root: impl Into<std::path::PathBuf>) -> Result<Self, StorageError> {
        let root = root.into();
        std::fs::create_dir_all(&root)
            .map_err(|e| StorageError::Backend(format!("create blob root failed: {e}")))?;
        Ok(Self { root })
    }

    fn resolve_path(&self, key: &str) -> Result<(String, std::path::PathBuf), StorageError> {
        let norm = validate_blob_key(key)?;
        let mut full = self.root.clone();
        for seg in norm.split('/') {
            full.push(seg);
        }
        Ok((norm, full))
    }
}

#[cfg(not(target_arch = "wasm32"))]
#[async_trait]
impl BlobStorePort for LocalFsBlobStore {
    async fn put_blob(
        &self,
        key: &str,
        bytes: Vec<u8>,
        sha256: &str,
    ) -> Result<BlobMeta, StorageError> {
        let (norm, path) = self.resolve_path(key)?;
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)
                .map_err(|e| StorageError::Backend(format!("blob mkdir failed: {e}")))?;
        }
        let size_bytes = bytes.len() as u64;
        let tmp_name = format!(
            ".{}.tmp.{}",
            path.file_name()
                .and_then(|n| n.to_str())
                .unwrap_or("blob"),
            std::process::id()
        );
        let tmp_path = path.with_file_name(tmp_name);
        std::fs::write(&tmp_path, &bytes)
            .map_err(|e| StorageError::Backend(format!("blob write tmp failed: {e}")))?;
        std::fs::rename(&tmp_path, &path)
            .map_err(|e| StorageError::Backend(format!("blob atomic rename failed: {e}")))?;
        Ok(BlobMeta {
            key: norm,
            sha256: sha256.to_string(),
            size_bytes,
        })
    }

    async fn get_blob(&self, key: &str) -> Result<Option<Vec<u8>>, StorageError> {
        let (_norm, path) = self.resolve_path(key)?;
        match std::fs::read(&path) {
            Ok(bytes) => Ok(Some(bytes)),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(e) => Err(StorageError::Backend(format!("blob read failed: {e}"))),
        }
    }

    async fn head_blob(&self, key: &str) -> Result<Option<BlobMeta>, StorageError> {
        let (norm, path) = self.resolve_path(key)?;
        match std::fs::metadata(&path) {
            Ok(meta) => Ok(Some(BlobMeta {
                key: norm,
                sha256: String::new(),
                size_bytes: meta.len(),
            })),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(e) => Err(StorageError::Backend(format!("blob stat failed: {e}"))),
        }
    }

    async fn delete_blob(&self, key: &str) -> Result<bool, StorageError> {
        let (_norm, path) = self.resolve_path(key)?;
        match std::fs::remove_file(&path) {
            Ok(()) => Ok(true),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(false),
            Err(e) => Err(StorageError::Backend(format!("blob delete failed: {e}"))),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn blob_store_rejects_traversal_and_roundtrips_in_memory_and_local_fs() {
        assert!(validate_blob_key("../etc/passwd").is_err());
        assert!(validate_blob_key("/abs/path").is_err());
        assert!(validate_blob_key("ws//double").is_err());
        assert_eq!(
            validate_blob_key("ws_1/files/abc123").unwrap(),
            "ws_1/files/abc123"
        );

        let mem = InMemoryBlobStore::new();
        let meta = mem
            .put_blob("ws_1/files/abc", b"hello blob".to_vec(), "sha_abc")
            .await
            .unwrap();
        assert_eq!(meta.size_bytes, 10);
        assert_eq!(
            mem.get_blob("ws_1/files/abc").await.unwrap().as_deref(),
            Some(b"hello blob".as_slice())
        );
        assert!(mem.delete_blob("ws_1/files/abc").await.unwrap());
        assert!(mem.get_blob("ws_1/files/abc").await.unwrap().is_none());

        #[cfg(not(target_arch = "wasm32"))]
        {
            let dir = std::env::temp_dir().join(format!(
                "openma-v2-blob-test-{}",
                std::process::id()
            ));
            let _ = std::fs::remove_dir_all(&dir);
            let fs_store = LocalFsBlobStore::new(&dir).unwrap();
            let fs_meta = fs_store
                .put_blob("ws_1/events/1-42.jsonl", b"{\"ok\":true}\n".to_vec(), "sha_ev")
                .await
                .unwrap();
            assert_eq!(fs_meta.size_bytes, 12);
            assert_eq!(
                fs_store
                    .get_blob("ws_1/events/1-42.jsonl")
                    .await
                    .unwrap()
                    .as_deref(),
                Some(b"{\"ok\":true}\n".as_slice())
            );
            assert!(fs_store.delete_blob("ws_1/events/1-42.jsonl").await.unwrap());
            let _ = std::fs::remove_dir_all(&dir);
        }
    }
}
