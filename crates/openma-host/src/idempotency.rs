//! Outer HTTP Idempotency store (`http_idempotency`), strictly outside Pure Kernel `session_events`.
//!
//! Same `Idempotency-Key` + same request hash -> replays cached status/body (`Idempotency-Replayed: true`).
//! Same `Idempotency-Key` + mismatched request hash -> returns `409 Conflict`.

use std::collections::BTreeMap;

use axum::http::StatusCode;
use tokio::sync::RwLock;

use crate::auth::sha256_hex;

type IdemKey = (String, String, String, String);

#[derive(Debug, Clone)]
pub struct CachedIdemResponse {
    pub request_hash: String,
    pub status: StatusCode,
    pub body: serde_json::Value,
}

#[derive(Debug, Clone)]
pub enum IdemLookup {
    Miss,
    Replay(CachedIdemResponse),
    Conflict,
}

#[derive(Debug, Default)]
pub struct HttpIdempotencyStore {
    entries: RwLock<BTreeMap<IdemKey, CachedIdemResponse>>,
}

impl HttpIdempotencyStore {
    pub fn new() -> Self {
        Self::default()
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
        let guard = self.entries.read().await;
        let k = (
            workspace_id.to_string(),
            method.to_string(),
            path.to_string(),
            idem_key.to_string(),
        );
        match guard.get(&k) {
            None => IdemLookup::Miss,
            Some(cached) if cached.request_hash == request_hash => {
                IdemLookup::Replay(cached.clone())
            }
            Some(_) => IdemLookup::Conflict,
        }
    }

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
        let mut guard = self.entries.write().await;
        guard.insert(
            (
                workspace_id.to_string(),
                method.to_string(),
                path.to_string(),
                idem_key.to_string(),
            ),
            CachedIdemResponse {
                request_hash,
                status,
                body,
            },
        );
    }
}
