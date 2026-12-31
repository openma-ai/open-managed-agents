//! Ring 3 AES-256-GCM 2-Tier DEK Envelope Encryption Service, Multi-KEK Keyring,
//! and On-Demand OAuth2 Refresh (`INV-SEC3`, `INV-L9`).
//!
//! Binds RustCrypto's audited `aes-gcm` + OS CSPRNG (`getrandom`) to Ring 1's canonical
//! `VaultEnvelopeV1` + `CredentialAad` format, strictly Bond-agnostic (`AX-6`).

use std::collections::BTreeMap;
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

use aes_gcm::aead::{Aead, KeyInit, Payload};
use aes_gcm::{Aes256Gcm, Nonce};
use openma_core::egress::{WorkerChannelKeyMaterial, WorkerChannelVaultRef};
use openma_core::protocol::{CredentialRecord, CredentialSummary};
use openma_core::vault::{
    CredentialAad, CredentialSecret, VAULT_ENVELOPE_ALG, VAULT_ENVELOPE_VERSION, VaultCryptoError,
    VaultEnvelopeV1, VaultLifecycleOp, verify_vault_lifecycle_rv,
};
use openma_storage::{StorageError, StoragePort};
use sha2::{Digest, Sha256};

const DEFAULT_OAUTH_REFRESH_SKEW_MS: i64 = 60_000;

/// Multi-KEK keyring supporting zero-downtime key rotation (`kek_v1` -> `kek_v2`).
/// New writes always seal under `active_kek_id`; opens resolve any registered `kek_id`.
#[derive(Clone)]
pub struct VaultKeyring {
    active_kek_id: String,
    keys: BTreeMap<String, [u8; 32]>,
}

impl std::fmt::Debug for VaultKeyring {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("VaultKeyring")
            .field("active_kek_id", &self.active_kek_id)
            .field("key_ids", &self.keys.keys().collect::<Vec<_>>())
            .finish()
    }
}

impl VaultKeyring {
    pub fn new(active_kek_id: impl Into<String>, active_kek: [u8; 32]) -> Self {
        let id = active_kek_id.into();
        let mut keys = BTreeMap::new();
        keys.insert(id.clone(), active_kek);
        Self {
            active_kek_id: id,
            keys,
        }
    }

    pub fn with_additional_key(mut self, kek_id: impl Into<String>, kek: [u8; 32]) -> Self {
        self.keys.insert(kek_id.into(), kek);
        self
    }

    pub fn rotate_active(mut self, next_kek_id: impl Into<String>, next_kek: [u8; 32]) -> Self {
        let id = next_kek_id.into();
        self.keys.insert(id.clone(), next_kek);
        self.active_kek_id = id;
        self
    }

    /// Loads KEK keyring from environment (`OPENMA_VAULT_MASTER_KEY`, optional `OPENMA_VAULT_KEK_ID`,
    /// optional `OPENMA_VAULT_LEGACY_KEYS="id1=hex1,id2=hex2"`). Falls back to an OS-CSPRNG ephemeral
    /// dev KEK when unset so local single-binary trials still use real AES-256-GCM encryption.
    pub fn from_env() -> Self {
        let active_id = std::env::var("OPENMA_VAULT_KEK_ID")
            .ok()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| "kek_v1".to_string());
        let active_key = match std::env::var("OPENMA_VAULT_MASTER_KEY") {
            Ok(raw) if !raw.trim().is_empty() => parse_or_derive_kek(raw.trim()),
            _ => {
                let mut ephemeral = [0u8; 32];
                let _ = getrandom::getrandom(&mut ephemeral);
                ephemeral
            }
        };
        let mut ring = Self::new(active_id, active_key);
        if let Ok(legacy) = std::env::var("OPENMA_VAULT_LEGACY_KEYS") {
            for item in legacy.split(',') {
                if let Some((id, val)) = item.split_once('=') {
                    let id = id.trim();
                    let val = val.trim();
                    if !id.is_empty() && !val.is_empty() {
                        ring.keys.insert(id.to_string(), parse_or_derive_kek(val));
                    }
                }
            }
        }
        ring
    }

    pub fn active_kek_id(&self) -> &str {
        &self.active_kek_id
    }

    /// Derives a domain-separated 32-byte HMAC root secret from the active KEK for deterministic
    /// session-scoped Vault placeholder derivation (`oma_vault_<43>`) without exposing the KEK itself.
    pub fn derive_placeholder_root_secret(&self) -> [u8; 32] {
        let mut hasher = Sha256::new();
        hasher.update(b"openma:v2:placeholder_root:v1:");
        if let Some(kek) = self.keys.get(&self.active_kek_id) {
            hasher.update(kek);
        } else {
            hasher.update(self.active_kek_id.as_bytes());
        }
        let digest = hasher.finalize();
        let mut out = [0u8; 32];
        out.copy_from_slice(&digest);
        out
    }

    /// Seals plaintext bytes using a fresh CSPRNG 256-bit DEK and two fresh 96-bit GCM nonces.
    pub fn seal_bytes(
        &self,
        aad: &CredentialAad<'_>,
        plaintext: &[u8],
    ) -> Result<String, VaultCryptoError> {
        let kek = self
            .keys
            .get(&self.active_kek_id)
            .ok_or_else(|| VaultCryptoError::UnknownKek(self.active_kek_id.clone()))?;
        let mut dek = [0u8; 32];
        let mut dek_nonce = [0u8; 12];
        let mut data_nonce = [0u8; 12];
        getrandom::getrandom(&mut dek)
            .map_err(|e| VaultCryptoError::EntropyFailure(e.to_string()))?;
        getrandom::getrandom(&mut dek_nonce)
            .map_err(|e| VaultCryptoError::EntropyFailure(e.to_string()))?;
        getrandom::getrandom(&mut data_nonce)
            .map_err(|e| VaultCryptoError::EntropyFailure(e.to_string()))?;

        let kek_cipher = Aes256Gcm::new_from_slice(kek)
            .map_err(|_| VaultCryptoError::MalformedEncoding("invalid KEK length".into()))?;
        let wrapped_dek = kek_cipher
            .encrypt(
                Nonce::from_slice(&dek_nonce),
                Payload {
                    msg: dek.as_slice(),
                    aad: &aad.dek_aad_bytes(&self.active_kek_id),
                },
            )
            .map_err(|_| VaultCryptoError::AuthenticationFailed)?;

        let dek_cipher = Aes256Gcm::new_from_slice(&dek)
            .map_err(|_| VaultCryptoError::MalformedEncoding("invalid DEK length".into()))?;
        let ciphertext = dek_cipher
            .encrypt(
                Nonce::from_slice(&data_nonce),
                Payload {
                    msg: plaintext,
                    aad: &aad.data_aad_bytes(),
                },
            )
            .map_err(|_| VaultCryptoError::AuthenticationFailed)?;

        let env = VaultEnvelopeV1 {
            v: VAULT_ENVELOPE_VERSION,
            alg: VAULT_ENVELOPE_ALG.to_string(),
            kek_id: self.active_kek_id.clone(),
            dek_nonce: hex::encode(dek_nonce),
            wrapped_dek: hex::encode(wrapped_dek),
            data_nonce: hex::encode(data_nonce),
            ciphertext: hex::encode(ciphertext),
        };
        serde_json::to_string(&env)
            .map_err(|e| VaultCryptoError::MalformedEncoding(e.to_string()))
    }

    /// Opens a `VaultEnvelopeV1` and strictly enforces tenant/vault/credential AAD binding.
    pub fn open_bytes(
        &self,
        aad: &CredentialAad<'_>,
        envelope_json: &str,
    ) -> Result<Vec<u8>, VaultCryptoError> {
        let env = VaultEnvelopeV1::parse_and_validate(envelope_json)?;
        let kek = self
            .keys
            .get(&env.kek_id)
            .ok_or_else(|| VaultCryptoError::UnknownKek(env.kek_id.clone()))?;

        let dek_nonce = decode_hex_fixed::<12>(&env.dek_nonce, "dek_nonce")?;
        let data_nonce = decode_hex_fixed::<12>(&env.data_nonce, "data_nonce")?;
        let wrapped_dek = hex::decode(&env.wrapped_dek)
            .map_err(|e| VaultCryptoError::MalformedEncoding(format!("wrapped_dek: {e}")))?;
        let ciphertext = hex::decode(&env.ciphertext)
            .map_err(|e| VaultCryptoError::MalformedEncoding(format!("ciphertext: {e}")))?;

        let kek_cipher = Aes256Gcm::new_from_slice(kek)
            .map_err(|_| VaultCryptoError::MalformedEncoding("invalid KEK length".into()))?;
        let dek_vec = kek_cipher
            .decrypt(
                Nonce::from_slice(&dek_nonce),
                Payload {
                    msg: &wrapped_dek,
                    aad: &aad.dek_aad_bytes(&env.kek_id),
                },
            )
            .map_err(|_| VaultCryptoError::AuthenticationFailed)?;
        let dek_arr: [u8; 32] = dek_vec
            .try_into()
            .map_err(|_| VaultCryptoError::MalformedEncoding("unwrapped DEK != 32 bytes".into()))?;

        let dek_cipher = Aes256Gcm::new_from_slice(&dek_arr)
            .map_err(|_| VaultCryptoError::MalformedEncoding("invalid DEK length".into()))?;
        dek_cipher
            .decrypt(
                Nonce::from_slice(&data_nonce),
                Payload {
                    msg: &ciphertext,
                    aad: &aad.data_aad_bytes(),
                },
            )
            .map_err(|_| VaultCryptoError::AuthenticationFailed)
    }
}

fn parse_or_derive_kek(raw: &str) -> [u8; 32] {
    if raw.len() == 64
        && let Ok(bytes) = hex::decode(raw)
        && let Ok(arr) = <[u8; 32]>::try_from(bytes)
    {
        return arr;
    }
    let mut hasher = Sha256::new();
    hasher.update(b"openma:v2:kek:v1:");
    hasher.update(raw.as_bytes());
    let digest = hasher.finalize();
    let mut out = [0u8; 32];
    out.copy_from_slice(&digest);
    out
}

fn decode_hex_fixed<const N: usize>(raw: &str, field: &str) -> Result<[u8; N], VaultCryptoError> {
    let bytes = hex::decode(raw)
        .map_err(|e| VaultCryptoError::MalformedEncoding(format!("{field}: {e}")))?;
    bytes.try_into().map_err(|_| {
        VaultCryptoError::MalformedEncoding(format!("{field} must decode to {N} bytes"))
    })
}

fn now_ms_raw() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

#[derive(Debug, thiserror::Error)]
pub enum VaultServiceError {
    #[error("vault not found: {0}")]
    NotFound(String),
    #[error("invalid credential input: {0}")]
    InvalidInput(String),
    #[error("vault crypto error: {0}")]
    Crypto(#[from] VaultCryptoError),
    #[error("storage error: {0}")]
    Storage(#[from] StorageError),
}

/// High-level Ring 3 Vault service handling DEK envelope sealing, zero-leak metadata projection,
/// and just-in-time OAuth2 `refresh_token` rotation for outbound adapters.
pub struct VaultService {
    storage: Arc<dyn StoragePort>,
    keyring: Arc<VaultKeyring>,
    http: reqwest::Client,
}

impl VaultService {
    pub fn new(storage: Arc<dyn StoragePort>, keyring: Arc<VaultKeyring>) -> Self {
        Self {
            storage,
            keyring,
            http: reqwest::Client::builder()
                .redirect(reqwest::redirect::Policy::none())
                .timeout(std::time::Duration::from_secs(10))
                .build()
                .unwrap_or_else(|_| reqwest::Client::new()),
        }
    }

    pub fn keyring(&self) -> &VaultKeyring {
        &self.keyring
    }

    /// Seals and upserts a credential under `(workspace_id, vault_id, credential_id)`.
    /// Returns `(CredentialSummary, was_rotation)` — NEVER exposes plaintext or ciphertext!
    #[allow(clippy::too_many_arguments)]
    pub async fn seal_and_upsert_credential(
        &self,
        workspace_id: &str,
        vault_id: &str,
        credential_id: &str,
        kind: &str,
        display_name: &str,
        secret_json: &serde_json::Value,
        now_ms: i64,
    ) -> Result<(CredentialSummary, bool), VaultServiceError> {
        if self.storage.get_vault(workspace_id, vault_id).await?.is_none() {
            return Err(VaultServiceError::NotFound(format!("vault `{vault_id}`")));
        }
        let secret = CredentialSecret::from_kind_and_json(kind, secret_json)?;
        let existed = self
            .storage
            .get_credential(workspace_id, vault_id, credential_id)
            .await?
            .is_some();

        let rv_op = if existed {
            VaultLifecycleOp::RotateAndInvalidate
        } else {
            VaultLifecycleOp::Create
        };
        verify_vault_lifecycle_rv(rv_op)
            .map_err(|msg| VaultServiceError::InvalidInput(msg.to_string()))?;

        let plaintext = serde_json::to_vec(&secret)
            .map_err(|e| VaultServiceError::InvalidInput(e.to_string()))?;
        let aad = CredentialAad::new(workspace_id, vault_id, credential_id);
        let ciphertext = self.keyring.seal_bytes(&aad, &plaintext)?;

        let rec = CredentialRecord {
            workspace_id: workspace_id.to_string(),
            vault_id: vault_id.to_string(),
            credential_id: credential_id.to_string(),
            kind: kind.to_string(),
            display_name: display_name.to_string(),
            ciphertext,
            created_at_ms: now_ms,
            updated_at_ms: now_ms,
        };
        let saved = self.storage.upsert_credential(rec).await?;
        Ok((CredentialSummary::from(saved), existed))
    }

    /// Decrypts a credential just-in-time in worker RAM, refreshing OAuth2 tokens if near expiry,
    /// and returns outbound HTTP headers. Fails closed if deleted/revoked or AAD mismatches.
    pub async fn resolve_http_headers(
        &self,
        workspace_id: &str,
        vault_id: &str,
        credential_id: &str,
    ) -> Result<BTreeMap<String, String>, String> {
        let Some(rec) = self
            .storage
            .get_credential(workspace_id, vault_id, credential_id)
            .await
            .map_err(|e| format!("vault storage lookup failed: {e}"))?
        else {
            return Err(format!(
                "vault credential `{vault_id}/{credential_id}` not found or revoked"
            ));
        };

        let aad = CredentialAad::new(workspace_id, vault_id, credential_id);
        let plaintext = self
            .keyring
            .open_bytes(&aad, &rec.ciphertext)
            .map_err(|e| format!("vault decryption failed: {e}"))?;
        let mut secret: CredentialSecret = serde_json::from_slice(&plaintext)
            .map_err(|e| format!("corrupt vault credential JSON: {e}"))?;

        let now = now_ms_raw();
        if secret.needs_oauth_refresh(now, DEFAULT_OAUTH_REFRESH_SKEW_MS)
            && let Ok(refreshed) = self.refresh_oauth2_secret(&secret, now).await {
                // Re-seal refreshed token under a brand-new DEK and persist atomically!
                if let Ok(new_pt) = serde_json::to_vec(&refreshed)
                    && let Ok(new_ct) = self.keyring.seal_bytes(&aad, &new_pt)
                {
                    let updated = CredentialRecord {
                        ciphertext: new_ct,
                        updated_at_ms: now,
                        ..rec
                    };
                    let _ = self.storage.upsert_credential(updated).await;
                }
                secret = refreshed;
            }

        Ok(secret.to_http_headers())
    }

    /// Decrypts a credential just-in-time in worker RAM for Vault placeholder substitution
    /// (`INV-SEC8`), refreshing OAuth2 tokens if near expiry and returning the raw secret string.
    /// Explicitly forbids `WorkerHmac` credentials so Control-Plane signing keys can never be
    /// injected into sandbox egress traffic.
    pub async fn resolve_raw_secret_value(
        &self,
        workspace_id: &str,
        vault_id: &str,
        credential_id: &str,
    ) -> Result<String, String> {
        let Some(rec) = self
            .storage
            .get_credential(workspace_id, vault_id, credential_id)
            .await
            .map_err(|e| format!("vault storage lookup failed: {e}"))?
        else {
            return Err(format!(
                "vault credential `{vault_id}/{credential_id}` not found or revoked"
            ));
        };

        let aad = CredentialAad::new(workspace_id, vault_id, credential_id);
        let plaintext = self
            .keyring
            .open_bytes(&aad, &rec.ciphertext)
            .map_err(|e| format!("vault decryption failed: {e}"))?;
        let mut secret: CredentialSecret = serde_json::from_slice(&plaintext)
            .map_err(|e| format!("corrupt vault credential JSON: {e}"))?;

        let now = now_ms_raw();
        if secret.needs_oauth_refresh(now, DEFAULT_OAUTH_REFRESH_SKEW_MS)
            && let Ok(refreshed) = self.refresh_oauth2_secret(&secret, now).await
        {
            if let Ok(new_pt) = serde_json::to_vec(&refreshed)
                && let Ok(new_ct) = self.keyring.seal_bytes(&aad, &new_pt)
            {
                let updated = CredentialRecord {
                    ciphertext: new_ct,
                    updated_at_ms: now,
                    ..rec
                };
                let _ = self.storage.upsert_credential(updated).await;
            }
            secret = refreshed;
        }

        match secret {
            CredentialSecret::Bearer { token } => Ok(token),
            CredentialSecret::Oauth2 { access_token, .. } => Ok(access_token),
            CredentialSecret::StaticHeaders { headers } => headers
                .into_values()
                .find(|v| !v.is_empty())
                .ok_or_else(|| {
                    format!(
                        "vault static_headers credential `{vault_id}/{credential_id}` has no non-empty values"
                    )
                }),
            CredentialSecret::WorkerHmac { .. } => Err(format!(
                "vault credential `{vault_id}/{credential_id}` is a worker_hmac key and cannot be injected into sandbox egress"
            )),
        }
    }

    /// Resolves a Vault-sealed `WorkerHmac` (or `Bearer` fallback) signing key just-in-time in
    /// RAM for authenticating Worker <-> Control Plane RPCs (`INV-S34`, `INV-SEC7`).
    /// Fails closed if the credential is deleted/revoked or tenant AAD fails authentication.
    pub async fn resolve_worker_hmac_key(
        &self,
        vault_ref: &WorkerChannelVaultRef,
    ) -> Result<WorkerChannelKeyMaterial, String> {
        vault_ref.validate()?;
        let Some(rec) = self
            .storage
            .get_credential(
                &vault_ref.workspace_id,
                &vault_ref.vault_id,
                &vault_ref.credential_id,
            )
            .await
            .map_err(|e| format!("worker vault lookup failed: {e}"))?
        else {
            return Err(format!(
                "worker vault credential `{}/{}` not found or revoked",
                vault_ref.vault_id, vault_ref.credential_id
            ));
        };

        let aad = CredentialAad::new(
            &vault_ref.workspace_id,
            &vault_ref.vault_id,
            &vault_ref.credential_id,
        );
        let plaintext = self
            .keyring
            .open_bytes(&aad, &rec.ciphertext)
            .map_err(|e| format!("worker vault decryption failed: {e}"))?;
        let secret: CredentialSecret = serde_json::from_slice(&plaintext)
            .map_err(|e| format!("corrupt worker vault credential JSON: {e}"))?;

        match secret {
            CredentialSecret::WorkerHmac {
                signing_key,
                previous_signing_key,
                key_version,
            } => Ok(WorkerChannelKeyMaterial {
                key_id: vault_ref.key_id(key_version),
                signing_key,
                previous_signing_key,
                key_version,
            }),
            CredentialSecret::Bearer { token } if token.len() >= 16 => {
                Ok(WorkerChannelKeyMaterial {
                    key_id: vault_ref.key_id(1),
                    signing_key: token,
                    previous_signing_key: None,
                    key_version: 1,
                })
            }
            other => Err(format!(
                "vault credential `{}/{}` is incompatible with worker HMAC auth ({other:?})",
                vault_ref.vault_id, vault_ref.credential_id
            )),
        }
    }

    /// Atomically rotates a Vault-sealed `worker_hmac` credential, retaining the outgoing key as
    /// `previous_signing_key` for zero-downtime dual-key verification while bumping `key_version`.
    pub async fn rotate_worker_hmac_key(
        &self,
        vault_ref: &WorkerChannelVaultRef,
        new_signing_key: &str,
        now_ms: i64,
    ) -> Result<(CredentialSummary, WorkerChannelKeyMaterial), VaultServiceError> {
        vault_ref
            .validate()
            .map_err(VaultServiceError::InvalidInput)?;
        if new_signing_key.len() < 16 {
            return Err(VaultServiceError::InvalidInput(
                "new worker signing_key must be at least 16 characters".to_string(),
            ));
        }
        let existing = self.resolve_worker_hmac_key(vault_ref).await.ok();
        let (prev_key, next_ver) = match existing {
            Some(prev) => (Some(prev.signing_key), prev.key_version.saturating_add(1)),
            None => (None, 1),
        };
        let payload = serde_json::json!({
            "type": "worker_hmac",
            "signing_key": new_signing_key,
            "previous_signing_key": prev_key,
            "key_version": next_ver,
        });
        let (summary, _) = self
            .seal_and_upsert_credential(
                &vault_ref.workspace_id,
                &vault_ref.vault_id,
                &vault_ref.credential_id,
                "worker_hmac",
                "Worker Control-Plane HMAC Channel Key",
                &payload,
                now_ms,
            )
            .await?;
        let mat = WorkerChannelKeyMaterial {
            key_id: vault_ref.key_id(next_ver),
            signing_key: new_signing_key.to_string(),
            previous_signing_key: prev_key,
            key_version: next_ver,
        };
        Ok((summary, mat))
    }

    async fn refresh_oauth2_secret(
        &self,
        secret: &CredentialSecret,
        now_ms: i64,
    ) -> Result<CredentialSecret, String> {
        let CredentialSecret::Oauth2 {
            refresh_token: Some(rt),
            token_url: Some(url),
            client_id,
            client_secret,
            scope,
            ..
        } = secret
        else {
            return Err("not a refreshable oauth2 credential".into());
        };

        let mut form: Vec<(&str, String)> = vec![
            ("grant_type", "refresh_token".to_string()),
            ("refresh_token", rt.clone()),
        ];
        if let Some(cid) = client_id {
            form.push(("client_id", cid.clone()));
        }
        if let Some(cs) = client_secret {
            form.push(("client_secret", cs.clone()));
        }
        if let Some(sc) = scope {
            form.push(("scope", sc.clone()));
        }

        let resp = self
            .http
            .post(url)
            .form(&form)
            .send()
            .await
            .map_err(|e| format!("oauth2 refresh request failed: {e}"))?;
        if !resp.status().is_success() {
            return Err(format!("oauth2 refresh returned HTTP {}", resp.status()));
        }
        let body: serde_json::Value = resp
            .json()
            .await
            .map_err(|e| format!("oauth2 refresh JSON decode failed: {e}"))?;
        let new_access = body
            .get("access_token")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
            .ok_or_else(|| "oauth2 refresh response missing access_token".to_string())?
            .to_string();
        let next_rt = body
            .get("refresh_token")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .or_else(|| Some(rt.clone()));
        let next_exp = body
            .get("expires_in")
            .and_then(|v| v.as_i64())
            .map(|secs| now_ms.saturating_add(secs.saturating_mul(1_000)));

        Ok(CredentialSecret::Oauth2 {
            access_token: new_access,
            refresh_token: next_rt,
            token_url: Some(url.clone()),
            client_id: client_id.clone(),
            client_secret: client_secret.clone(),
            expires_at_ms: next_exp,
            scope: scope.clone(),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn aes256_gcm_dek_envelope_roundtrips_rotates_kek_and_rejects_aad_transplant_and_bitflip() {
        let ring_v1 = VaultKeyring::new("kek_v1", [0x11u8; 32]);
        let aad_alpha = CredentialAad::new("ws_alpha", "vlt_1", "cred_gh");
        let secret = b"{\"type\":\"bearer\",\"token\":\"ghp_super_secret_42\"}";

        let sealed1 = ring_v1.seal_bytes(&aad_alpha, secret).expect("seal v1");
        let sealed2 = ring_v1.seal_bytes(&aad_alpha, secret).expect("seal v1 again");
        // Fresh random DEK & nonces ensure semantic security (never identical ciphertexts)
        assert_ne!(sealed1, sealed2);
        assert!(!sealed1.contains("ghp_super_secret_42"));
        assert_eq!(ring_v1.open_bytes(&aad_alpha, &sealed1).unwrap(), secret);

        // Cross-tenant AAD transplant MUST fail AEAD tag authentication!
        let aad_evil = CredentialAad::new("ws_evil", "vlt_1", "cred_gh");
        assert_eq!(
            ring_v1.open_bytes(&aad_evil, &sealed1),
            Err(VaultCryptoError::AuthenticationFailed)
        );

        // Cross-credential AAD transplant MUST fail!
        let aad_other = CredentialAad::new("ws_alpha", "vlt_1", "cred_other");
        assert_eq!(
            ring_v1.open_bytes(&aad_other, &sealed1),
            Err(VaultCryptoError::AuthenticationFailed)
        );

        // Tampered ciphertext bit-flip MUST fail!
        let mut env: VaultEnvelopeV1 = serde_json::from_str(&sealed1).unwrap();
        let mut ct = hex::decode(&env.ciphertext).unwrap();
        ct[0] ^= 0x80;
        env.ciphertext = hex::encode(ct);
        assert_eq!(
            ring_v1.open_bytes(&aad_alpha, &serde_json::to_string(&env).unwrap()),
            Err(VaultCryptoError::AuthenticationFailed)
        );

        // KEK rotation: ring_v2 seals under kek_v2 while keeping kek_v1 readable!
        let ring_v2 = ring_v1.rotate_active("kek_v2", [0x22u8; 32]);
        let sealed_v2 = ring_v2.seal_bytes(&aad_alpha, secret).expect("seal v2");
        assert!(sealed_v2.contains("\"kek_id\":\"kek_v2\""));
        assert_eq!(ring_v2.open_bytes(&aad_alpha, &sealed_v2).unwrap(), secret);
        assert_eq!(ring_v2.open_bytes(&aad_alpha, &sealed1).unwrap(), secret);
    }
}
