//! Outer Pluggable Rust Auth Shell (strictly outside `openma-core`).
//!
//! Ships with a zero-bloat SHA-256 `ApiKeyAuthShell`; enterprise deployments can swap in
//! OIDC / JWT / Rust BFF Cookie Auth implementing `AuthShell` without touching the kernel.

use std::collections::BTreeMap;

use axum::http::HeaderMap;
use openma_core::bonds::AuthPrincipal;
use sha2::{Digest, Sha256};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AuthError {
    pub code: &'static str,
    pub message: String,
}

pub trait AuthShell: Send + Sync {
    fn authenticate(&self, headers: &HeaderMap) -> Result<AuthPrincipal, AuthError>;
}

pub fn sha256_hex(raw: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(raw.as_bytes());
    hex::encode(hasher.finalize())
}

fn ct_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (x, y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

#[derive(Debug, Default)]
pub struct ApiKeyAuthShell {
    /// SHA-256 hex digest -> principal
    keys: BTreeMap<String, AuthPrincipal>,
}

impl ApiKeyAuthShell {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn with_key(mut self, raw_key: &str, workspace_id: &str, subject_id: &str) -> Self {
        self.keys.insert(
            sha256_hex(raw_key),
            AuthPrincipal {
                workspace_id: workspace_id.to_string(),
                subject_id: subject_id.to_string(),
                scopes: vec!["*".to_string()],
            },
        );
        self
    }

    fn extract_token(headers: &HeaderMap) -> Option<&str> {
        if let Some(val) = headers.get("x-api-key").and_then(|v| v.to_str().ok()) {
            let trimmed = val.trim();
            if !trimmed.is_empty() {
                return Some(trimmed);
            }
        }
        if let Some(val) = headers.get("authorization").and_then(|v| v.to_str().ok()) {
            let trimmed = val.trim();
            if let Some(rest) = trimmed
                .strip_prefix("Bearer ")
                .or_else(|| trimmed.strip_prefix("bearer "))
            {
                let token = rest.trim();
                if !token.is_empty() {
                    return Some(token);
                }
            }
        }
        None
    }
}

impl AuthShell for ApiKeyAuthShell {
    fn authenticate(&self, headers: &HeaderMap) -> Result<AuthPrincipal, AuthError> {
        let Some(token) = Self::extract_token(headers) else {
            return Err(AuthError {
                code: "unauthenticated",
                message: "Missing x-api-key or Authorization Bearer credential".to_string(),
            });
        };
        let digest = sha256_hex(token);
        for (stored_hash, principal) in &self.keys {
            if ct_eq(stored_hash.as_bytes(), digest.as_bytes()) {
                return Ok(principal.clone());
            }
        }
        Err(AuthError {
            code: "invalid_api_key",
            message: "Provided API key is invalid".to_string(),
        })
    }
}
