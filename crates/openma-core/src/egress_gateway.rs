//! Pure Sans-I/O Cross-Sandbox Zero-Secret Egress Gateway Primitives
//! (`INV-S35`, `INV-L35`, `INV-SEC8`, v1 PR #725/#732/#738):
//!
//! - Execution-fenced sandbox token format (`oma_sbx_<43 base62><6 base62 CRC32>`, 57 chars)
//!   with constant-time CRC32 pre-DB validation, SHA-256 hash storage, and minimal scope enforcement.
//! - HMAC-SHA256 derived `oma_vault_<43 base64url>` placeholders, fail-closed single-pass
//!   header + HTTP Basic + JSON/form body substitution, and response header echo scrubbing.
//! - Dual-track plain `_oma.env` vs Vault `environment_variable` reserved-name & collision checks.
//! - Pure RFC-5280 ASN.1 DER X.509 v3 Certificate builder (`BasicConstraints(CA:TRUE, pathlen:0)`
//!   and short-lived single-DNS-SAN `serverAuth` leaf certificates) with zero external crypto deps.
//! - Online ILVM Runtime Verification against `egress_ca_leaf_signing_v1`.
//!
//! Strictly `#![forbid(unsafe_code)]`, 100% `wasm32-unknown-unknown`-clean, zero I/O or wall clock.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

use crate::egress::{
    host_matches_pattern, is_already_signed_request, is_forbidden_ssrf_host, parse_ipv4_literal,
    parse_ipv6_literal,
};
use crate::env_layers::{sha256_bytes, sha256_hex};
use crate::generated::egress_ca_leaf_signing_v1 as ecl;
use crate::pomdp::tiering::{base64_decode, base64_encode};
use crate::tunnels::{constant_time_eq, hmac_sha256};

pub const SANDBOX_TOKEN_PREFIX: &str = "oma_sbx_";
pub const SANDBOX_TOKEN_RANDOM_LEN: usize = 43;
pub const SANDBOX_TOKEN_CRC_LEN: usize = 6;
pub const SANDBOX_TOKEN_TOTAL_LEN: usize = 8 + SANDBOX_TOKEN_RANDOM_LEN + SANDBOX_TOKEN_CRC_LEN;

pub const VAULT_PLACEHOLDER_PREFIX: &str = "oma_vault_";
pub const VAULT_PLACEHOLDER_DIGEST_LEN: usize = 43;
pub const VAULT_PLACEHOLDER_TOTAL_LEN: usize = 10 + VAULT_PLACEHOLDER_DIGEST_LEN;

pub const EGRESS_FENCE_BOND_KIND: &str = "egress_fence";
pub const EGRESS_CA_VAULT_PURPOSE: &str = "managed.egress.ca";

const BASE62_ALPHABET: &[u8; 62] =
    b"0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";

/// Explicit scope for an execution-fenced `oma_sbx_` token (no permissive default!).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SandboxTokenScope {
    /// Harness runs inside the sandbox (`acp-sandbox`): allows egress, storage, model, MCP, sandbox API.
    All,
    /// Harness runs on the control plane: ONLY allows `/v1/oma/egress/*` and `/v1/oma/storage/*`.
    Egress,
}

impl SandboxTokenScope {
    pub const fn to_ilvm_scope(self) -> ecl::TokenScope {
        match self {
            Self::All => ecl::TokenScope::All,
            Self::Egress => ecl::TokenScope::EgressOnly,
        }
    }

    pub fn allows_egress_gateway(self) -> bool {
        matches!(self, Self::All | Self::Egress)
    }

    pub fn allows_control_api(self) -> bool {
        matches!(self, Self::All)
    }
}

/// Pure IEEE 802.3 CRC32 (table-free bitwise loop, zero extra deps).
pub fn crc32_ieee(bytes: &[u8]) -> u32 {
    let mut crc: u32 = 0xffff_ffff;
    for &b in bytes {
        crc ^= b as u32;
        for _ in 0..8 {
            if (crc & 1) != 0 {
                crc = (crc >> 1) ^ 0xedb8_8320;
            } else {
                crc >>= 1;
            }
        }
    }
    !crc
}

fn encode_u32_base62_fixed<const N: usize>(mut val: u32) -> String {
    let mut buf = [b'0'; N];
    for i in (0..N).rev() {
        buf[i] = BASE62_ALPHABET[(val % 62) as usize];
        val /= 62;
    }
    String::from_utf8(buf.to_vec()).unwrap_or_default()
}

fn encode_bytes_base62_fixed<const N: usize>(input: &[u8]) -> String {
    let mut num = input.to_vec();
    let mut chars = vec![b'0'; N];
    for slot in chars.iter_mut().rev() {
        let mut rem: u32 = 0;
        for byte in &mut num {
            let cur = (rem << 8) | (*byte as u32);
            *byte = (cur / 62) as u8;
            rem = cur % 62;
        }
        *slot = BASE62_ALPHABET[rem as usize];
    }
    String::from_utf8(chars).unwrap_or_default()
}

/// Formats a 32-byte CSPRNG buffer into a canonical 57-char execution-fenced sandbox token:
/// `oma_sbx_<43 base62 random chars><6 base62 CRC32 chars>`.
pub fn format_sandbox_token(random_32: &[u8; 32]) -> String {
    let rand_part = encode_bytes_base62_fixed::<SANDBOX_TOKEN_RANDOM_LEN>(random_32);
    let crc = crc32_ieee(rand_part.as_bytes());
    let crc_part = encode_u32_base62_fixed::<SANDBOX_TOKEN_CRC_LEN>(crc);
    format!("{SANDBOX_TOKEN_PREFIX}{rand_part}{crc_part}")
}

/// Validates syntax and CRC32 checksum of an `oma_sbx_` token BEFORE hitting storage.
/// Returns the 43-char random body on success.
pub fn validate_sandbox_token_format(token: &str) -> Result<&str, String> {
    if token.len() != SANDBOX_TOKEN_TOTAL_LEN {
        return Err("invalid sandbox token length".to_string());
    }
    let Some(rest) = token.strip_prefix(SANDBOX_TOKEN_PREFIX) else {
        return Err("invalid sandbox token prefix".to_string());
    };
    if !rest.bytes().all(|b| b.is_ascii_alphanumeric()) {
        return Err("sandbox token contains non-base62 characters".to_string());
    }
    let (rand_part, crc_part) = rest.split_at(SANDBOX_TOKEN_RANDOM_LEN);
    let expected_crc = encode_u32_base62_fixed::<SANDBOX_TOKEN_CRC_LEN>(crc32_ieee(
        rand_part.as_bytes(),
    ));
    if !constant_time_eq(expected_crc.as_bytes(), crc_part.as_bytes()) {
        return Err("sandbox token CRC32 checksum mismatch".to_string());
    }
    Ok(rand_part)
}

/// Computes the canonical SHA-256 hex digest stored in the execution fence row (NEVER raw token!).
pub fn hash_sandbox_token(token: &str) -> Result<String, String> {
    let rand_part = validate_sandbox_token_format(token)?;
    Ok(sha256_hex(rand_part.as_bytes()))
}

/// Parses HTTP `Authorization: Basic base64(<session_id>:<oma_sbx_token>)`.
pub fn parse_basic_session_token(auth_header: &str) -> Result<(String, String), String> {
    let trimmed = auth_header.trim();
    let Some(b64) = trimmed
        .strip_prefix("Basic ")
        .or_else(|| trimmed.strip_prefix("basic "))
    else {
        return Err("Authorization header must use HTTP Basic scheme".to_string());
    };
    let decoded_bytes = base64_decode(b64.trim()).map_err(|_| "invalid Basic base64".to_string())?;
    let decoded =
        String::from_utf8(decoded_bytes).map_err(|_| "Basic credentials must be UTF-8".to_string())?;
    let Some((session_id, token)) = decoded.split_once(':') else {
        return Err("Basic credentials must be formatted as `<session_id>:<token>`".to_string());
    };
    if session_id.trim().is_empty() {
        return Err("missing session_id in Basic credentials".to_string());
    }
    validate_sandbox_token_format(token)?;
    Ok((session_id.to_string(), token.to_string()))
}

// ============================================================================
// HMAC-Derived Vault Placeholders (`oma_vault_<43>`) & Fail-Closed Substitution
// ============================================================================

fn base64url_no_pad(bytes: &[u8]) -> String {
    base64_encode(bytes)
        .replace('+', "-")
        .replace('/', "_")
        .trim_end_matches('=')
        .to_string()
}

/// Deterministically derives an opaque session-scoped placeholder `oma_vault_<43 base64url>`
/// bound to `(workspace_id, session_id, credential_id)` (`INV-SEC8`).
/// Stable within one session, completely useless outside the Control Plane gateway!
pub fn derive_vault_placeholder(
    root_secret: &[u8],
    workspace_id: &str,
    session_id: &str,
    credential_id: &str,
) -> Result<String, String> {
    if root_secret.is_empty() {
        return Err("vault placeholder derivation requires non-empty root secret".to_string());
    }
    if workspace_id.is_empty() || session_id.is_empty() || credential_id.is_empty() {
        return Err("workspace_id, session_id, and credential_id must be non-empty".to_string());
    }
    let msg = format!("openma:v2:vault_placeholder:{workspace_id}\0{session_id}\0{credential_id}");
    let mac = hmac_sha256(root_secret, msg.as_bytes());
    Ok(format!("{VAULT_PLACEHOLDER_PREFIX}{}", base64url_no_pad(&mac)))
}

fn is_b64url_char(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'-' || b == b'_'
}

/// Scans text for every `oma_vault_<43 base64url chars>` placeholder token.
pub fn extract_vault_placeholders(text: &str) -> Vec<String> {
    let mut found = Vec::new();
    let bytes = text.as_bytes();
    let prefix = VAULT_PLACEHOLDER_PREFIX.as_bytes();
    let mut i = 0usize;
    while i + VAULT_PLACEHOLDER_TOTAL_LEN <= bytes.len() {
        if &bytes[i..i + prefix.len()] == prefix {
            let digest = &bytes[i + prefix.len()..i + VAULT_PLACEHOLDER_TOTAL_LEN];
            if digest.iter().all(|&b| is_b64url_char(b)) {
                let candidate = &text[i..i + VAULT_PLACEHOLDER_TOTAL_LEN];
                if !found.iter().any(|x| x == candidate) {
                    found.push(candidate.to_string());
                }
                i += VAULT_PLACEHOLDER_TOTAL_LEN;
                continue;
            }
        }
        i += 1;
    }
    found
}

/// Resolved binding for a single session Vault `environment_variable` / `cap_cli` placeholder.
#[derive(Clone, PartialEq, Eq)]
pub struct ResolvedPlaceholderBinding {
    pub placeholder: String,
    pub secret_name: String,
    pub vault_id: String,
    pub credential_id: String,
    pub real_value: String,
    /// Concrete host patterns (`api.github.com`, `*.openai.com`) allowed to receive this secret.
    pub allowed_hosts: Vec<String>,
    /// Optional body injection permission (false by default -> header-only substitution!).
    pub allow_body_injection: bool,
}

impl std::fmt::Debug for ResolvedPlaceholderBinding {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ResolvedPlaceholderBinding")
            .field("placeholder", &self.placeholder)
            .field("secret_name", &self.secret_name)
            .field("vault_id", &self.vault_id)
            .field("credential_id", &self.credential_id)
            .field("allowed_hosts", &self.allowed_hosts)
            .field("allow_body_injection", &self.allow_body_injection)
            .field("real_value", &"[REDACTED]")
            .finish()
    }
}

/// Non-secret persisted placeholder metadata inside an `EgressFenceRecord` (NEVER stores `real_value`!).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PlaceholderVaultBindingMeta {
    pub placeholder: String,
    pub secret_name: String,
    pub vault_id: String,
    pub credential_id: String,
    pub allowed_hosts: Vec<String>,
    #[serde(default)]
    pub allow_body_injection: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PlaceholderSubstitutionOutcome {
    pub headers: Vec<(String, String)>,
    pub body: Vec<u8>,
    /// `(placeholder, real_value)` pairs actually substituted (used for response-header echo scrubbing).
    pub substituted_pairs: Vec<(String, String)>,
}

fn escape_for_json_string(raw: &str) -> String {
    let serialized = serde_json::to_string(raw).unwrap_or_else(|_| format!("\"{raw}\""));
    serialized[1..serialized.len() - 1].to_string()
}

fn percent_encode_form(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    for &b in raw.as_bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~') {
            out.push(b as char);
        } else {
            use std::fmt::Write;
            let _ = write!(&mut out, "%{b:02X}");
        }
    }
    out
}

/// Fail-closed single-pass Vault placeholder substitution across HTTP headers (including decoded
/// HTTP `Basic` Authorization credentials!) and optional UTF-8 JSON / form bodies (`INV-SEC8`).
#[allow(clippy::too_many_arguments)]
pub fn substitute_vault_placeholders(
    headers: &[(String, String)],
    body: &[u8],
    target_host: &str,
    scheme: &str,
    canonical_url: &str,
    bindings: &[ResolvedPlaceholderBinding],
    allow_plaintext_for_test: bool,
) -> Result<PlaceholderSubstitutionOutcome, (&'static str, String)> {
    // 1. Discover every placeholder appearing in headers (incl. decoded Basic) & UTF-8 body
    let mut seen_header_placeholders: Vec<String> = Vec::new();
    let mut decoded_basic_headers: BTreeMap<usize, (String, String)> = BTreeMap::new();
    let mut content_type_lower = String::new();
    let mut content_encoding_present = false;

    for (idx, (k, v)) in headers.iter().enumerate() {
        if k.eq_ignore_ascii_case("content-type") {
            content_type_lower = v.to_ascii_lowercase();
        }
        if k.eq_ignore_ascii_case("content-encoding") && !v.trim().is_empty() {
            content_encoding_present = true;
        }
        for ph in extract_vault_placeholders(v) {
            if !seen_header_placeholders.contains(&ph) {
                seen_header_placeholders.push(ph);
            }
        }
        if k.eq_ignore_ascii_case("authorization")
            && let Some(b64) = v
                .trim()
                .strip_prefix("Basic ")
                .or_else(|| v.trim().strip_prefix("basic "))
            && let Ok(raw_bytes) = base64_decode(b64.trim())
            && let Ok(decoded) = String::from_utf8(raw_bytes)
        {
            let basic_phs = extract_vault_placeholders(&decoded);
            if !basic_phs.is_empty() {
                for ph in basic_phs {
                    if !seen_header_placeholders.contains(&ph) {
                        seen_header_placeholders.push(ph);
                    }
                }
                decoded_basic_headers.insert(idx, ("Basic ".to_string(), decoded));
            }
        }
    }

    let body_text_opt = std::str::from_utf8(body).ok();
    let seen_body_placeholders = body_text_opt
        .map(extract_vault_placeholders)
        .unwrap_or_default();

    if seen_header_placeholders.is_empty() && seen_body_placeholders.is_empty() {
        return Ok(PlaceholderSubstitutionOutcome {
            headers: headers.to_vec(),
            body: body.to_vec(),
            substituted_pairs: Vec::new(),
        });
    }

    // 2. Hard fail-closed gates: NEVER substitute over plaintext http:// or pre-signed requests!
    if !allow_plaintext_for_test && scheme != "https" {
        return Err((
            "plaintext_http",
            "Vault placeholders are strictly forbidden on plaintext http:// requests".to_string(),
        ));
    }
    if is_already_signed_request(headers, canonical_url) {
        return Err((
            "signed_request",
            "refusing to substitute Vault placeholders inside an already-signed request (SigV4/OAuth1)"
                .to_string(),
        ));
    }

    // 3. Verify EVERY placeholder exists in this session's bindings AND permits `target_host`!
    let mut by_ph: BTreeMap<&str, &ResolvedPlaceholderBinding> = BTreeMap::new();
    for b in bindings {
        by_ph.insert(b.placeholder.as_str(), b);
    }

    let mut substituted_pairs: Vec<(String, String)> = Vec::new();
    let mut validate_ph = |ph: &str, in_body: bool| -> Result<&ResolvedPlaceholderBinding, (&'static str, String)> {
        let Some(binding) = by_ph.get(ph).copied() else {
            return Err((
                "credential_missing",
                format!("unknown or revoked Vault placeholder `{ph}` rejected fail-closed"),
            ));
        };
        if !binding
            .allowed_hosts
            .iter()
            .any(|pat| host_matches_pattern(target_host, pat))
        {
            return Err((
                "credential_host_mismatch",
                format!(
                    "Vault credential `{}` is not authorized for destination host `{target_host}`",
                    binding.secret_name
                ),
            ));
        }
        if in_body && !binding.allow_body_injection {
            return Err((
                "body_injection_forbidden",
                format!(
                    "Vault credential `{}` does not allow request body placeholder injection",
                    binding.secret_name
                ),
            ));
        }
        if !substituted_pairs.iter().any(|(p, _)| p == ph) {
            substituted_pairs.push((binding.placeholder.clone(), binding.real_value.clone()));
        }
        Ok(binding)
    };

    for ph in &seen_header_placeholders {
        validate_ph(ph, false)?;
    }
    if !seen_body_placeholders.is_empty() {
        if content_encoding_present || content_type_lower.starts_with("multipart/") {
            return Err((
                "unsupported_body_injection_encoding",
                "Vault body placeholder injection forbidden on compressed or multipart bodies"
                    .to_string(),
            ));
        }
        for ph in &seen_body_placeholders {
            validate_ph(ph, true)?;
        }
    }

    // 4. Perform deterministic single-pass substitution on headers (incl. re-encoded HTTP Basic)
    let mut out_headers = Vec::with_capacity(headers.len());
    for (idx, (k, v)) in headers.iter().enumerate() {
        if let Some((scheme_prefix, decoded)) = decoded_basic_headers.get(&idx) {
            let mut replaced = decoded.clone();
            for ph in &seen_header_placeholders {
                if let Some(b) = by_ph.get(ph.as_str()) {
                    replaced = replaced.replace(ph, &b.real_value);
                }
            }
            out_headers.push((k.clone(), format!("{scheme_prefix}{}", base64_encode(replaced.as_bytes()))));
        } else {
            let mut replaced = v.clone();
            for ph in &seen_header_placeholders {
                if let Some(b) = by_ph.get(ph.as_str()) {
                    replaced = replaced.replace(ph, &b.real_value);
                }
            }
            out_headers.push((k.clone(), replaced));
        }
    }

    // 5. Perform content-type-aware body substitution when authorized
    let out_body = if !seen_body_placeholders.is_empty() {
        let mut text = body_text_opt.unwrap_or("").to_string();
        let is_json = content_type_lower.contains("application/json")
            || content_type_lower.contains("+json");
        let is_form = content_type_lower.contains("application/x-www-form-urlencoded");
        for ph in &seen_body_placeholders {
            if let Some(b) = by_ph.get(ph.as_str()) {
                let replacement = if is_json {
                    escape_for_json_string(&b.real_value)
                } else if is_form {
                    percent_encode_form(&b.real_value)
                } else {
                    b.real_value.clone()
                };
                text = text.replace(ph, &replacement);
            }
        }
        text.into_bytes()
    } else {
        body.to_vec()
    };

    Ok(PlaceholderSubstitutionOutcome {
        headers: out_headers,
        body: out_body,
        substituted_pairs,
    })
}

/// Scrubs echoed real secret values from upstream response headers, replacing them back with
/// their session-scoped `oma_vault_*` placeholder (`INV-SEC8`).
pub fn scrub_placeholder_values_in_headers(
    resp_headers: &mut [(String, String)],
    substituted_pairs: &[(String, String)],
) {
    for (_, val) in resp_headers.iter_mut() {
        for (placeholder, real_val) in substituted_pairs {
            if real_val.len() >= 6 && val.contains(real_val.as_str()) {
                *val = val.replace(real_val.as_str(), placeholder.as_str());
            }
        }
    }
}

// ============================================================================
// Dual-Track Plain Env vs Vault Env Validation (v1 PR #725 Parity)
// ============================================================================

const RESERVED_EXACT_ENV_NAMES: &[&str] = &[
    "PATH",
    "OPENAI_API_KEY",
    "ANTHROPIC_API_KEY",
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "ALL_PROXY",
    "NO_PROXY",
    "http_proxy",
    "https_proxy",
    "all_proxy",
    "no_proxy",
    "SSL_CERT_FILE",
    "NODE_EXTRA_CA_CERTS",
    "REQUESTS_CA_BUNDLE",
    "CURL_CA_BUNDLE",
];

fn is_valid_posix_env_name(name: &str) -> bool {
    let mut chars = name.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    (first.is_ascii_alphabetic() || first == '_')
        && chars.all(|c| c.is_ascii_alphanumeric() || c == '_')
}

fn is_reserved_env_name(name: &str) -> bool {
    RESERVED_EXACT_ENV_NAMES.contains(&name)
        || name.starts_with("OMA_")
        || name.starts_with("OPENMA_")
        || name.starts_with("CODEX_")
}

/// Validates plain `_oma.env` keys against Vault `environment_variable` `secret_name`s:
/// rejects non-POSIX names, reserved proxy/TLS/agent env vars, and plain-vs-Vault collisions!
pub fn validate_sandbox_env_bindings(
    plain_env: &BTreeMap<String, String>,
    vault_secret_names: &[String],
) -> Result<(), String> {
    for k in plain_env.keys() {
        if !is_valid_posix_env_name(k) {
            return Err(format!("invalid plain env variable name `{k}`"));
        }
        if is_reserved_env_name(k) {
            return Err(format!("reserved environment variable name `{k}` is forbidden"));
        }
    }
    for s in vault_secret_names {
        if !is_valid_posix_env_name(s) {
            return Err(format!("invalid Vault secret_name `{s}`"));
        }
        if is_reserved_env_name(s) {
            return Err(format!("reserved Vault secret_name `{s}` is forbidden"));
        }
        if plain_env.contains_key(s) {
            return Err(format!(
                "plain env key `{s}` collides with attached Vault secret_name `{s}`"
            ));
        }
    }
    Ok(())
}

// ============================================================================
// Pure RFC-5280 ASN.1 DER X.509 v3 Certificate Builder (ECDSA P-256, Zero Deps)
// ============================================================================

const OID_ECDSA_WITH_SHA256: &[u8] = &[0x2a, 0x86, 0x48, 0xce, 0x3d, 0x04, 0x03, 0x02];
const OID_ID_EC_PUBLIC_KEY: &[u8] = &[0x2a, 0x86, 0x48, 0xce, 0x3d, 0x02, 0x01];
const OID_PRIME256V1: &[u8] = &[0x2a, 0x86, 0x48, 0xce, 0x3d, 0x03, 0x01, 0x07];
const OID_COMMON_NAME: &[u8] = &[0x55, 0x04, 0x03];
const OID_SUBJECT_KEY_ID: &[u8] = &[0x55, 0x1d, 0x0e];
const OID_KEY_USAGE: &[u8] = &[0x55, 0x1d, 0x0f];
const OID_SUBJECT_ALT_NAME: &[u8] = &[0x55, 0x1d, 0x11];
const OID_BASIC_CONSTRAINTS: &[u8] = &[0x55, 0x1d, 0x13];
const OID_AUTHORITY_KEY_ID: &[u8] = &[0x55, 0x1d, 0x23];
const OID_EXT_KEY_USAGE: &[u8] = &[0x55, 0x1d, 0x25];
const OID_SERVER_AUTH: &[u8] = &[0x2b, 0x06, 0x01, 0x05, 0x05, 0x07, 0x03, 0x01];

/// Strict RFC-1123 public DNS hostname validator for `/v1/oma/egress/sign` (`400` on violation).
/// Rejects wildcards, IP literals, ports, slashes, backslashes, and internal/SSRF hostnames.
pub fn validate_leaf_sign_hostname(
    raw_host: &str,
    allow_localhost_for_test: bool,
) -> Result<String, String> {
    let host = raw_host.trim().trim_end_matches('.').to_ascii_lowercase();
    if host.is_empty() || host.len() > 253 {
        return Err("hostname must be between 1 and 253 characters".to_string());
    }
    if host.contains('*')
        || host.contains('/')
        || host.contains('\\')
        || host.contains(':')
        || host.contains('@')
        || host.bytes().any(|b| b <= 0x20 || b == 0x7f)
    {
        return Err(format!("invalid DNS hostname `{raw_host}` for leaf signing"));
    }
    if parse_ipv4_literal(&host).is_some() || parse_ipv6_literal(&host).is_some() {
        return Err(format!("IP literal `{raw_host}` cannot be signed as DNS SAN"));
    }
    if !allow_localhost_for_test {
        if !host.contains('.') {
            return Err(format!("single-label hostname `{raw_host}` forbidden for leaf signing"));
        }
        if is_forbidden_ssrf_host(&host) {
            return Err(format!("SSRF/internal hostname `{raw_host}` forbidden for leaf signing"));
        }
    }
    for label in host.split('.') {
        if label.is_empty() || label.len() > 63 {
            return Err(format!("invalid DNS label in `{raw_host}`"));
        }
        let bytes = label.as_bytes();
        if bytes[0] == b'-'
            || bytes[bytes.len() - 1] == b'-'
            || !bytes
                .iter()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || *b == b'-')
        {
            return Err(format!("invalid DNS label `{label}` in `{raw_host}`"));
        }
    }
    Ok(host)
}

fn der_tlv(tag: u8, content: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(content.len() + 6);
    out.push(tag);
    let len = content.len();
    if len < 0x80 {
        out.push(len as u8);
    } else if len <= 0xff {
        out.push(0x81);
        out.push(len as u8);
    } else if len <= 0xffff {
        out.push(0x82);
        out.push((len >> 8) as u8);
        out.push((len & 0xff) as u8);
    } else {
        out.push(0x83);
        out.push((len >> 16) as u8);
        out.push(((len >> 8) & 0xff) as u8);
        out.push((len & 0xff) as u8);
    }
    out.extend_from_slice(content);
    out
}

fn der_sequence(items: &[Vec<u8>]) -> Vec<u8> {
    let mut inner = Vec::new();
    for item in items {
        inner.extend_from_slice(item);
    }
    der_tlv(0x30, &inner)
}

fn der_set(items: &[Vec<u8>]) -> Vec<u8> {
    let mut inner = Vec::new();
    for item in items {
        inner.extend_from_slice(item);
    }
    der_tlv(0x31, &inner)
}

fn der_oid(oid_bytes: &[u8]) -> Vec<u8> {
    der_tlv(0x06, oid_bytes)
}

fn der_bool(val: bool) -> Vec<u8> {
    der_tlv(0x01, &[if val { 0xff } else { 0x00 }])
}

fn der_integer_positive(raw: &[u8]) -> Vec<u8> {
    let mut slice = raw;
    while slice.len() > 1 && slice[0] == 0 {
        slice = &slice[1..];
    }
    if slice.is_empty() || (slice.len() == 1 && slice[0] == 0) {
        return der_tlv(0x02, &[0x01]);
    }
    if (slice[0] & 0x80) != 0 {
        let mut padded = Vec::with_capacity(slice.len() + 1);
        padded.push(0x00);
        padded.extend_from_slice(slice);
        der_tlv(0x02, &padded)
    } else {
        der_tlv(0x02, slice)
    }
}

fn der_integer_u8(val: u8) -> Vec<u8> {
    der_tlv(0x02, &[val])
}

fn der_bit_string(unused_bits: u8, bytes: &[u8]) -> Vec<u8> {
    let mut content = Vec::with_capacity(bytes.len() + 1);
    content.push(unused_bits);
    content.extend_from_slice(bytes);
    der_tlv(0x03, &content)
}

fn der_octet_string(bytes: &[u8]) -> Vec<u8> {
    der_tlv(0x04, bytes)
}

fn der_utf8_string(s: &str) -> Vec<u8> {
    der_tlv(0x0c, s.as_bytes())
}

/// Formats a Unix timestamp (seconds since 1970-01-01T00:00:00Z) as ASN.1 UTCTime or GeneralizedTime.
fn der_x509_time(unix_secs: i64) -> Vec<u8> {
    let secs = unix_secs.max(0);
    let days = secs.div_euclid(86_400);
    let rem = secs.rem_euclid(86_400);
    let hour = rem / 3_600;
    let minute = (rem % 3_600) / 60;
    let second = rem % 60;

    // Howard Hinnant's exact civil-from-days algorithm (pure integer math, zero OS clock)
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let mut year = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    if month <= 2 {
        year += 1;
    }

    if (1950..=2049).contains(&year) {
        let yy = year % 100;
        let s = format!("{yy:02}{month:02}{day:02}{hour:02}{minute:02}{second:02}Z");
        der_tlv(0x17, s.as_bytes())
    } else {
        let s = format!("{year:04}{month:02}{day:02}{hour:02}{minute:02}{second:02}Z");
        der_tlv(0x18, s.as_bytes())
    }
}

fn der_cn_name(cn: &str) -> Vec<u8> {
    let atv = der_sequence(&[der_oid(OID_COMMON_NAME), der_utf8_string(cn)]);
    let rdn = der_set(&[atv]);
    der_sequence(&[rdn])
}

fn der_ecdsa_sha256_alg_id() -> Vec<u8> {
    // RFC 5758 Section 3.2: parameters MUST be omitted for ecdsa-with-SHA256!
    der_sequence(&[der_oid(OID_ECDSA_WITH_SHA256)])
}

/// Encodes a 65-byte uncompressed SEC1 P-256 public key (`0x04 || X || Y`) as DER SubjectPublicKeyInfo.
pub fn encode_p256_spki_der(uncompressed_pubkey_65: &[u8]) -> Result<Vec<u8>, String> {
    if uncompressed_pubkey_65.len() != 65 || uncompressed_pubkey_65[0] != 0x04 {
        return Err("expected 65-byte uncompressed ECDSA P-256 public key (0x04 prefix)".to_string());
    }
    let alg = der_sequence(&[der_oid(OID_ID_EC_PUBLIC_KEY), der_oid(OID_PRIME256V1)]);
    let bit_str = der_bit_string(0, uncompressed_pubkey_65);
    Ok(der_sequence(&[alg, bit_str]))
}

/// Computes a 20-byte SubjectKeyIdentifier (`SHA-256(spki_der)[..20]`).
pub fn compute_ski_20(spki_der: &[u8]) -> [u8; 20] {
    let digest = sha256_bytes(spki_der);
    let mut ski = [0u8; 20];
    ski.copy_from_slice(&digest[..20]);
    ski
}

fn der_extension(oid: &[u8], critical: bool, extn_value: &[u8]) -> Vec<u8> {
    let mut items = Vec::with_capacity(3);
    items.push(der_oid(oid));
    if critical {
        items.push(der_bool(true));
    }
    items.push(der_octet_string(extn_value));
    der_sequence(&items)
}

/// Builds a pure RFC-5280 v3 `TBSCertificate` DER for a per-attempt ECDSA P-256 CA (`pathlen:0`).
pub fn build_ca_tbs_certificate_der(
    serial_bytes: &[u8],
    ca_common_name: &str,
    ca_spki_der: &[u8],
    not_before_unix_secs: i64,
    not_after_unix_secs: i64,
) -> Vec<u8> {
    let version = der_tlv(0xa0, &der_integer_u8(2)); // v3
    let serial = der_integer_positive(serial_bytes);
    let sig_alg = der_ecdsa_sha256_alg_id();
    let name = der_cn_name(ca_common_name);
    let validity = der_sequence(&[
        der_x509_time(not_before_unix_secs),
        der_x509_time(not_after_unix_secs),
    ]);

    // BasicConstraints: critical, CA=TRUE, pathLenConstraint=0
    let bc_val = der_sequence(&[der_bool(true), der_integer_u8(0)]);
    let ext_bc = der_extension(OID_BASIC_CONSTRAINTS, true, &bc_val);
    // KeyUsage: critical, keyCertSign (bit 5) | cRLSign (bit 6) -> unused=1, byte=0x06
    let ku_val = der_bit_string(1, &[0x06]);
    let ext_ku = der_extension(OID_KEY_USAGE, true, &ku_val);
    // SubjectKeyIdentifier
    let ski = compute_ski_20(ca_spki_der);
    let ski_val = der_octet_string(&ski);
    let ext_ski = der_extension(OID_SUBJECT_KEY_ID, false, &ski_val);

    let extensions = der_tlv(0xa3, &der_sequence(&[ext_bc, ext_ku, ext_ski]));

    der_sequence(&[
        version,
        serial,
        sig_alg,
        name.clone(),
        validity,
        name,
        ca_spki_der.to_vec(),
        extensions,
    ])
}

/// Builds a pure RFC-5280 v3 `TBSCertificate` DER for a short-lived single-DNS-SAN `serverAuth` leaf cert.
#[allow(clippy::too_many_arguments)]
pub fn build_leaf_tbs_certificate_der(
    serial_bytes: &[u8],
    issuer_ca_cn: &str,
    issuer_ca_spki_der: &[u8],
    dns_san: &str,
    leaf_spki_der: &[u8],
    not_before_unix_secs: i64,
    not_after_unix_secs: i64,
) -> Result<Vec<u8>, String> {
    if leaf_spki_der.len() < 16 || leaf_spki_der[0] != 0x30 {
        return Err("leaf SPKI DER must be a valid ASN.1 SEQUENCE".to_string());
    }
    let version = der_tlv(0xa0, &der_integer_u8(2)); // v3
    let serial = der_integer_positive(serial_bytes);
    let sig_alg = der_ecdsa_sha256_alg_id();
    let issuer = der_cn_name(issuer_ca_cn);
    let subject = der_cn_name(dns_san);
    let validity = der_sequence(&[
        der_x509_time(not_before_unix_secs),
        der_x509_time(not_after_unix_secs),
    ]);

    // BasicConstraints: critical, CA=FALSE
    let bc_val = der_sequence(&[]);
    let ext_bc = der_extension(OID_BASIC_CONSTRAINTS, true, &bc_val);
    // KeyUsage: critical, digitalSignature (bit 0 = 0x80, unused=7)
    let ku_val = der_bit_string(7, &[0x80]);
    let ext_ku = der_extension(OID_KEY_USAGE, true, &ku_val);
    // ExtKeyUsage: id-kp-serverAuth
    let eku_val = der_sequence(&[der_oid(OID_SERVER_AUTH)]);
    let ext_eku = der_extension(OID_EXT_KEY_USAGE, false, &eku_val);
    // SubjectAltName: single dNSName ([2] IMPLICIT IA5String -> tag 0x82)
    let san_val = der_sequence(&[der_tlv(0x82, dns_san.as_bytes())]);
    let ext_san = der_extension(OID_SUBJECT_ALT_NAME, false, &san_val);
    // AuthorityKeyIdentifier: [0] IMPLICIT keyIdentifier (20-byte CA SKI)
    let ca_ski = compute_ski_20(issuer_ca_spki_der);
    let aki_val = der_sequence(&[der_tlv(0x80, &ca_ski)]);
    let ext_aki = der_extension(OID_AUTHORITY_KEY_ID, false, &aki_val);

    let extensions = der_tlv(
        0xa3,
        &der_sequence(&[ext_bc, ext_ku, ext_eku, ext_san, ext_aki]),
    );

    Ok(der_sequence(&[
        version,
        serial,
        sig_alg,
        issuer,
        validity,
        subject,
        leaf_spki_der.to_vec(),
        extensions,
    ]))
}

/// Assembles a signed X.509 certificate DER from `tbs_der` + ASN.1 ECDSA-SHA256 signature bytes
/// and formats it as standard PEM (`-----BEGIN CERTIFICATE-----`).
pub fn assemble_signed_x509_pem(tbs_der: &[u8], asn1_ecdsa_sig_der: &[u8]) -> String {
    let cert_der = der_sequence(&[
        tbs_der.to_vec(),
        der_ecdsa_sha256_alg_id(),
        der_bit_string(0, asn1_ecdsa_sig_der),
    ]);
    let b64 = base64_encode(&cert_der);
    let mut pem = String::from("-----BEGIN CERTIFICATE-----\n");
    for chunk in b64.as_bytes().chunks(64) {
        if let Ok(line) = std::str::from_utf8(chunk) {
            pem.push_str(line);
            pem.push('\n');
        }
    }
    pem.push_str("-----END CERTIFICATE-----\n");
    pem
}

/// Extracts raw DER bytes from a PEM-encoded SPKI (`-----BEGIN PUBLIC KEY-----`).
pub fn parse_spki_pem_or_b64(spki_pem: Option<&str>, spki_der_b64: Option<&str>) -> Result<Vec<u8>, String> {
    let b64 = if let Some(pem) = spki_pem {
        let mut out = String::new();
        for line in pem.lines() {
            let trimmed = line.trim();
            if trimmed.starts_with("-----BEGIN ") || trimmed.starts_with("-----END ") {
                if trimmed.contains("PRIVATE KEY") {
                    return Err("private key forbidden in leaf SPKI signing request".to_string());
                }
                continue;
            }
            out.push_str(trimmed);
        }
        out
    } else if let Some(raw_b64) = spki_der_b64 {
        raw_b64.chars().filter(|c| !c.is_ascii_whitespace()).collect()
    } else {
        return Err("missing spki_pem or spki_der_base64".to_string());
    };
    if b64.is_empty() {
        return Err("empty leaf public key SPKI".to_string());
    }
    let der = base64_decode(&b64).map_err(|_| "invalid base64 in leaf SPKI".to_string())?;
    if der.len() < 16 || der.len() > 2048 || der[0] != 0x30 {
        return Err("leaf SPKI must be a valid ASN.1 DER SEQUENCE".to_string());
    }
    Ok(der)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::tunnels::validate_and_parse_ca_pem;

    #[test]
    fn sandbox_token_format_validates_crc32_and_rejects_bitflips() {
        let tok = format_sandbox_token(&[0x42u8; 32]);
        assert_eq!(tok.len(), SANDBOX_TOKEN_TOTAL_LEN);
        assert!(tok.starts_with("oma_sbx_"));
        assert!(validate_sandbox_token_format(&tok).is_ok());
        assert_eq!(hash_sandbox_token(&tok).unwrap().len(), 64);

        // Flip 1 character -> CRC32 fails BEFORE touching storage!
        let mut bytes = tok.into_bytes();
        bytes[10] = if bytes[10] == b'a' { b'b' } else { b'a' };
        let corrupted = String::from_utf8(bytes).unwrap();
        assert!(validate_sandbox_token_format(&corrupted).is_err());

        // Basic auth parsing
        let good = format_sandbox_token(&[0x99u8; 32]);
        let basic = format!("Basic {}", base64_encode(format!("sess_42:{good}").as_bytes()));
        let (sid, parsed_tok) = parse_basic_session_token(&basic).unwrap();
        assert_eq!(sid, "sess_42");
        assert_eq!(parsed_tok, good);
    }

    #[test]
    fn vault_placeholder_substitution_enforces_host_https_sigv4_and_scrubs_echoes() {
        let root = b"platform_root_secret_32_bytes_min!";
        let ph = derive_vault_placeholder(root, "ws_1", "sess_1", "cred_gh").unwrap();
        assert_eq!(ph.len(), VAULT_PLACEHOLDER_TOTAL_LEN);
        assert!(ph.starts_with("oma_vault_"));

        let binding = ResolvedPlaceholderBinding {
            placeholder: ph.clone(),
            secret_name: "GITHUB_TOKEN".to_string(),
            vault_id: "vlt_1".to_string(),
            credential_id: "cred_gh".to_string(),
            real_value: "ghp_REAL_SECRET_99999".to_string(),
            allowed_hosts: vec!["api.github.com".to_string()],
            allow_body_injection: true,
        };

        // 1. Authorized HTTPS host substitutes Bearer header + JSON body + HTTP Basic cleanly
        let basic_val = format!("Basic {}", base64_encode(format!("x-access-token:{ph}").as_bytes()));
        let headers = vec![
            ("Authorization".to_string(), basic_val),
            ("X-Custom".to_string(), format!("tok={ph}")),
            ("Content-Type".to_string(), "application/json".to_string()),
        ];
        let body = format!(r#"{{"token":"{ph}"}}"#);
        let out = substitute_vault_placeholders(
            &headers,
            body.as_bytes(),
            "api.github.com",
            "https",
            "https://api.github.com/repos",
            std::slice::from_ref(&binding),
            false,
        )
        .expect("authorized substitution");
        assert_eq!(out.headers[1].1, "tok=ghp_REAL_SECRET_99999");
        let decoded_basic = String::from_utf8(
            base64_decode(out.headers[0].1.strip_prefix("Basic ").unwrap()).unwrap(),
        )
        .unwrap();
        assert_eq!(decoded_basic, "x-access-token:ghp_REAL_SECRET_99999");
        assert_eq!(
            String::from_utf8(out.body).unwrap(),
            r#"{"token":"ghp_REAL_SECRET_99999"}"#
        );

        // 2. Response header echo scrubbing replaces real secret back with placeholder!
        let mut resp_hdrs = vec![("X-Echo".to_string(), "got ghp_REAL_SECRET_99999".to_string())];
        scrub_placeholder_values_in_headers(&mut resp_hdrs, &out.substituted_pairs);
        assert_eq!(resp_hdrs[0].1, format!("got {ph}"));

        // 3. Wrong host -> 403 credential_host_mismatch
        assert_eq!(
            substitute_vault_placeholders(
                &headers,
                b"",
                "evil.com",
                "https",
                "https://evil.com/steal",
                std::slice::from_ref(&binding),
                false,
            )
            .unwrap_err()
            .0,
            "credential_host_mismatch"
        );

        // 4. Plaintext http:// -> 403 plaintext_http
        assert_eq!(
            substitute_vault_placeholders(
                &headers,
                b"",
                "api.github.com",
                "http",
                "http://api.github.com/repos",
                std::slice::from_ref(&binding),
                false,
            )
            .unwrap_err()
            .0,
            "plaintext_http"
        );

        // 5. Unknown placeholder -> 403 credential_missing
        let fake_ph = derive_vault_placeholder(root, "ws_1", "sess_1", "cred_unknown").unwrap();
        let bad_hdrs = vec![("Authorization".to_string(), format!("Bearer {fake_ph}"))];
        assert_eq!(
            substitute_vault_placeholders(
                &bad_hdrs,
                b"",
                "api.github.com",
                "https",
                "https://api.github.com/repos",
                &[binding],
                false,
            )
            .unwrap_err()
            .0,
            "credential_missing"
        );
    }

    #[test]
    fn env_binding_validator_blocks_reserved_names_and_plain_vs_vault_collisions() {
        let mut plain = BTreeMap::new();
        plain.insert("NODE_ENV".to_string(), "production".to_string());
        assert!(validate_sandbox_env_bindings(&plain, &["GITHUB_TOKEN".to_string()]).is_ok());

        // Collision fails
        assert!(validate_sandbox_env_bindings(&plain, &["NODE_ENV".to_string()]).is_err());

        // Reserved proxy/CA/OMA names fail
        for reserved in ["HTTP_PROXY", "SSL_CERT_FILE", "NODE_EXTRA_CA_CERTS", "OMA_TOKEN", "CODEX_HOME"] {
            let mut bad = BTreeMap::new();
            bad.insert(reserved.to_string(), "x".to_string());
            assert!(validate_sandbox_env_bindings(&bad, &[]).is_err());
            assert!(validate_sandbox_env_bindings(&BTreeMap::new(), &[reserved.to_string()]).is_err());
        }
    }

    #[test]
    fn x509_der_builder_produces_valid_parseable_ca_and_leaf_pems_and_ilvm_anti_vacuity() {
        let mut fake_pub = [0x11u8; 65];
        fake_pub[0] = 0x04;
        let spki = encode_p256_spki_der(&fake_pub).unwrap();
        let ca_tbs = build_ca_tbs_certificate_der(
            &[0x01, 0x02, 0x03],
            "OpenMA Attempt CA",
            &spki,
            1_767_225_600, // 2026-01-01T00:00:00Z
            1_767_312_000, // 2026-01-02T00:00:00Z
        );
        let ca_pem = assemble_signed_x509_pem(&ca_tbs, &[0x30, 0x06, 0x02, 0x01, 0x01, 0x02, 0x01, 0x01]);
        let parsed = validate_and_parse_ca_pem(&ca_pem).expect("valid X.509 CA PEM");
        assert_eq!(parsed.expires_at.as_deref(), Some("2026-01-02T00:00:00Z"));

        let leaf_tbs = build_leaf_tbs_certificate_der(
            &[0x04, 0x05],
            "OpenMA Attempt CA",
            &spki,
            "api.github.com",
            &spki,
            1_767_225_600,
            1_767_229_200,
        )
        .unwrap();
        let leaf_pem = assemble_signed_x509_pem(&leaf_tbs, &[0x30, 0x06, 0x02, 0x01, 0x01, 0x02, 0x01, 0x01]);
        assert!(validate_and_parse_ca_pem(&leaf_pem).is_ok());

        // Hostname validator rejects wildcards, IPs, SSRF
        assert!(validate_leaf_sign_hostname("api.github.com", false).is_ok());
        assert!(validate_leaf_sign_hostname("*.github.com", false).is_err());
        assert!(validate_leaf_sign_hostname("169.254.169.254", false).is_err());
        assert!(validate_leaf_sign_hostname("localhost", false).is_err());

        // ILVM anti-vacuity checks
        let mut bad_leak = ecl::EgressCaLeafSigning::initial();
        bad_leak.ca_key_leaked_to_sandbox = true;
        assert_eq!(
            ecl::check_state_invariants(&bad_leak).unwrap_err().0,
            "INV_ECL_ZERO_CA_KEY_IN_SANDBOX"
        );
        let mut bad_mitm = ecl::EgressCaLeafSigning::initial();
        bad_mitm.non_inject_leaf_signed = true;
        assert_eq!(
            ecl::check_state_invariants(&bad_mitm).unwrap_err().0,
            "INV_ECL_SELECTIVE_MITM_ONLY"
        );
    }
}
