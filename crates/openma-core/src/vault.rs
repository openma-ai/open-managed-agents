//! Pure Sans-I/O Vault Envelope Contract, Canonical Tenant AAD Binding, Redacted Secret DTOs,
//! and Online ILVM Runtime Verification (`INV-SEC3`, `INV-L9`).
//!
//! Architectural properties:
//! - `#![forbid(unsafe_code)]`, zero I/O, zero `libc`, zero OS RNG (`openma-core` stays 100% pure
//!   and `wasm32-unknown-unknown`-clean; Ring 3 runtimes bind audited `aes-gcm` / WebCrypto
//!   `AES-GCM` to the exact canonical `VaultEnvelopeV1` + `CredentialAad` format defined here).
//! - **Strict Tenant/Vault/Credential AAD Binding**: both DEK wrap and data encryption bind
//!   `(workspace_id, vault_id, credential_id)` as canonical UTF-8 Associated Data so cross-tenant
//!   or cross-vault ciphertext transplantation fails AEAD authentication identically across Rust
//!   `openma-host` and Cloudflare `workerd` WebCrypto.
//! - **Zero-Leak Redaction**: `CredentialSecret` implements a redacted `Debug` impl so secret
//!   values never leak into logs, panics, or wire metadata.

use std::collections::BTreeMap;
use std::fmt;

use serde::{Deserialize, Serialize};
use thiserror::Error;

pub const VAULT_ENVELOPE_VERSION: u8 = 1;
pub const VAULT_ENVELOPE_ALG: &str = "AES-256-GCM-ENVELOPE";

#[derive(Debug, Clone, PartialEq, Eq, Error)]
pub enum VaultCryptoError {
    #[error("unsupported envelope version or algorithm")]
    UnsupportedFormat,
    #[error("malformed envelope encoding: {0}")]
    MalformedEncoding(String),
    #[error("unknown KEK id `{0}`")]
    UnknownKek(String),
    #[error(
        "AEAD authentication failed (wrong KEK, tampered ciphertext, or cross-tenant AAD mismatch)"
    )]
    AuthenticationFailed,
    #[error("invalid credential secret payload: {0}")]
    InvalidSecret(String),
    #[error("entropy generation failed: {0}")]
    EntropyFailure(String),
}

/// Canonical tenant/vault/credential AAD tuple bound into both DEK-wrap and data AEAD tags.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CredentialAad<'a> {
    pub workspace_id: &'a str,
    pub vault_id: &'a str,
    pub credential_id: &'a str,
}

impl<'a> CredentialAad<'a> {
    pub const fn new(workspace_id: &'a str, vault_id: &'a str, credential_id: &'a str) -> Self {
        Self {
            workspace_id,
            vault_id,
            credential_id,
        }
    }

    pub fn dek_aad_bytes(&self, kek_id: &str) -> Vec<u8> {
        format!(
            "openma:v2:dek:{}:{}:{}:{}",
            self.workspace_id, self.vault_id, self.credential_id, kek_id
        )
        .into_bytes()
    }

    pub fn data_aad_bytes(&self) -> Vec<u8> {
        format!(
            "openma:v2:cred:{}:{}:{}",
            self.workspace_id, self.vault_id, self.credential_id
        )
        .into_bytes()
    }
}

/// Versioned JSON envelope stored inside `credentials.ciphertext`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct VaultEnvelopeV1 {
    pub v: u8,
    pub alg: String,
    pub kek_id: String,
    pub dek_nonce: String,
    pub wrapped_dek: String,
    pub data_nonce: String,
    pub ciphertext: String,
}

impl VaultEnvelopeV1 {
    pub fn parse_and_validate(envelope_json: &str) -> Result<Self, VaultCryptoError> {
        let env: Self = serde_json::from_str(envelope_json)
            .map_err(|e| VaultCryptoError::MalformedEncoding(e.to_string()))?;
        if env.v != VAULT_ENVELOPE_VERSION || env.alg != VAULT_ENVELOPE_ALG {
            return Err(VaultCryptoError::UnsupportedFormat);
        }
        if env.kek_id.trim().is_empty() {
            return Err(VaultCryptoError::MalformedEncoding("empty kek_id".into()));
        }
        Ok(env)
    }
}

/// Typed credential secret material sealed inside `credentials.ciphertext`.
/// `Debug` is explicitly redacted so secret tokens never leak into logs or error messages.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum CredentialSecret {
    Bearer {
        token: String,
    },
    StaticHeaders {
        headers: BTreeMap<String, String>,
    },
    Oauth2 {
        access_token: String,
        #[serde(default)]
        refresh_token: Option<String>,
        #[serde(default)]
        token_url: Option<String>,
        #[serde(default)]
        client_id: Option<String>,
        #[serde(default)]
        client_secret: Option<String>,
        #[serde(default)]
        expires_at_ms: Option<i64>,
        #[serde(default)]
        scope: Option<String>,
    },
    /// Vault-sealed HMAC-SHA256 signing keypair for zero-plaintext Worker <-> Control Plane
    /// authenticated RPC channels (`INV-S34`, `INV-SEC7`), supporting dual-key zero-downtime rotation.
    WorkerHmac {
        signing_key: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        previous_signing_key: Option<String>,
        #[serde(default = "default_worker_key_version")]
        key_version: u64,
    },
}

const fn default_worker_key_version() -> u64 {
    1
}

impl fmt::Debug for CredentialSecret {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Bearer { .. } => f.write_str("CredentialSecret::Bearer([REDACTED])"),
            Self::StaticHeaders { headers } => f
                .debug_struct("CredentialSecret::StaticHeaders")
                .field("header_keys", &headers.keys().collect::<Vec<_>>())
                .finish(),
            Self::Oauth2 {
                token_url,
                expires_at_ms,
                scope,
                ..
            } => f
                .debug_struct("CredentialSecret::Oauth2")
                .field("token_url", token_url)
                .field("expires_at_ms", expires_at_ms)
                .field("scope", scope)
                .field("tokens", &"[REDACTED]")
                .finish(),
            Self::WorkerHmac {
                key_version,
                previous_signing_key,
                ..
            } => f
                .debug_struct("CredentialSecret::WorkerHmac")
                .field("key_version", key_version)
                .field("has_previous_key", &previous_signing_key.is_some())
                .field("signing_key", &"[REDACTED]")
                .finish(),
        }
    }
}

impl CredentialSecret {
    /// Parses a caller-submitted secret JSON payload according to `kind` (`bearer`, `static_headers`, `oauth2`).
    pub fn from_kind_and_json(
        kind: &str,
        raw: &serde_json::Value,
    ) -> Result<Self, VaultCryptoError> {
        if raw.get("type").is_some() {
            return serde_json::from_value(raw.clone())
                .map_err(|e| VaultCryptoError::InvalidSecret(e.to_string()));
        }
        match kind.trim().to_ascii_lowercase().as_str() {
            "bearer" | "static_bearer" | "api_key" => {
                let token = raw
                    .get("token")
                    .or_else(|| raw.get("api_key"))
                    .and_then(|v| v.as_str())
                    .filter(|s| !s.is_empty())
                    .ok_or_else(|| {
                        VaultCryptoError::InvalidSecret(
                            "bearer secret requires non-empty `token`".into(),
                        )
                    })?;
                Ok(Self::Bearer {
                    token: token.to_string(),
                })
            }
            "static_headers" | "headers" => {
                let obj = raw
                    .get("headers")
                    .and_then(|v| v.as_object())
                    .or_else(|| raw.as_object())
                    .ok_or_else(|| {
                        VaultCryptoError::InvalidSecret("static_headers requires JSON object".into())
                    })?;
                let mut headers = BTreeMap::new();
                for (k, v) in obj {
                    if let Some(s) = v.as_str() {
                        headers.insert(k.clone(), s.to_string());
                    }
                }
                if headers.is_empty() {
                    return Err(VaultCryptoError::InvalidSecret(
                        "static_headers requires at least one string header".into(),
                    ));
                }
                Ok(Self::StaticHeaders { headers })
            }
            "oauth2" | "oauth" | "mcp_oauth" => {
                let access_token = raw
                    .get("access_token")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                let refresh_token = raw
                    .get("refresh_token")
                    .and_then(|v| v.as_str())
                    .map(str::to_string);
                if access_token.is_empty() && refresh_token.is_none() {
                    return Err(VaultCryptoError::InvalidSecret(
                        "oauth2 secret requires `access_token` or `refresh_token`".into(),
                    ));
                }
                Ok(Self::Oauth2 {
                    access_token,
                    refresh_token,
                    token_url: raw
                        .get("token_url")
                        .and_then(|v| v.as_str())
                        .map(str::to_string),
                    client_id: raw
                        .get("client_id")
                        .and_then(|v| v.as_str())
                        .map(str::to_string),
                    client_secret: raw
                        .get("client_secret")
                        .and_then(|v| v.as_str())
                        .map(str::to_string),
                    expires_at_ms: raw.get("expires_at_ms").and_then(|v| v.as_i64()),
                    scope: raw.get("scope").and_then(|v| v.as_str()).map(str::to_string),
                })
            }
            "worker_hmac" | "worker_auth" => {
                let signing_key = raw
                    .get("signing_key")
                    .or_else(|| raw.get("secret"))
                    .or_else(|| raw.get("token"))
                    .and_then(|v| v.as_str())
                    .filter(|s| s.len() >= 16)
                    .ok_or_else(|| {
                        VaultCryptoError::InvalidSecret(
                            "worker_hmac requires `signing_key` (at least 16 chars)".into(),
                        )
                    })?
                    .to_string();
                let previous_signing_key = raw
                    .get("previous_signing_key")
                    .and_then(|v| v.as_str())
                    .filter(|s| !s.is_empty())
                    .map(str::to_string);
                let key_version = raw
                    .get("key_version")
                    .and_then(|v| v.as_u64())
                    .unwrap_or(1)
                    .max(1);
                Ok(Self::WorkerHmac {
                    signing_key,
                    previous_signing_key,
                    key_version,
                })
            }
            other => Err(VaultCryptoError::InvalidSecret(format!(
                "unsupported credential kind `{other}` (expected bearer, static_headers, oauth2, or worker_hmac)"
            ))),
        }
    }

    /// Projects decrypted secret into outbound HTTP authorization/custom headers (in-memory only).
    pub fn to_http_headers(&self) -> BTreeMap<String, String> {
        let mut out = BTreeMap::new();
        match self {
            Self::Bearer { token } => {
                out.insert("Authorization".to_string(), format!("Bearer {token}"));
            }
            Self::StaticHeaders { headers } => {
                for (k, v) in headers {
                    out.insert(k.clone(), v.clone());
                }
            }
            Self::Oauth2 { access_token, .. } => {
                if !access_token.is_empty() {
                    out.insert("Authorization".to_string(), format!("Bearer {access_token}"));
                }
            }
            Self::WorkerHmac { .. } => {
                // Worker HMAC keys are strictly used for per-request HMAC-SHA256 signing,
                // never exported as static raw Authorization headers.
            }
        }
        out
    }

    /// Returns `true` if this is an `Oauth2` credential that has a `refresh_token` + `token_url`
    /// and is expired or within `skew_ms` of expiry at `now_ms`.
    pub fn needs_oauth_refresh(&self, now_ms: i64, skew_ms: i64) -> bool {
        match self {
            Self::Oauth2 {
                access_token,
                refresh_token: Some(rt),
                token_url: Some(url),
                expires_at_ms,
                ..
            } if !rt.is_empty() && !url.is_empty() => {
                if access_token.is_empty() {
                    return true;
                }
                expires_at_ms.is_some_and(|exp| now_ms.saturating_add(skew_ms) >= exp)
            }
            _ => false,
        }
    }
}

/// Online Runtime Verification (RV) check binding Vault create/rotate/revoke lifecycle steps
/// to the Z3-proved `vault_credential_rotation_v1::Machine` (`PROVED_UNBOUNDED`).
pub fn verify_vault_lifecycle_rv(op: VaultLifecycleOp) -> Result<(), &'static str> {
    use crate::generated::vault_credential_rotation_v1 as vlt;

    let mut m = vlt::Machine::new();
    m.step_into(vlt::Input::StartCreateCredential, |_| {})
        .map_err(|_| "ILVM monitor rejected CreateCredential")?;
    m.step_into(
        vlt::Input::Resume(vlt::EffectOutcome::SealAndUpsertCredentialOk(true)),
        |_| {},
    )
    .map_err(|_| "ILVM monitor rejected CreateSeal")?;

    match op {
        VaultLifecycleOp::Create => {}
        VaultLifecycleOp::RotateAndInvalidate => {
            m.step_into(vlt::Input::StartRotateCredential, |_| {})
                .map_err(|_| "ILVM monitor rejected RotateCredential")?;
            m.step_into(
                vlt::Input::Resume(vlt::EffectOutcome::SealAndUpsertCredentialOk(true)),
                |_| {},
            )
            .map_err(|_| "ILVM monitor rejected RotateSeal")?;
            m.step_into(vlt::Input::StartPropagateMcpInvalidation, |_| {})
                .map_err(|_| "ILVM monitor rejected PropagateMcpInvalidation")?;
            m.step_into(
                vlt::Input::Resume(vlt::EffectOutcome::InvalidateMcpCacheOk(true)),
                |_| {},
            )
            .map_err(|_| "ILVM monitor rejected InvalidateMcpCache")?;
        }
        VaultLifecycleOp::RevokeAndInvalidate => {
            m.step_into(vlt::Input::StartRevokeCredential, |_| {})
                .map_err(|_| "ILVM monitor rejected RevokeCredential")?;
            m.step_into(
                vlt::Input::Resume(vlt::EffectOutcome::RevokeAndInvalidateOk(true)),
                |_| {},
            )
            .map_err(|_| "ILVM monitor rejected RevokeAndInvalidate")?;
        }
    }
    m.check_invariants().map_err(|(id, _)| id)?;
    Ok(())
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum VaultLifecycleOp {
    Create,
    RotateAndInvalidate,
    RevokeAndInvalidate,
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::generated::vault_credential_rotation_v1 as vlt;

    #[test]
    fn credential_secret_redacts_debug_and_builds_distinct_tenant_aads() {
        let secret = CredentialSecret::Bearer {
            token: "sk_secret_never_log_12345".to_string(),
        };
        assert!(!format!("{secret:?}").contains("sk_secret_never_log_12345"));
        assert_eq!(
            secret.to_http_headers().get("Authorization").map(String::as_str),
            Some("Bearer sk_secret_never_log_12345")
        );

        let aad_a = CredentialAad::new("ws_a", "vlt_1", "cred_1");
        let aad_b = CredentialAad::new("ws_b", "vlt_1", "cred_1");
        assert_ne!(aad_a.data_aad_bytes(), aad_b.data_aad_bytes());
        assert_ne!(aad_a.dek_aad_bytes("k1"), aad_b.dek_aad_bytes("k1"));
        assert_ne!(aad_a.dek_aad_bytes("k1"), aad_a.dek_aad_bytes("k2"));
    }

    #[test]
    fn vault_rotation_ilvm_anti_vacuity_catches_plaintext_exposure_and_stale_mcp_sync() {
        // 1. Plaintext exposed -> MUST fail INV_VLT_NEVER_PLAINTEXT_AT_REST
        let mut bad_pt = vlt::VaultCredentialRotation::initial();
        bad_pt.plaintext_exposed = true;
        assert_eq!(
            vlt::check_state_invariants(&bad_pt).unwrap_err().0,
            "INV_VLT_NEVER_PLAINTEXT_AT_REST"
        );

        // 2. Active credential without DEK seal -> MUST fail INV_VLT_NEVER_PLAINTEXT_AT_REST
        let mut bad_unsealed = vlt::VaultCredentialRotation::initial();
        bad_unsealed.status = vlt::CredStatus::Active;
        bad_unsealed.cred_version = 1;
        bad_unsealed.mcp_synced_version = 1;
        bad_unsealed.mcp_sync = vlt::SyncStatus::Synced;
        bad_unsealed.dek_sealed = false;
        assert_eq!(
            vlt::check_state_invariants(&bad_unsealed).unwrap_err().0,
            "INV_VLT_NEVER_PLAINTEXT_AT_REST"
        );

        // 3. Rotated cred_version=2 claiming Synced while mcp_synced_version=1 -> MUST fail INV_VLT_ROTATION_MCP_CONSERVATION
        let mut bad_sync = vlt::VaultCredentialRotation::initial();
        bad_sync.status = vlt::CredStatus::Active;
        bad_sync.dek_sealed = true;
        bad_sync.cred_version = 2;
        bad_sync.rotations = 1;
        bad_sync.invalidations = 0;
        bad_sync.mcp_synced_version = 1;
        bad_sync.mcp_sync = vlt::SyncStatus::Synced;
        assert_eq!(
            vlt::check_state_invariants(&bad_sync).unwrap_err().0,
            "INV_VLT_ROTATION_MCP_CONSERVATION"
        );

        // 4. Online RV monitor verifies all 3 valid lifecycle ops
        verify_vault_lifecycle_rv(VaultLifecycleOp::Create).unwrap();
        verify_vault_lifecycle_rv(VaultLifecycleOp::RotateAndInvalidate).unwrap();
        verify_vault_lifecycle_rv(VaultLifecycleOp::RevokeAndInvalidate).unwrap();
    }
}
