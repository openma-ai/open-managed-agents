//! Ring 3 General Cross-Sandbox Zero-Secret Egress Gateway & Vault-Sealed Per-Attempt CA
//! (`INV-S35`, `INV-L35`, `INV-SEC8`, v1 ADR 0007 / PR #725 / #732 / #738).
//!
//! Architecture:
//! - Works identically across ANY sandbox runtime (Docker, E2B, Daytona, Mabox, Local, Generic):
//!   the sandbox ONLY receives a public per-attempt ECDSA P-256 CA certificate (`pathlen:0`),
//!   an execution-fenced `oma_sbx_` token (with CRC32 check & SHA-256-only DB storage), and
//!   opaque HMAC-derived `oma_vault_*` placeholders.
//! - The CA private key (`PKCS#8`) is sealed at rest via `VaultKeyring` (AES-256-GCM 2-tier DEK
//!   envelope bound to `(workspace_id, "managed.egress.ca", "{session_id}:{attempt_id}")`) and
//!   **NEVER enters the sandbox**.
//! - Every lifecycle transition (mint, same-attempt token rotation, selective leaf signing, and
//!   atomic settlement purge) is driven through ILVM `egress_ca_leaf_signing_v1_tokio::drive_tokio`
//!   under `OnViolation::FailFast`.
//! - Selective MITM: `/v1/oma/egress/resolve` returns `inject = true` ONLY for hosts with matching
//!   Vault forwarding rules or placeholder bindings; `/v1/oma/egress/sign` rejects `inject = false`
//!   with `403`, invalid/IP/wildcard hostnames with `400`, and excessive signing with `429`.
//! - `/v1/oma/egress/forward` enforces strict canonical URL parsing, `EnvironmentNetworkPolicy` +
//!   live DNS SSRF IP pinning, HTTPS-only Vault header + placeholder substitution (incl. HTTP Basic
//!   and opt-in JSON/form bodies), zero automatic redirects, bounded response streaming, and
//!   response header secret scrubbing.

use std::collections::BTreeMap;
use std::net::{IpAddr, SocketAddr};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use openma_core::egress::{
    EgressEvaluationResult, EnvironmentNetworkPolicy, VaultForwardRule, evaluate_egress_policy,
    host_matches_pattern, is_already_signed_request, is_forbidden_ipv4, is_forbidden_ipv6,
    parse_canonical_egress_url, scrub_secret_values_from_headers,
};
use openma_core::egress_gateway::{
    EGRESS_CA_VAULT_PURPOSE, EGRESS_FENCE_BOND_KIND, PlaceholderVaultBindingMeta,
    ResolvedPlaceholderBinding, SandboxTokenScope, assemble_signed_x509_pem,
    build_ca_tbs_certificate_der, build_leaf_tbs_certificate_der, derive_vault_placeholder,
    encode_p256_spki_der, extract_vault_placeholders, format_sandbox_token, hash_sandbox_token,
    parse_basic_session_token, parse_spki_pem_or_b64, scrub_placeholder_values_in_headers,
    substitute_vault_placeholders, validate_leaf_sign_hostname, validate_sandbox_env_bindings,
};
use openma_core::generated::egress_ca_leaf_signing_v1 as ecl;
use openma_core::pomdp::tiering::{base64_decode, base64_encode};
use openma_core::protocol::BondRecord;
use openma_core::vault::CredentialAad;
use openma_storage::StoragePort;
use ring::rand::SystemRandom;
use ring::signature::{ECDSA_P256_SHA256_ASN1_SIGNING, EcdsaKeyPair, KeyPair};
use serde::{Deserialize, Serialize};

use crate::auth::constant_time_eq;
use crate::generated::egress_ca_leaf_signing_v1_tokio as ecl_tokio;
use crate::vault::VaultService;

/// Dedicated internal storage namespace in `bonds` so tenant `/v1/bonds` listings never expose
/// execution fences, while `CredentialAad` and Vault decryption remain strictly bound to the
/// real `record.workspace_id`.
pub const EGRESS_FENCE_STORAGE_NAMESPACE: &str = "__oma_egress_fence__";

const DEFAULT_ATTEMPT_TTL_MS: i64 = 3_600_000;
const DEFAULT_LEAF_TTL_SECS: i64 = 3_600;
const DEFAULT_MAX_LEAF_SIGNS_PER_ATTEMPT: u64 = 64;
const DEFAULT_MAX_RESPONSE_BYTES: usize = 8 * 1024 * 1024;
const DEFAULT_UPSTREAM_TIMEOUT: Duration = Duration::from_secs(30);

fn fence_bond_id(session_id: &str) -> String {
    format!("egf_{session_id}")
}

fn ca_aad<'a>(workspace_id: &'a str, attempt_key: &'a str) -> CredentialAad<'a> {
    CredentialAad::new(workspace_id, EGRESS_CA_VAULT_PURPOSE, attempt_key)
}

fn is_forbidden_socket_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => is_forbidden_ipv4(v4.octets()),
        IpAddr::V6(v6) => is_forbidden_ipv6(v6.segments()),
    }
}

fn generate_x509_serial() -> Result<[u8; 16], String> {
    let mut serial = [0u8; 16];
    getrandom::getrandom(&mut serial).map_err(|e| format!("CSPRNG failure: {e}"))?;
    serial[0] &= 0x7f; // positive RFC 5280 ASN.1 INTEGER
    serial[0] |= 0x01; // non-zero
    Ok(serial)
}

fn generate_sandbox_token() -> Result<String, String> {
    let mut raw = [0u8; 32];
    getrandom::getrandom(&mut raw).map_err(|e| format!("CSPRNG failure: {e}"))?;
    Ok(format_sandbox_token(&raw))
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EgressGatewayError {
    pub status: u16,
    pub code: String,
    pub message: String,
}

impl EgressGatewayError {
    pub fn new(status: u16, code: impl Into<String>, message: impl Into<String>) -> Self {
        Self {
            status,
            code: code.into(),
            message: message.into(),
        }
    }
}

impl std::fmt::Display for EgressGatewayError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "[{} {}] {}", self.status, self.code, self.message)
    }
}

impl std::error::Error for EgressGatewayError {}

/// Caller-supplied Vault environment placeholder binding specification at attempt launch.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct VaultEnvPlaceholderSpec {
    pub secret_name: String,
    pub vault_id: String,
    pub credential_id: String,
    pub allowed_hosts: Vec<String>,
    #[serde(default)]
    pub allow_body_injection: bool,
}

/// Request to mint a fresh execution-fenced attempt (Vault-sealed ECDSA P-256 CA + `oma_sbx_` token).
#[derive(Debug, Clone)]
pub struct MintAttemptFenceRequest {
    pub workspace_id: String,
    pub session_id: String,
    pub attempt_id: String,
    pub scope: SandboxTokenScope,
    pub network_policy: EnvironmentNetworkPolicy,
    pub mcp_hosts: Vec<String>,
    pub vault_forward_rules: Vec<VaultForwardRule>,
    pub placeholder_specs: Vec<VaultEnvPlaceholderSpec>,
    pub plain_env: BTreeMap<String, String>,
    pub ttl_ms: i64,
    pub allow_loopback_for_test: bool,
}

impl MintAttemptFenceRequest {
    pub fn new(
        workspace_id: impl Into<String>,
        session_id: impl Into<String>,
        attempt_id: impl Into<String>,
        scope: SandboxTokenScope,
        network_policy: EnvironmentNetworkPolicy,
    ) -> Self {
        Self {
            workspace_id: workspace_id.into(),
            session_id: session_id.into(),
            attempt_id: attempt_id.into(),
            scope,
            network_policy,
            mcp_hosts: Vec::new(),
            vault_forward_rules: Vec::new(),
            placeholder_specs: Vec::new(),
            plain_env: BTreeMap::new(),
            ttl_ms: DEFAULT_ATTEMPT_TTL_MS,
            allow_loopback_for_test: false,
        }
    }
}

/// One-time launch bundle handed to the sandbox.
/// Contains ONLY the public CA certificate, the `oma_sbx_` token, and `oma_vault_*` placeholders
/// — **NEVER** the CA private key or any raw Vault secret!
#[derive(Clone, PartialEq, Eq)]
pub struct MintedAttemptFence {
    pub workspace_id: String,
    pub session_id: String,
    pub attempt_id: String,
    pub sandbox_token: String,
    pub token_generation: u64,
    pub scope: SandboxTokenScope,
    pub ca_cert_pem: String,
    pub placeholder_env: BTreeMap<String, String>,
    pub expires_at_ms: i64,
}

impl std::fmt::Debug for MintedAttemptFence {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("MintedAttemptFence")
            .field("workspace_id", &self.workspace_id)
            .field("session_id", &self.session_id)
            .field("attempt_id", &self.attempt_id)
            .field("sandbox_token", &"[REDACTED]")
            .field("token_generation", &self.token_generation)
            .field("scope", &self.scope)
            .field("placeholder_keys", &self.placeholder_env.keys().collect::<Vec<_>>())
            .field("expires_at_ms", &self.expires_at_ms)
            .finish()
    }
}

impl MintedAttemptFence {
    /// Zero-secret environment variables injected into the sandbox for the loopback egress relay.
    pub fn sandbox_gateway_env(&self, gateway_base_url: &str) -> BTreeMap<String, String> {
        let mut env = self.placeholder_env.clone();
        env.insert(
            "OPENMA_EGRESS_GATEWAY_BASE_URL".to_string(),
            gateway_base_url.trim_end_matches('/').to_string(),
        );
        env.insert("OPENMA_SESSION_ID".to_string(), self.session_id.clone());
        env.insert("OPENMA_SANDBOX_TOKEN".to_string(), self.sandbox_token.clone());
        env.insert(
            "OPENMA_EGRESS_CA_CERT_PEM".to_string(),
            self.ca_cert_pem.clone(),
        );
        env
    }
}

/// Persisted execution fence stored in `bonds` (`kind = "egress_fence"`).
/// Stores ONLY `token_hash_sha256` and `VaultKeyring`-sealed `sealed_egress_ca`.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EgressFenceRecord {
    pub workspace_id: String,
    pub session_id: String,
    pub attempt_id: String,
    pub token_hash_sha256: Option<String>,
    pub token_generation: u64,
    pub scope: SandboxTokenScope,
    pub sealed_egress_ca: Option<String>,
    pub ca_cert_pem: String,
    pub ca_common_name: String,
    pub ca_spki_der_b64: String,
    pub network_policy: EnvironmentNetworkPolicy,
    #[serde(default)]
    pub mcp_hosts: Vec<String>,
    #[serde(default)]
    pub vault_forward_rules: Vec<VaultForwardRule>,
    #[serde(default)]
    pub placeholder_bindings: Vec<PlaceholderVaultBindingMeta>,
    pub created_at_ms: i64,
    pub expires_at_ms: i64,
    #[serde(default)]
    pub settled_at_ms: Option<i64>,
    #[serde(default)]
    pub allow_loopback_for_test: bool,
}

/// Result of `POST /v1/oma/egress/resolve`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ResolveHostDecision {
    pub allow: bool,
    pub inject: bool,
    pub host: String,
    pub matched_class: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    pub attempt_id: String,
}

/// Result of `POST /v1/oma/egress/sign`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SignedLeafCertificate {
    pub cert_pem: String,
    pub ca_cert_pem: String,
    pub host: String,
    pub expires_at_ms: i64,
    pub attempt_id: String,
}

/// Input to `POST /v1/oma/egress/forward`.
#[derive(Debug, Clone)]
pub struct GatewayForwardInput {
    pub method: String,
    pub url: String,
    pub headers: Vec<(String, String)>,
    pub body: Vec<u8>,
}

/// Output from `POST /v1/oma/egress/forward`.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GatewayForwardOutput {
    pub status: u16,
    pub headers: Vec<(String, String)>,
    pub body_base64: String,
    pub injected_credentials: bool,
    pub scrubbed_echoes: bool,
}

/// Ring 3 General Cross-Sandbox Egress Gateway service.
pub struct EgressGatewayService {
    storage: Arc<dyn StoragePort>,
    vault: Arc<VaultService>,
    http: reqwest::Client,
    max_leaf_signs_per_attempt: u64,
    leaf_ttl_secs: i64,
    max_response_bytes: usize,
    upstream_timeout: Duration,
    leaf_sign_counts: Mutex<BTreeMap<String, u64>>,
}

impl EgressGatewayService {
    pub fn new(storage: Arc<dyn StoragePort>, vault: Arc<VaultService>) -> Self {
        let http = reqwest::Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(DEFAULT_UPSTREAM_TIMEOUT)
            .build()
            .unwrap_or_else(|_| reqwest::Client::new());
        Self {
            storage,
            vault,
            http,
            max_leaf_signs_per_attempt: DEFAULT_MAX_LEAF_SIGNS_PER_ATTEMPT,
            leaf_ttl_secs: DEFAULT_LEAF_TTL_SECS,
            max_response_bytes: DEFAULT_MAX_RESPONSE_BYTES,
            upstream_timeout: DEFAULT_UPSTREAM_TIMEOUT,
            leaf_sign_counts: Mutex::new(BTreeMap::new()),
        }
    }

    pub fn with_max_leaf_signs_per_attempt(mut self, max_signs: u64) -> Self {
        self.max_leaf_signs_per_attempt = max_signs.max(1);
        self
    }

    pub fn with_leaf_ttl_secs(mut self, ttl_secs: i64) -> Self {
        self.leaf_ttl_secs = ttl_secs.max(60);
        self
    }

    pub fn with_max_response_bytes(mut self, max_bytes: usize) -> Self {
        self.max_response_bytes = max_bytes.max(1024);
        self
    }

    async fn load_fence_raw(&self, session_id: &str) -> Result<Option<EgressFenceRecord>, String> {
        let bond = self
            .storage
            .get_bond(EGRESS_FENCE_STORAGE_NAMESPACE, &fence_bond_id(session_id))
            .await
            .map_err(|e| format!("failed to load egress fence: {e}"))?;
        let Some(bond) = bond.filter(|b| b.kind == EGRESS_FENCE_BOND_KIND) else {
            return Ok(None);
        };
        let rec: EgressFenceRecord = serde_json::from_value(bond.config)
            .map_err(|e| format!("corrupt egress fence record: {e}"))?;
        Ok(Some(rec))
    }

    async fn save_fence_raw(&self, rec: &EgressFenceRecord, now_ms: i64) -> Result<(), String> {
        let status = if rec.settled_at_ms.is_some() {
            "settled"
        } else {
            "active"
        };
        self.storage
            .upsert_bond(BondRecord {
                workspace_id: EGRESS_FENCE_STORAGE_NAMESPACE.to_string(),
                bond_id: fence_bond_id(&rec.session_id),
                kind: EGRESS_FENCE_BOND_KIND.to_string(),
                endpoint: rec.attempt_id.clone(),
                config: serde_json::to_value(rec).map_err(|e| e.to_string())?,
                status: status.to_string(),
                created_at_ms: rec.created_at_ms,
                updated_at_ms: now_ms,
            })
            .await
            .map(|_| ())
            .map_err(|e| format!("failed to persist egress fence: {e}"))
    }

    /// Mints a fresh per-attempt Vault-sealed ECDSA P-256 CA (`pathlen:0`) + `oma_sbx_` token +
    /// HMAC-derived `oma_vault_*` placeholders, driven through ILVM `egress_ca_leaf_signing_v1`
    /// under `OnViolation::FailFast` (`INV-S35`, `INV-SEC8`).
    pub async fn mint_attempt_fence(
        &self,
        req: MintAttemptFenceRequest,
        now_ms: i64,
    ) -> Result<MintedAttemptFence, EgressGatewayError> {
        if req.workspace_id.trim().is_empty()
            || req.session_id.trim().is_empty()
            || req.attempt_id.trim().is_empty()
        {
            return Err(EgressGatewayError::new(
                400,
                "invalid_fence_request",
                "workspace_id, session_id, and attempt_id must be non-empty",
            ));
        }
        let vault_secret_names: Vec<String> = req
            .placeholder_specs
            .iter()
            .map(|s| s.secret_name.clone())
            .collect();
        validate_sandbox_env_bindings(&req.plain_env, &vault_secret_names)
            .map_err(|e| EgressGatewayError::new(400, "invalid_env_binding", e))?;

        let root_secret = self.vault.keyring().derive_placeholder_root_secret();
        let mut placeholder_env = BTreeMap::new();
        let mut placeholder_bindings = Vec::with_capacity(req.placeholder_specs.len());
        for spec in &req.placeholder_specs {
            let ph = derive_vault_placeholder(
                &root_secret,
                &req.workspace_id,
                &req.session_id,
                &spec.credential_id,
            )
            .map_err(|e| EgressGatewayError::new(400, "placeholder_derivation_failed", e))?;
            placeholder_env.insert(spec.secret_name.clone(), ph.clone());
            placeholder_bindings.push(PlaceholderVaultBindingMeta {
                placeholder: ph,
                secret_name: spec.secret_name.clone(),
                vault_id: spec.vault_id.clone(),
                credential_id: spec.credential_id.clone(),
                allowed_hosts: spec.allowed_hosts.clone(),
                allow_body_injection: spec.allow_body_injection,
            });
        }

        let ttl_ms = req.ttl_ms.max(60_000);
        let expires_at_ms = now_ms.saturating_add(ttl_ms);

        struct MintPort<'a> {
            svc: &'a EgressGatewayService,
            req: &'a MintAttemptFenceRequest,
            placeholder_bindings: Vec<PlaceholderVaultBindingMeta>,
            placeholder_env: BTreeMap<String, String>,
            now_ms: i64,
            expires_at_ms: i64,
            result: Mutex<Option<Result<MintedAttemptFence, EgressGatewayError>>>,
        }

        impl<'a> ecl_tokio::EgressCaLeafSigningAsyncPort for MintPort<'a> {
            async fn execute<'b>(
                &'b self,
                effect: ecl::Effect,
                _state: &'b ecl::EgressCaLeafSigning,
            ) -> ecl::EffectOutcome {
                if !matches!(effect, ecl::Effect::MintAttemptCaAndToken) {
                    return ecl::EffectOutcome::Rejected;
                }
                let run = async {
                    let rng = SystemRandom::new();
                    let pkcs8 = EcdsaKeyPair::generate_pkcs8(&ECDSA_P256_SHA256_ASN1_SIGNING, &rng)
                        .map_err(|_| {
                            EgressGatewayError::new(
                                500,
                                "ca_keygen_failed",
                                "ECDSA P-256 CA key generation failed",
                            )
                        })?;
                    let kp = EcdsaKeyPair::from_pkcs8(
                        &ECDSA_P256_SHA256_ASN1_SIGNING,
                        pkcs8.as_ref(),
                        &rng,
                    )
                    .map_err(|_| {
                        EgressGatewayError::new(
                            500,
                            "ca_key_parse_failed",
                            "generated ECDSA P-256 CA PKCS#8 parse failed",
                        )
                    })?;
                    let ca_spki_der =
                        encode_p256_spki_der(kp.public_key().as_ref()).map_err(|e| {
                            EgressGatewayError::new(500, "ca_spki_encode_failed", e)
                        })?;

                    let mut ca_cn = format!("OpenMA Egress CA {}", self.req.attempt_id);
                    if ca_cn.len() > 60 {
                        ca_cn.truncate(60);
                    }
                    let serial = generate_x509_serial()
                        .map_err(|e| EgressGatewayError::new(500, "csprng_failed", e))?;
                    let not_before_secs = (self.now_ms / 1_000).saturating_sub(60);
                    let not_after_secs = (self.expires_at_ms / 1_000).max(not_before_secs + 300);
                    let ca_tbs = build_ca_tbs_certificate_der(
                        &serial,
                        &ca_cn,
                        &ca_spki_der,
                        not_before_secs,
                        not_after_secs,
                    );
                    let ca_sig = kp.sign(&rng, &ca_tbs).map_err(|_| {
                        EgressGatewayError::new(
                            500,
                            "ca_sign_failed",
                            "self-signing ECDSA P-256 CA certificate failed",
                        )
                    })?;
                    let ca_cert_pem = assemble_signed_x509_pem(&ca_tbs, ca_sig.as_ref());

                    let attempt_key =
                        format!("{}:{}", self.req.session_id, self.req.attempt_id);
                    let aad = ca_aad(&self.req.workspace_id, &attempt_key);
                    let sealed_ca = self
                        .svc
                        .vault
                        .keyring()
                        .seal_bytes(&aad, pkcs8.as_ref())
                        .map_err(|e| {
                            EgressGatewayError::new(
                                500,
                                "ca_vault_seal_failed",
                                format!("Vault sealing of attempt CA failed: {e}"),
                            )
                        })?;

                    let raw_token = generate_sandbox_token()
                        .map_err(|e| EgressGatewayError::new(500, "csprng_failed", e))?;
                    let token_hash = hash_sandbox_token(&raw_token).map_err(|e| {
                        EgressGatewayError::new(500, "token_hash_failed", e)
                    })?;

                    let record = EgressFenceRecord {
                        workspace_id: self.req.workspace_id.clone(),
                        session_id: self.req.session_id.clone(),
                        attempt_id: self.req.attempt_id.clone(),
                        token_hash_sha256: Some(token_hash),
                        token_generation: 1,
                        scope: self.req.scope,
                        sealed_egress_ca: Some(sealed_ca),
                        ca_cert_pem: ca_cert_pem.clone(),
                        ca_common_name: ca_cn,
                        ca_spki_der_b64: base64_encode(&ca_spki_der),
                        network_policy: self.req.network_policy.clone(),
                        mcp_hosts: self.req.mcp_hosts.clone(),
                        vault_forward_rules: self.req.vault_forward_rules.clone(),
                        placeholder_bindings: self.placeholder_bindings.clone(),
                        created_at_ms: self.now_ms,
                        expires_at_ms: self.expires_at_ms,
                        settled_at_ms: None,
                        allow_loopback_for_test: self.req.allow_loopback_for_test,
                    };
                    self.svc
                        .save_fence_raw(&record, self.now_ms)
                        .await
                        .map_err(|e| EgressGatewayError::new(500, "fence_persist_failed", e))?;

                    Ok(MintedAttemptFence {
                        workspace_id: self.req.workspace_id.clone(),
                        session_id: self.req.session_id.clone(),
                        attempt_id: self.req.attempt_id.clone(),
                        sandbox_token: raw_token,
                        token_generation: 1,
                        scope: self.req.scope,
                        ca_cert_pem,
                        placeholder_env: self.placeholder_env.clone(),
                        expires_at_ms: self.expires_at_ms,
                    })
                }
                .await;

                let ok = run.is_ok();
                *self.result.lock().unwrap_or_else(|e| e.into_inner()) = Some(run);
                if ok {
                    ecl::EffectOutcome::MintAttemptCaAndTokenOk(true)
                } else {
                    ecl::EffectOutcome::Rejected
                }
            }
        }

        let port = MintPort {
            svc: self,
            req: &req,
            placeholder_bindings,
            placeholder_env,
            now_ms,
            expires_at_ms,
            result: Mutex::new(None),
        };
        let mut machine = ecl::Machine::new();
        let outcome = ecl_tokio::drive_tokio(
            &mut machine,
            ecl::Input::StartMintAttemptFence {
                scope: req.scope.to_ilvm_scope(),
            },
            &port,
            8,
            ecl::OnViolation::FailFast,
        )
        .await
        .map_err(|e| EgressGatewayError::new(500, "ilvm_violation", e))?;

        let minted = port
            .result
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .take();
        match (outcome.finished, minted) {
            (Some(Ok(())), Some(Ok(fence))) => Ok(fence),
            (_, Some(Err(err))) => Err(err),
            (Some(Err(code)), _) => Err(EgressGatewayError::new(500, code, code)),
            _ => Err(EgressGatewayError::new(
                500,
                "mint_incomplete",
                "attempt fence minting did not reach quiescence",
            )),
        }
    }

    /// Same-attempt execution-fenced sandbox token rotation (`INV-S35`):
    /// replaces `token_hash_sha256` and increments `token_generation` while keeping the same
    /// attempt's `sealed_egress_ca` and `ca_cert_pem` intact! Old token fails immediately with `401`.
    pub async fn rotate_sandbox_token(
        &self,
        workspace_id: &str,
        session_id: &str,
        now_ms: i64,
    ) -> Result<(String, u64), EgressGatewayError> {
        let Some(existing) = self
            .load_fence_raw(session_id)
            .await
            .map_err(|e| EgressGatewayError::new(500, "fence_load_failed", e))?
        else {
            return Err(EgressGatewayError::new(
                404,
                "fence_not_found",
                format!("no active egress fence for session `{session_id}`"),
            ));
        };
        if existing.workspace_id != workspace_id {
            return Err(EgressGatewayError::new(
                403,
                "workspace_mismatch",
                "workspace does not own this egress fence",
            ));
        }
        if existing.settled_at_ms.is_some()
            || existing.token_hash_sha256.is_none()
            || existing.sealed_egress_ca.is_none()
        {
            return Err(EgressGatewayError::new(
                409,
                "fence_settled",
                "cannot rotate token on a settled egress fence",
            ));
        }

        struct RotatePort<'a> {
            svc: &'a EgressGatewayService,
            existing: EgressFenceRecord,
            now_ms: i64,
            result: Mutex<Option<Result<(String, u64), EgressGatewayError>>>,
        }

        impl<'a> ecl_tokio::EgressCaLeafSigningAsyncPort for RotatePort<'a> {
            async fn execute<'b>(
                &'b self,
                effect: ecl::Effect,
                _state: &'b ecl::EgressCaLeafSigning,
            ) -> ecl::EffectOutcome {
                if !matches!(effect, ecl::Effect::RotateAttemptTokenCas) {
                    return ecl::EffectOutcome::Rejected;
                }
                let run = async {
                    let next_token = generate_sandbox_token()
                        .map_err(|e| EgressGatewayError::new(500, "csprng_failed", e))?;
                    let next_hash = hash_sandbox_token(&next_token)
                        .map_err(|e| EgressGatewayError::new(500, "token_hash_failed", e))?;
                    let mut updated = self.existing.clone();
                    updated.token_hash_sha256 = Some(next_hash);
                    updated.token_generation = updated.token_generation.saturating_add(1);
                    self.svc
                        .save_fence_raw(&updated, self.now_ms)
                        .await
                        .map_err(|e| EgressGatewayError::new(500, "fence_persist_failed", e))?;
                    Ok((next_token, updated.token_generation))
                }
                .await;
                let ok = run.is_ok();
                *self.result.lock().unwrap_or_else(|e| e.into_inner()) = Some(run);
                if ok {
                    ecl::EffectOutcome::RotateAttemptTokenCasOk(true)
                } else {
                    ecl::EffectOutcome::Rejected
                }
            }
        }

        let mut machine = project_active_machine(&existing, false);
        let port = RotatePort {
            svc: self,
            existing,
            now_ms,
            result: Mutex::new(None),
        };
        let outcome = ecl_tokio::drive_tokio(
            &mut machine,
            ecl::Input::StartRotateSandboxToken,
            &port,
            8,
            ecl::OnViolation::FailFast,
        )
        .await
        .map_err(|e| EgressGatewayError::new(500, "ilvm_violation", e))?;
        let rotated = port
            .result
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .take();
        match (outcome.finished, rotated) {
            (Some(Ok(())), Some(Ok(val))) => Ok(val),
            (_, Some(Err(err))) => Err(err),
            (Some(Err(code)), _) => Err(EgressGatewayError::new(500, code, code)),
            _ => Err(EgressGatewayError::new(
                500,
                "rotate_incomplete",
                "token rotation did not reach quiescence",
            )),
        }
    }

    /// Atomically settles the attempt and purges BOTH `token_hash_sha256` AND `sealed_egress_ca`
    /// (`INV-S35`, `INV-L35`). Idempotent if already settled.
    pub async fn settle_and_purge_attempt(
        &self,
        workspace_id: &str,
        session_id: &str,
        now_ms: i64,
    ) -> Result<(), EgressGatewayError> {
        let Some(existing) = self
            .load_fence_raw(session_id)
            .await
            .map_err(|e| EgressGatewayError::new(500, "fence_load_failed", e))?
        else {
            return Ok(());
        };
        if existing.workspace_id != workspace_id {
            return Err(EgressGatewayError::new(
                403,
                "workspace_mismatch",
                "workspace does not own this egress fence",
            ));
        }
        if existing.settled_at_ms.is_some()
            && existing.token_hash_sha256.is_none()
            && existing.sealed_egress_ca.is_none()
        {
            return Ok(());
        }

        struct PurgePort<'a> {
            svc: &'a EgressGatewayService,
            existing: EgressFenceRecord,
            now_ms: i64,
            err: Mutex<Option<EgressGatewayError>>,
        }

        impl<'a> ecl_tokio::EgressCaLeafSigningAsyncPort for PurgePort<'a> {
            async fn execute<'b>(
                &'b self,
                effect: ecl::Effect,
                _state: &'b ecl::EgressCaLeafSigning,
            ) -> ecl::EffectOutcome {
                if !matches!(effect, ecl::Effect::PurgeAttemptCaAndToken) {
                    return ecl::EffectOutcome::Rejected;
                }
                let mut settled = self.existing.clone();
                settled.token_hash_sha256 = None;
                settled.sealed_egress_ca = None;
                settled.settled_at_ms = Some(self.now_ms);
                if let Err(e) = self.svc.save_fence_raw(&settled, self.now_ms).await {
                    *self.err.lock().unwrap_or_else(|e| e.into_inner()) =
                        Some(EgressGatewayError::new(500, "fence_purge_failed", e));
                    return ecl::EffectOutcome::Rejected;
                }
                self.svc
                    .leaf_sign_counts
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .remove(&self.existing.attempt_id);
                ecl::EffectOutcome::PurgeAttemptCaAndTokenOk(true)
            }
        }

        let mut machine = project_active_machine(&existing, false);
        let port = PurgePort {
            svc: self,
            existing,
            now_ms,
            err: Mutex::new(None),
        };
        let outcome = ecl_tokio::drive_tokio(
            &mut machine,
            ecl::Input::StartSettleAndPurgeAttempt,
            &port,
            8,
            ecl::OnViolation::FailFast,
        )
        .await
        .map_err(|e| EgressGatewayError::new(500, "ilvm_violation", e))?;

        if let Some(err) = port.err.lock().unwrap_or_else(|e| e.into_inner()).take() {
            return Err(err);
        }
        match outcome.finished {
            Some(Ok(())) => Ok(()),
            Some(Err(code)) => Err(EgressGatewayError::new(500, code, code)),
            None => Err(EgressGatewayError::new(
                500,
                "purge_incomplete",
                "attempt purge did not reach quiescence",
            )),
        }
    }

    /// Zero-cache, constant-time execution-fence authentication for `Authorization: Basic ...`.
    /// 1. Validates `oma_sbx_` prefix + length + CRC32 BEFORE hitting storage.
    /// 2. Reads live fence record from storage (ZERO in-memory auth cache -> instant revocation!).
    /// 3. Verifies active (unsettled), unexpired, workspace match (if provided), scope allows egress,
    ///    and constant-time SHA-256 hash equality.
    pub async fn authenticate_basic_fence(
        &self,
        auth_header: Option<&str>,
        now_ms: i64,
    ) -> Result<EgressFenceRecord, EgressGatewayError> {
        let Some(raw_auth) = auth_header.map(str::trim).filter(|s| !s.is_empty()) else {
            return Err(EgressGatewayError::new(
                401,
                "missing_sandbox_auth",
                "Authorization: Basic <base64(session_id:oma_sbx_token)> is required",
            ));
        };
        let (user_part, token) = parse_basic_session_token(raw_auth)
            .map_err(|e| EgressGatewayError::new(401, "invalid_sandbox_token", e))?;
        let (expected_ws, session_id) = match user_part.split_once('/') {
            Some((ws, sid)) if !ws.is_empty() && !sid.is_empty() => (Some(ws), sid),
            _ => (None, user_part.as_str()),
        };

        let provided_hash = hash_sandbox_token(&token)
            .map_err(|e| EgressGatewayError::new(401, "invalid_sandbox_token", e))?;

        let Some(fence) = self
            .load_fence_raw(session_id)
            .await
            .map_err(|e| EgressGatewayError::new(500, "fence_load_failed", e))?
        else {
            return Err(EgressGatewayError::new(
                401,
                "fence_not_found",
                "no active execution fence for this session",
            ));
        };
        if let Some(ws) = expected_ws
            && fence.workspace_id != ws
        {
            return Err(EgressGatewayError::new(
                401,
                "fence_workspace_mismatch",
                "sandbox token workspace does not match active execution fence",
            ));
        }
        if fence.settled_at_ms.is_some() {
            return Err(EgressGatewayError::new(
                401,
                "fence_settled",
                "execution fence has been settled and revoked",
            ));
        }
        if now_ms >= fence.expires_at_ms {
            return Err(EgressGatewayError::new(
                401,
                "fence_expired",
                "execution fence token has expired",
            ));
        }
        if !fence.scope.allows_egress_gateway() {
            return Err(EgressGatewayError::new(
                403,
                "insufficient_token_scope",
                "sandbox token scope does not authorize egress gateway access",
            ));
        }
        let Some(ref stored_hash) = fence.token_hash_sha256 else {
            return Err(EgressGatewayError::new(
                401,
                "fence_token_purged",
                "execution fence token hash has been purged",
            ));
        };
        if !constant_time_eq(provided_hash.as_bytes(), stored_hash.as_bytes()) {
            return Err(EgressGatewayError::new(
                401,
                "token_hash_mismatch",
                "sandbox token does not match active attempt fence (revoked or rotated)",
            ));
        }
        Ok(fence)
    }

    /// Evaluates whether `raw_host` is allowed by the session's `EnvironmentNetworkPolicy` and
    /// whether selective MITM credential injection applies (`inject == true` ONLY if the host
    /// matches a Vault forwarding rule OR a Vault placeholder binding!).
    pub fn resolve_host(
        &self,
        fence: &EgressFenceRecord,
        raw_host: &str,
    ) -> Result<ResolveHostDecision, EgressGatewayError> {
        let norm_host = validate_leaf_sign_hostname(raw_host, fence.allow_loopback_for_test)
            .map_err(|e| EgressGatewayError::new(400, "invalid_host", e))?;

        match evaluate_egress_policy(
            &fence.network_policy,
            &fence.mcp_hosts,
            &fence.vault_forward_rules,
            &norm_host,
            fence.allow_loopback_for_test,
        ) {
            EgressEvaluationResult::Deny { code, reason, .. } => Ok(ResolveHostDecision {
                allow: false,
                inject: false,
                host: norm_host,
                matched_class: code,
                reason: Some(reason),
                attempt_id: fence.attempt_id.clone(),
            }),
            EgressEvaluationResult::Allow {
                matched_class,
                vault_forward_rule,
                ..
            } => {
                let placeholder_matches = fence.placeholder_bindings.iter().any(|b| {
                    b.allowed_hosts
                        .iter()
                        .any(|pat| host_matches_pattern(&norm_host, pat))
                });
                let inject = vault_forward_rule.is_some() || placeholder_matches;
                Ok(ResolveHostDecision {
                    allow: true,
                    inject,
                    host: norm_host,
                    matched_class,
                    reason: None,
                    attempt_id: fence.attempt_id.clone(),
                })
            }
        }
    }

    /// Signs a short-lived single-DNS-SAN `serverAuth` leaf certificate using the attempt's
    /// Vault-sealed ECDSA P-256 CA (`INV-S35`, `INV-SEC8`), driven through ILVM
    /// `egress_ca_leaf_signing_v1` under `OnViolation::FailFast`.
    /// - Invalid/wildcard/IP/SSRF host -> `400`
    /// - Denied host OR non-inject HTTPS host -> `403` (selective MITM only!)
    /// - Per-attempt signing budget exceeded -> `429`
    pub async fn sign_leaf_certificate(
        &self,
        fence: &EgressFenceRecord,
        raw_host: &str,
        spki_pem: Option<&str>,
        spki_der_b64: Option<&str>,
        now_ms: i64,
    ) -> Result<SignedLeafCertificate, EgressGatewayError> {
        let decision = self.resolve_host(fence, raw_host)?;
        let leaf_spki_der = parse_spki_pem_or_b64(spki_pem, spki_der_b64)
            .map_err(|e| EgressGatewayError::new(400, "invalid_leaf_spki", e))?;

        let host_policy = if !decision.allow {
            ecl::HostPolicy::DeniedOrSsrf
        } else if !decision.inject {
            ecl::HostPolicy::NonInjectHttps
        } else {
            ecl::HostPolicy::InjectAllowed
        };

        let current_count = {
            let counts = self
                .leaf_sign_counts
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            counts.get(&fence.attempt_id).copied().unwrap_or(0)
        };
        let rate_limited = current_count >= self.max_leaf_signs_per_attempt;

        struct SignPort<'a> {
            svc: &'a EgressGatewayService,
            fence: &'a EgressFenceRecord,
            norm_host: &'a str,
            leaf_spki_der: &'a [u8],
            now_ms: i64,
            result: Mutex<Option<Result<SignedLeafCertificate, EgressGatewayError>>>,
        }

        impl<'a> ecl_tokio::EgressCaLeafSigningAsyncPort for SignPort<'a> {
            async fn execute<'b>(
                &'b self,
                effect: ecl::Effect,
                _state: &'b ecl::EgressCaLeafSigning,
            ) -> ecl::EffectOutcome {
                let ecl::Effect::SignLeafWithVaultCa {
                    host: ecl::HostPolicy::InjectAllowed,
                } = effect
                else {
                    return ecl::EffectOutcome::Rejected;
                };
                let run = (|| -> Result<SignedLeafCertificate, EgressGatewayError> {
                    let Some(ref sealed_ca) = self.fence.sealed_egress_ca else {
                        return Err(EgressGatewayError::new(
                            401,
                            "ca_purged",
                            "attempt CA has been purged",
                        ));
                    };
                    let attempt_key =
                        format!("{}:{}", self.fence.session_id, self.fence.attempt_id);
                    let aad = ca_aad(&self.fence.workspace_id, &attempt_key);
                    let pkcs8 = self
                        .svc
                        .vault
                        .keyring()
                        .open_bytes(&aad, sealed_ca)
                        .map_err(|e| {
                            EgressGatewayError::new(
                                500,
                                "ca_unseal_failed",
                                format!("Vault unseal of attempt CA failed: {e}"),
                            )
                        })?;
                    let rng = SystemRandom::new();
                    let kp = EcdsaKeyPair::from_pkcs8(
                        &ECDSA_P256_SHA256_ASN1_SIGNING,
                        &pkcs8,
                        &rng,
                    )
                    .map_err(|_| {
                        EgressGatewayError::new(
                            500,
                            "ca_key_corrupt",
                            "unsealed ECDSA P-256 CA key failed to parse",
                        )
                    })?;
                    let ca_spki_der = base64_decode(&self.fence.ca_spki_der_b64).map_err(|_| {
                        EgressGatewayError::new(500, "ca_spki_corrupt", "corrupt CA SPKI base64")
                    })?;

                    let serial = generate_x509_serial()
                        .map_err(|e| EgressGatewayError::new(500, "csprng_failed", e))?;
                    let not_before_secs = (self.now_ms / 1_000).saturating_sub(60);
                    let max_exp_secs = self.fence.expires_at_ms / 1_000;
                    let leaf_exp_secs = (self.now_ms / 1_000)
                        .saturating_add(self.svc.leaf_ttl_secs)
                        .min(max_exp_secs)
                        .max(not_before_secs + 60);

                    let leaf_tbs = build_leaf_tbs_certificate_der(
                        &serial,
                        &self.fence.ca_common_name,
                        &ca_spki_der,
                        self.norm_host,
                        self.leaf_spki_der,
                        not_before_secs,
                        leaf_exp_secs,
                    )
                    .map_err(|e| EgressGatewayError::new(400, "leaf_tbs_failed", e))?;
                    let sig = kp.sign(&rng, &leaf_tbs).map_err(|_| {
                        EgressGatewayError::new(
                            500,
                            "leaf_sign_failed",
                            "ECDSA P-256 leaf signing failed",
                        )
                    })?;
                    let cert_pem = assemble_signed_x509_pem(&leaf_tbs, sig.as_ref());

                    {
                        let mut counts = self
                            .svc
                            .leaf_sign_counts
                            .lock()
                            .unwrap_or_else(|e| e.into_inner());
                        let entry = counts.entry(self.fence.attempt_id.clone()).or_insert(0);
                        *entry = entry.saturating_add(1);
                    }

                    Ok(SignedLeafCertificate {
                        cert_pem,
                        ca_cert_pem: self.fence.ca_cert_pem.clone(),
                        host: self.norm_host.to_string(),
                        expires_at_ms: leaf_exp_secs.saturating_mul(1_000),
                        attempt_id: self.fence.attempt_id.clone(),
                    })
                })();
                let ok = run.is_ok();
                *self.result.lock().unwrap_or_else(|e| e.into_inner()) = Some(run);
                if ok {
                    ecl::EffectOutcome::SignLeafWithVaultCaOk(true)
                } else {
                    ecl::EffectOutcome::Rejected
                }
            }
        }

        let mut machine = project_active_machine(fence, rate_limited);
        let port = SignPort {
            svc: self,
            fence,
            norm_host: &decision.host,
            leaf_spki_der: &leaf_spki_der,
            now_ms,
            result: Mutex::new(None),
        };
        let outcome = ecl_tokio::drive_tokio(
            &mut machine,
            ecl::Input::StartSignLeafCertificate { host: host_policy },
            &port,
            8,
            ecl::OnViolation::FailFast,
        )
        .await
        .map_err(|e| EgressGatewayError::new(500, "ilvm_violation", e))?;

        if let Some(res) = port.result.lock().unwrap_or_else(|e| e.into_inner()).take() {
            return res;
        }
        match outcome.finished {
            Some(Err("sign_non_inject_forbidden")) => Err(EgressGatewayError::new(
                403,
                "sign_non_inject_forbidden",
                format!(
                    "leaf signing refused for `{}`: host is denied or has no Vault injection rules (use direct passthrough)",
                    decision.host
                ),
            )),
            Some(Err("sign_rate_limited")) => Err(EgressGatewayError::new(
                429,
                "sign_rate_limited",
                format!(
                    "per-attempt leaf signing limit ({}) exceeded for `{}`",
                    self.max_leaf_signs_per_attempt, fence.attempt_id
                ),
            )),
            Some(Err(code)) => Err(EgressGatewayError::new(403, code, code)),
            _ => Err(EgressGatewayError::new(
                500,
                "sign_incomplete",
                "leaf signing did not complete",
            )),
        }
    }

    /// Forwards an upstream HTTP/HTTPS request on behalf of a fenced sandbox (`POST /v1/oma/egress/forward`):
    /// - Strict canonical URL parser (`400` on backslashes, userinfo, malformed URL)
    /// - `EnvironmentNetworkPolicy` check (`403` on deny)
    /// - Live DNS SSRF pinning (checks EVERY resolved IP, pins via `reqwest::ClientBuilder::resolve_to_addrs`)
    /// - Fail-closed HTTPS-only Vault forward rules + `oma_vault_*` placeholder substitution
    ///   (incl. HTTP Basic and opt-in JSON/form bodies, rejecting pre-signed SigV4/OAuth1)
    /// - Zero redirects, bounded response streaming, and response header echo scrubbing!
    pub async fn forward_request(
        &self,
        fence: &EgressFenceRecord,
        input: GatewayForwardInput,
    ) -> Result<GatewayForwardOutput, EgressGatewayError> {
        let canon = parse_canonical_egress_url(&input.url)
            .map_err(|e| EgressGatewayError::new(400, "invalid_target_url", e))?;
        let method = reqwest::Method::from_bytes(input.method.trim().to_ascii_uppercase().as_bytes())
            .map_err(|_| {
                EgressGatewayError::new(
                    400,
                    "invalid_method",
                    format!("invalid HTTP method `{}`", input.method),
                )
            })?;

        let eval = evaluate_egress_policy(
            &fence.network_policy,
            &fence.mcp_hosts,
            &fence.vault_forward_rules,
            &canon.host,
            fence.allow_loopback_for_test,
        );
        let matched_vault_rule = match eval {
            EgressEvaluationResult::Deny { code, reason, .. } => {
                return Err(EgressGatewayError::new(403, code, reason));
            }
            EgressEvaluationResult::Allow {
                vault_forward_rule, ..
            } => vault_forward_rule,
        };

        // 1. Live DNS SSRF resolution + pinning
        let verified_addrs: Vec<SocketAddr> = tokio::net::lookup_host((canon.host.as_str(), canon.port))
            .await
            .map_err(|e| {
                EgressGatewayError::new(
                    502,
                    "dns_resolution_failed",
                    format!("DNS resolution failed for `{}`: {e}", canon.host),
                )
            })?
            .collect();
        if verified_addrs.is_empty() {
            return Err(EgressGatewayError::new(
                502,
                "dns_resolution_empty",
                format!("DNS returned no addresses for `{}`", canon.host),
            ));
        }
        if !fence.allow_loopback_for_test {
            for addr in &verified_addrs {
                if is_forbidden_socket_ip(addr.ip()) {
                    return Err(EgressGatewayError::new(
                        403,
                        "ssrf_dns_rebinding_blocked",
                        format!(
                            "resolved IP {} for `{}` is forbidden (private/loopback/metadata)",
                            addr.ip(),
                            canon.host
                        ),
                    ));
                }
            }
        }

        // 2. Discover placeholders present in headers / Basic / body & resolve ONLY needed Vault secrets
        let mut needed_placeholders: Vec<String> = Vec::new();
        for (k, v) in &input.headers {
            for ph in extract_vault_placeholders(v) {
                if !needed_placeholders.contains(&ph) {
                    needed_placeholders.push(ph);
                }
            }
            if k.eq_ignore_ascii_case("authorization")
                && let Some(b64) = v
                    .trim()
                    .strip_prefix("Basic ")
                    .or_else(|| v.trim().strip_prefix("basic "))
                && let Ok(bytes) = base64_decode(b64.trim())
                && let Ok(decoded) = String::from_utf8(bytes)
            {
                for ph in extract_vault_placeholders(&decoded) {
                    if !needed_placeholders.contains(&ph) {
                        needed_placeholders.push(ph);
                    }
                }
            }
        }
        if let Ok(body_str) = std::str::from_utf8(&input.body) {
            for ph in extract_vault_placeholders(body_str) {
                if !needed_placeholders.contains(&ph) {
                    needed_placeholders.push(ph);
                }
            }
        }

        let mut resolved_bindings = Vec::new();
        for meta in &fence.placeholder_bindings {
            if needed_placeholders.iter().any(|p| p == &meta.placeholder) {
                let real_val = self
                    .vault
                    .resolve_raw_secret_value(
                        &fence.workspace_id,
                        &meta.vault_id,
                        &meta.credential_id,
                    )
                    .await
                    .map_err(|e| EgressGatewayError::new(403, "credential_missing", e))?;
                resolved_bindings.push(ResolvedPlaceholderBinding {
                    placeholder: meta.placeholder.clone(),
                    secret_name: meta.secret_name.clone(),
                    vault_id: meta.vault_id.clone(),
                    credential_id: meta.credential_id.clone(),
                    real_value: real_val,
                    allowed_hosts: meta.allowed_hosts.clone(),
                    allow_body_injection: meta.allow_body_injection,
                });
            }
        }

        let sub_outcome = substitute_vault_placeholders(
            &input.headers,
            &input.body,
            &canon.host,
            &canon.scheme,
            &canon.canonical_url,
            &resolved_bindings,
            fence.allow_loopback_for_test,
        )
        .map_err(|(code, msg)| EgressGatewayError::new(403, code, msg))?;

        // 3. Host-bound Vault forwarding rule injection (HTTPS-only, rejects pre-signed requests)
        let mut injected_headers = BTreeMap::new();
        if let Some(rule) = matched_vault_rule {
            if !fence.allow_loopback_for_test && canon.scheme != "https" {
                return Err(EgressGatewayError::new(
                    403,
                    "vault_plaintext_http_forbidden",
                    format!(
                        "Vault credential forwarding for `{}` requires HTTPS",
                        canon.host
                    ),
                ));
            }
            if is_already_signed_request(&sub_outcome.headers, &canon.canonical_url) {
                return Err(EgressGatewayError::new(
                    403,
                    "vault_signed_request_forbidden",
                    "refusing to inject Vault credentials into an already-signed request (SigV4/OAuth1)",
                ));
            }
            let mut hdrs = self
                .vault
                .resolve_http_headers(&fence.workspace_id, &rule.vault_id, &rule.credential_id)
                .await
                .map_err(|e| EgressGatewayError::new(403, "vault_credential_revoked", e))?;
            if let Some(ref custom_hdr) = rule.header_name
                && let Some(val) = hdrs.remove("Authorization")
            {
                hdrs.insert(custom_hdr.clone(), val);
            }
            injected_headers = hdrs;
        }

        let injected_credentials =
            !sub_outcome.substituted_pairs.is_empty() || !injected_headers.is_empty();

        // 4. Build IP-pinned reqwest client (zero redirects, zero proxy recursion)
        let pinned_client = reqwest::Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(self.upstream_timeout)
            .resolve_to_addrs(&canon.host, &verified_addrs)
            .build()
            .unwrap_or_else(|_| self.http.clone());

        let injected_lower: Vec<String> = injected_headers
            .keys()
            .map(|k| k.to_ascii_lowercase())
            .collect();
        let mut req_builder = pinned_client.request(method, &canon.canonical_url);
        for (k, v) in &sub_outcome.headers {
            let lower = k.to_ascii_lowercase();
            if matches!(
                lower.as_str(),
                "host"
                    | "connection"
                    | "proxy-connection"
                    | "proxy-authorization"
                    | "keep-alive"
                    | "transfer-encoding"
                    | "content-length"
            ) || injected_lower.iter().any(|ik| ik == &lower)
            {
                continue;
            }
            req_builder = req_builder.header(k.as_str(), v.as_str());
        }
        for (k, v) in &injected_headers {
            req_builder = req_builder.header(k.as_str(), v.as_str());
        }
        if !sub_outcome.body.is_empty() {
            req_builder = req_builder.body(sub_outcome.body);
        }

        // 5. Execute upstream call with bounded response streaming & response header scrubbing
        let mut resp = req_builder.send().await.map_err(|e| {
            EgressGatewayError::new(
                502,
                "upstream_request_failed",
                format!("upstream request to `{}` failed: {e}", canon.host),
            )
        })?;
        let status = resp.status().as_u16();
        let mut resp_headers = Vec::new();
        for (k, v) in resp.headers() {
            let name = k.as_str();
            if name.eq_ignore_ascii_case("transfer-encoding")
                || name.eq_ignore_ascii_case("connection")
                || name.eq_ignore_ascii_case("content-length")
            {
                continue;
            }
            if let Ok(val) = v.to_str()
                && !val.contains('\r')
                && !val.contains('\n')
            {
                resp_headers.push((name.to_string(), val.to_string()));
            }
        }

        let before_scrub = resp_headers.clone();
        if !sub_outcome.substituted_pairs.is_empty() {
            scrub_placeholder_values_in_headers(&mut resp_headers, &sub_outcome.substituted_pairs);
        }
        if !injected_headers.is_empty() {
            scrub_secret_values_from_headers(&mut resp_headers, &injected_headers);
        }
        let scrubbed_echoes = resp_headers != before_scrub;

        let mut resp_body = Vec::new();
        loop {
            match resp.chunk().await {
                Ok(Some(chunk)) => {
                    if resp_body.len().saturating_add(chunk.len()) > self.max_response_bytes {
                        return Err(EgressGatewayError::new(
                            502,
                            "response_too_large",
                            format!(
                                "upstream response from `{}` exceeded {} byte safety cap",
                                canon.host, self.max_response_bytes
                            ),
                        ));
                    }
                    resp_body.extend_from_slice(&chunk);
                }
                Ok(None) => break,
                Err(e) => {
                    return Err(EgressGatewayError::new(
                        502,
                        "upstream_body_failed",
                        format!("reading upstream body from `{}` failed: {e}", canon.host),
                    ));
                }
            }
        }

        Ok(GatewayForwardOutput {
            status,
            headers: resp_headers,
            body_base64: base64_encode(&resp_body),
            injected_credentials,
            scrubbed_echoes,
        })
    }
}

fn project_active_machine(fence: &EgressFenceRecord, rate_limited: bool) -> ecl::Machine {
    let mut m = ecl::Machine::new();
    m.state.phase = ecl::AttemptPhase::Active;
    m.state.token_scope = fence.scope.to_ilvm_scope();
    m.state.ca_sealed_in_vault = fence.sealed_egress_ca.is_some();
    m.state.token_hash_active = fence.token_hash_sha256.is_some();
    m.state.attempt_epoch = 1;
    m.state.token_generation = 1;
    m.state.leaves_signed = if rate_limited { 2 } else { 0 };
    m
}
