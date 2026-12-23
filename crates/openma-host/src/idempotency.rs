//! Outer HTTP Idempotency store (`http_idempotency`), strictly outside Pure Kernel `session_events`.
//!
//! Same `Idempotency-Key` + same request hash -> replays cached status/body (`Idempotency-Replayed: true`).
//! Same `Idempotency-Key` + mismatched request hash -> returns `409 Conflict`.
//! Enforces both TTL expiration and a bounded entry cap so long-running hosts never OOM.

use std::collections::{BTreeMap, VecDeque};
use std::time::{SystemTime, UNIX_EPOCH};

use axum::http::StatusCode;
use tokio::sync::RwLock;

use crate::auth::sha256_hex;

type IdemKey = (String, String, String, String);

const DEFAULT_IDEM_TTL_MS: i64 = 86_400_000; // 24 hours
const DEFAULT_IDEM_MAX_ENTRIES: usize = 10_000;

#[derive(Debug, Clone)]
pub struct CachedIdemResponse {
    pub request_hash: String,
    pub status: StatusCode,
    pub body: serde_json::Value,
    pub created_at_ms: i64,
}

#[derive(Debug, Clone)]
pub enum IdemLookup {
    Miss,
    Replay(CachedIdemResponse),
    Conflict,
}

#[derive(Debug, Default)]
struct IdemInner {
    entries: BTreeMap<IdemKey, CachedIdemResponse>,
    order: VecDeque<(i64, IdemKey)>,
}

#[derive(Debug)]
pub struct HttpIdempotencyStore {
    inner: RwLock<IdemInner>,
    ttl_ms: i64,
    max_entries: usize,
}

impl Default for HttpIdempotencyStore {
    fn default() -> Self {
        Self::with_limits(DEFAULT_IDEM_TTL_MS, DEFAULT_IDEM_MAX_ENTRIES)
    }
}

impl HttpIdempotencyStore {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn with_limits(ttl_ms: i64, max_entries: usize) -> Self {
        Self {
            inner: RwLock::new(IdemInner::default()),
            ttl_ms: ttl_ms.max(1),
            max_entries: max_entries.max(1),
        }
    }

    fn now_ms() -> i64 {
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_millis() as i64)
            .unwrap_or(0)
    }

    pub fn fingerprint(body: &serde_json::Value) -> String {
        sha256_hex(&body.to_string())
    }

    pub async fn lookup(
        &self,
        workspace_id: &str,
        method: &str,
        path: &str,
        idem_key: &str,
        request_hash: &str,
    ) -> IdemLookup {
        let now = Self::now_ms();
        let guard = self.inner.read().await;
        let k = (
            workspace_id.to_string(),
            method.to_string(),
            path.to_string(),
            idem_key.to_string(),
        );
        match guard.entries.get(&k) {
            None => IdemLookup::Miss,
            Some(cached) if now.saturating_sub(cached.created_at_ms) > self.ttl_ms => {
                IdemLookup::Miss
            }
            Some(cached) if cached.request_hash == request_hash => {
                IdemLookup::Replay(cached.clone())
            }
            Some(_) => IdemLookup::Conflict,
        }
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn store(
        &self,
        workspace_id: &str,
        method: &str,
        path: &str,
        idem_key: &str,
        request_hash: String,
        status: StatusCode,
        body: serde_json::Value,
    ) {
        let now = Self::now_ms();
        let key = (
            workspace_id.to_string(),
            method.to_string(),
            path.to_string(),
            idem_key.to_string(),
        );
        let mut guard = self.inner.write().await;

        // 1. Evict expired entries from the front of insertion order
        while let Some((ts, _)) = guard.order.front() {
            if now.saturating_sub(*ts) > self.ttl_ms {
                if let Some((evict_ts, evict_key)) = guard.order.pop_front() {
                    if guard
                        .entries
                        .get(&evict_key)
                        .map(|e| e.created_at_ms == evict_ts)
                        .unwrap_or(false)
                    {
                        guard.entries.remove(&evict_key);
                    }
                }
            } else {
                break;
            }
        }

        // 2. Enforce strict capacity bound so memory usage stays O(max_entries)
        while guard.entries.len() >= self.max_entries && !guard.entries.contains_key(&key) {
            let Some((evict_ts, evict_key)) = guard.order.pop_front() else {
                break;
            };
            if guard
                .entries
                .get(&evict_key)
                .map(|e| e.created_at_ms == evict_ts)
                .unwrap_or(false)
            {
                guard.entries.remove(&evict_key);
            }
        }

        guard.entries.insert(
            key.clone(),
            CachedIdemResponse {
                request_hash,
                status,
                body,
                created_at_ms: now,
            },
        );
        guard.order.push_back((now, key));
    }

    pub async fn len(&self) -> usize {
        self.inner.read().await.entries.len()
    }

    pub async fn is_empty(&self) -> bool {
        self.inner.read().await.entries.is_empty()
    }
}
