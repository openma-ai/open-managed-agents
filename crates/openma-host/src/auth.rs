//! Outer Pluggable Rust Auth Shells (strictly outside `openma-core`, zero kernel table coupling).
//!
//! Ships with four composable, zero-extra-dependency `AuthShell` implementations:
//! - [`ApiKeyAuthShell`]: SHA-256 hashed static API keys (`x-api-key` / `Authorization: Bearer`)
//! - [`JwtAuthShell`]: Cryptographic HS256 OIDC / Better Auth / Enterprise SSO JWT verification
//!   (supports both `Authorization: Bearer <jwt>` and HttpOnly `Cookie: openma_session=<jwt>`,
//!   strict `alg: "HS256"` pinning, constant-time HMAC-SHA256 verification, `exp`/`nbf`/`iss`/`aud`)
//! - [`TrustedProxyAuthShell`]: HMAC-SHA256 signed BFF / Reverse-Proxy headers for Better Auth,
//!   Auth.js, OAuth2-Proxy, or Cloudflare Access deployments without sharing an auth database
//! - [`CompositeAuthShell`]: Chains multiple shells so one deployment serves SDK API keys AND
//!   browser OIDC / Better Auth BFF cookie sessions simultaneously

use std::collections::BTreeMap;
use std::sync::{Arc, RwLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use axum::http::HeaderMap;
use openma_core::bonds::AuthPrincipal;
use openma_core::generated::jwks_key_cache_v1::{
    CachePhase, EffectOutcome as JwksEffectOutcome, Input as JwksInput, Machine as JwksMachine,
    OpaqueTypes as JwksOpaqueTypes,
};
use ring::signature::{ECDSA_P256_SHA256_FIXED, RSA_PKCS1_2048_8192_SHA256, UnparsedPublicKey};
use sha2::{Digest, Sha256};
use tokio::sync::Notify;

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

/// Pure RFC 2104 HMAC-SHA256 using `sha2::Sha256` (zero extra crates, `#![forbid(unsafe_code)]`).
pub fn hmac_sha256(key: &[u8], data: &[u8]) -> [u8; 32] {
    const BLOCK_SIZE: usize = 64;
    let mut key_block = [0u8; BLOCK_SIZE];
    if key.len() > BLOCK_SIZE {
        let mut h = Sha256::new();
        h.update(key);
        key_block[..32].copy_from_slice(&h.finalize());
    } else {
        key_block[..key.len()].copy_from_slice(key);
    }

    let mut ipad = [0x36u8; BLOCK_SIZE];
    let mut opad = [0x5cu8; BLOCK_SIZE];
    for i in 0..BLOCK_SIZE {
        ipad[i] ^= key_block[i];
        opad[i] ^= key_block[i];
    }

    let mut inner = Sha256::new();
    inner.update(ipad);
    inner.update(data);
    let inner_digest = inner.finalize();

    let mut outer = Sha256::new();
    outer.update(opad);
    outer.update(inner_digest);
    let out = outer.finalize();
    let mut bytes = [0u8; 32];
    bytes.copy_from_slice(&out);
    bytes
}

/// Constant-time byte-slice equality (prevents signature timing side channels).
pub fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

/// RFC 4648 URL-safe Base64 without padding (used for JWT headers/claims/signatures).
pub fn base64url_encode(input: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    let mut out = String::with_capacity((input.len() * 4).div_ceil(3));
    let mut i = 0;
    while i + 3 <= input.len() {
        let n = ((input[i] as u32) << 16) | ((input[i + 1] as u32) << 8) | (input[i + 2] as u32);
        out.push(TABLE[((n >> 18) & 63) as usize] as char);
        out.push(TABLE[((n >> 12) & 63) as usize] as char);
        out.push(TABLE[((n >> 6) & 63) as usize] as char);
        out.push(TABLE[(n & 63) as usize] as char);
        i += 3;
    }
    let rem = input.len() - i;
    if rem == 1 {
        let n = (input[i] as u32) << 16;
        out.push(TABLE[((n >> 18) & 63) as usize] as char);
        out.push(TABLE[((n >> 12) & 63) as usize] as char);
    } else if rem == 2 {
        let n = ((input[i] as u32) << 16) | ((input[i + 1] as u32) << 8);
        out.push(TABLE[((n >> 18) & 63) as usize] as char);
        out.push(TABLE[((n >> 12) & 63) as usize] as char);
        out.push(TABLE[((n >> 6) & 63) as usize] as char);
    }
    out
}

pub fn base64url_decode(input: &str) -> Result<Vec<u8>, &'static str> {
    let bytes = input.as_bytes();
    let mut vals = Vec::with_capacity(bytes.len());
    for &b in bytes {
        let v = match b {
            b'A'..=b'Z' => b - b'A',
            b'a'..=b'z' => b - b'a' + 26,
            b'0'..=b'9' => b - b'0' + 52,
            b'-' | b'+' => 62,
            b'_' | b'/' => 63,
            b'=' => continue,
            _ => return Err("invalid base64url character"),
        };
        vals.push(v);
    }
    let mut out = Vec::with_capacity((vals.len() * 3) / 4);
    let mut i = 0;
    while i + 4 <= vals.len() {
        let n = ((vals[i] as u32) << 18)
            | ((vals[i + 1] as u32) << 12)
            | ((vals[i + 2] as u32) << 6)
            | (vals[i + 3] as u32);
        out.push(((n >> 16) & 0xff) as u8);
        out.push(((n >> 8) & 0xff) as u8);
        out.push((n & 0xff) as u8);
        i += 4;
    }
    match vals.len() - i {
        0 => {}
        2 => {
            let n = ((vals[i] as u32) << 18) | ((vals[i + 1] as u32) << 12);
            out.push(((n >> 16) & 0xff) as u8);
        }
        3 => {
            let n = ((vals[i] as u32) << 18)
                | ((vals[i + 1] as u32) << 12)
                | ((vals[i + 2] as u32) << 6);
            out.push(((n >> 16) & 0xff) as u8);
            out.push(((n >> 8) & 0xff) as u8);
        }
        _ => return Err("truncated base64url input"),
    }
    Ok(out)
}

fn current_unix_secs() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

fn extract_cookie_value<'a>(headers: &'a HeaderMap, cookie_names: &[String]) -> Option<&'a str> {
    let raw_cookie = headers.get("cookie").and_then(|v| v.to_str().ok())?;
    for part in raw_cookie.split(';') {
        if let Some((k, v)) = part.trim().split_once('=') {
            let key = k.trim();
            let val = v.trim();
            if !val.is_empty() && cookie_names.iter().any(|name| name == key) {
                return Some(val);
            }
        }
    }
    None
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
        if let Some(principal) = self.keys.get(&digest) {
            return Ok(principal.clone());
        }
        Err(AuthError {
            code: "invalid_api_key",
            message: "Provided API key is invalid".to_string(),
        })
    }
}

/// Cryptographic HS256 JWT / OIDC / Better Auth Session Cookie shell.
///
/// Validates `Authorization: Bearer <jwt>` or HttpOnly cookies (`openma_session`,
/// `better-auth.session_token`, or custom `OPENMA_AUTH_COOKIE_NAME`) with strict `alg: "HS256"`
/// pinning, constant-time HMAC-SHA256 verification, `exp`/`nbf` checks, and optional `iss`/`aud`.
#[derive(Debug, Clone)]
pub struct JwtAuthShell {
    secret: Vec<u8>,
    issuer: Option<String>,
    audience: Option<String>,
    cookie_names: Vec<String>,
    clock_skew_secs: i64,
    default_workspace_id: String,
}

impl JwtAuthShell {
    pub fn new(secret: impl Into<Vec<u8>>) -> Self {
        Self {
            secret: secret.into(),
            issuer: None,
            audience: None,
            cookie_names: vec![
                "openma_session".to_string(),
                "better-auth.session_token".to_string(),
            ],
            clock_skew_secs: 60,
            default_workspace_id: "default".to_string(),
        }
    }

    pub fn with_issuer(mut self, issuer: impl Into<String>) -> Self {
        let s = issuer.into();
        if !s.trim().is_empty() {
            self.issuer = Some(s);
        }
        self
    }

    pub fn with_audience(mut self, audience: impl Into<String>) -> Self {
        let s = audience.into();
        if !s.trim().is_empty() {
            self.audience = Some(s);
        }
        self
    }

    pub fn with_cookie_name(mut self, name: impl Into<String>) -> Self {
        let s = name.into().trim().to_string();
        if !s.is_empty() && !self.cookie_names.contains(&s) {
            self.cookie_names.insert(0, s);
        }
        self
    }

    pub fn with_default_workspace(mut self, workspace_id: impl Into<String>) -> Self {
        self.default_workspace_id = workspace_id.into();
        self
    }

    pub fn with_clock_skew_secs(mut self, skew: i64) -> Self {
        self.clock_skew_secs = skew.max(0);
        self
    }

    /// Signs a compact HS256 JWT (for Rust BFF login handlers and deterministic E2E tests).
    pub fn sign_hs256_jwt(&self, claims: &serde_json::Value) -> String {
        let header_b64 = base64url_encode(br#"{"alg":"HS256","typ":"JWT"}"#);
        let payload_bytes = serde_json::to_vec(claims).unwrap_or_else(|_| b"{}".to_vec());
        let payload_b64 = base64url_encode(&payload_bytes);
        let signing_input = format!("{header_b64}.{payload_b64}");
        let sig = hmac_sha256(&self.secret, signing_input.as_bytes());
        let sig_b64 = base64url_encode(&sig);
        format!("{signing_input}.{sig_b64}")
    }

    fn extract_jwt<'a>(&self, headers: &'a HeaderMap) -> Option<&'a str> {
        if let Some(val) = headers.get("authorization").and_then(|v| v.to_str().ok()) {
            let trimmed = val.trim();
            if let Some(rest) = trimmed
                .strip_prefix("Bearer ")
                .or_else(|| trimmed.strip_prefix("bearer "))
            {
                let token = rest.trim();
                if token.split('.').count() == 3 {
                    return Some(token);
                }
            }
        }
        if let Some(cookie_val) = extract_cookie_value(headers, &self.cookie_names)
            && cookie_val.split('.').count() == 3
        {
            return Some(cookie_val);
        }
        None
    }

    pub fn verify_token_at(
        &self,
        token: &str,
        now_secs: i64,
        requested_workspace: Option<&str>,
    ) -> Result<AuthPrincipal, AuthError> {
        let parts: Vec<&str> = token.split('.').collect();
        if parts.len() != 3 {
            return Err(AuthError {
                code: "invalid_jwt",
                message: "Malformed JWT (expected 3 dot-separated segments)".to_string(),
            });
        }
        let header_bytes = base64url_decode(parts[0]).map_err(|_| AuthError {
            code: "invalid_jwt",
            message: "Invalid base64url in JWT header".to_string(),
        })?;
        let header_json: serde_json::Value =
            serde_json::from_slice(&header_bytes).map_err(|_| AuthError {
                code: "invalid_jwt",
                message: "Invalid JSON in JWT header".to_string(),
            })?;
        // Strict algorithm pinning defeats `alg: none` & HS/RS confusion attacks
        if header_json.get("alg").and_then(|v| v.as_str()) != Some("HS256") {
            return Err(AuthError {
                code: "unsupported_jwt_alg",
                message: "JWT header alg must be HS256".to_string(),
            });
        }

        let signing_input = format!("{}.{}", parts[0], parts[1]);
        let expected_sig = hmac_sha256(&self.secret, signing_input.as_bytes());
        let provided_sig = base64url_decode(parts[2]).map_err(|_| AuthError {
            code: "invalid_jwt_signature",
            message: "Invalid base64url in JWT signature".to_string(),
        })?;
        if !constant_time_eq(&expected_sig, &provided_sig) {
            return Err(AuthError {
                code: "invalid_jwt_signature",
                message: "JWT signature verification failed".to_string(),
            });
        }

        let payload_bytes = base64url_decode(parts[1]).map_err(|_| AuthError {
            code: "invalid_jwt",
            message: "Invalid base64url in JWT payload".to_string(),
        })?;
        let claims: serde_json::Value =
            serde_json::from_slice(&payload_bytes).map_err(|_| AuthError {
                code: "invalid_jwt",
                message: "Invalid JSON in JWT payload".to_string(),
            })?;

        let Some(exp) = claims.get("exp").and_then(|v| v.as_i64()) else {
            return Err(AuthError {
                code: "missing_jwt_exp",
                message: "JWT is missing required numeric exp claim".to_string(),
            });
        };
        if now_secs > exp + self.clock_skew_secs {
            return Err(AuthError {
                code: "token_expired",
                message: "JWT has expired".to_string(),
            });
        }
        if let Some(nbf) = claims.get("nbf").and_then(|v| v.as_i64())
            && now_secs + self.clock_skew_secs < nbf
        {
            return Err(AuthError {
                code: "token_not_yet_valid",
                message: "JWT nbf claim is in the future".to_string(),
            });
        }
        if let Some(ref expected_iss) = self.issuer {
            let actual_iss = claims.get("iss").and_then(|v| v.as_str()).unwrap_or("");
            if actual_iss != expected_iss {
                return Err(AuthError {
                    code: "invalid_jwt_issuer",
                    message: format!("JWT issuer mismatch (expected `{expected_iss}`)"),
                });
            }
        }
        if let Some(ref expected_aud) = self.audience {
            let aud_ok = match claims.get("aud") {
                Some(serde_json::Value::String(s)) => s == expected_aud,
                Some(serde_json::Value::Array(arr)) => arr
                    .iter()
                    .any(|v| v.as_str().is_some_and(|s| s == expected_aud)),
                _ => false,
            };
            if !aud_ok {
                return Err(AuthError {
                    code: "invalid_jwt_audience",
                    message: format!("JWT audience mismatch (expected `{expected_aud}`)"),
                });
            }
        }

        let Some(sub) = claims
            .get("sub")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
        else {
            return Err(AuthError {
                code: "missing_jwt_sub",
                message: "JWT is missing required sub claim".to_string(),
            });
        };

        let scopes: Vec<String> = if let Some(arr) = claims.get("scopes").and_then(|v| v.as_array())
        {
            arr.iter()
                .filter_map(|v| v.as_str().map(str::trim).filter(|s| !s.is_empty()))
                .map(ToString::to_string)
                .collect()
        } else if let Some(scope_str) = claims.get("scope").and_then(|v| v.as_str()) {
            scope_str
                .split_whitespace()
                .filter(|s| !s.is_empty())
                .map(ToString::to_string)
                .collect()
        } else {
            vec!["*".to_string()]
        };

        let token_ws = claims
            .get("workspace_id")
            .or_else(|| claims.get("org_id"))
            .or_else(|| claims.get("tenant_id"))
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(&self.default_workspace_id);

        // Tenant-safe workspace override: allowed ONLY when requested workspace matches the token's
        // claim, is explicitly listed in `allowed_workspaces`, or token holds `workspace:switch`.
        let workspace_id = match requested_workspace.map(str::trim).filter(|s| !s.is_empty()) {
            Some(req_ws) if req_ws != token_ws => {
                let explicitly_allowed = claims
                    .get("allowed_workspaces")
                    .and_then(|v| v.as_array())
                    .is_some_and(|arr| arr.iter().any(|v| v.as_str() == Some(req_ws)));
                let has_switch_scope = scopes.iter().any(|s| s == "workspace:switch");
                if explicitly_allowed || has_switch_scope {
                    req_ws.to_string()
                } else {
                    return Err(AuthError {
                        code: "forbidden_workspace",
                        message: format!(
                            "JWT subject `{sub}` is not authorized for workspace `{req_ws}`"
                        ),
                    });
                }
            }
            _ => token_ws.to_string(),
        };

        Ok(AuthPrincipal {
            workspace_id,
            subject_id: sub.to_string(),
            scopes,
        })
    }
}

impl AuthShell for JwtAuthShell {
    fn authenticate(&self, headers: &HeaderMap) -> Result<AuthPrincipal, AuthError> {
        let Some(token) = self.extract_jwt(headers) else {
            return Err(AuthError {
                code: "unauthenticated",
                message: "Missing JWT Bearer token or session cookie".to_string(),
            });
        };
        let requested_ws = headers
            .get("x-openma-workspace")
            .and_then(|v| v.to_str().ok());
        self.verify_token_at(token, current_unix_secs(), requested_ws)
    }
}

/// HMAC-SHA256 signed BFF / Reverse-Proxy header authentication shell for Better Auth, Auth.js,
/// OAuth2-Proxy, or Cloudflare Access gateways. Zero shared auth database required.
#[derive(Debug, Clone)]
pub struct TrustedProxyAuthShell {
    shared_secret: Vec<u8>,
    clock_skew_secs: i64,
}

impl TrustedProxyAuthShell {
    pub fn new(shared_secret: impl Into<Vec<u8>>) -> Self {
        Self {
            shared_secret: shared_secret.into(),
            clock_skew_secs: 30,
        }
    }

    pub fn sign_proxy_headers(
        shared_secret: &[u8],
        subject_id: &str,
        workspace_id: &str,
        exp_secs: i64,
        scopes: &[&str],
    ) -> BTreeMap<String, String> {
        let scopes_csv = if scopes.is_empty() {
            "*".to_string()
        } else {
            scopes.join(",")
        };
        let canonical = format!("{subject_id}|{workspace_id}|{exp_secs}|{scopes_csv}");
        let sig = hex::encode(hmac_sha256(shared_secret, canonical.as_bytes()));
        let mut out = BTreeMap::new();
        out.insert("x-openma-proxy-subject".to_string(), subject_id.to_string());
        out.insert(
            "x-openma-proxy-workspace".to_string(),
            workspace_id.to_string(),
        );
        out.insert("x-openma-proxy-exp".to_string(), exp_secs.to_string());
        out.insert("x-openma-proxy-scopes".to_string(), scopes_csv);
        out.insert("x-openma-proxy-signature".to_string(), sig);
        out
    }

    pub fn authenticate_at(
        &self,
        headers: &HeaderMap,
        now_secs: i64,
    ) -> Result<AuthPrincipal, AuthError> {
        let Some(sig_hex) = headers
            .get("x-openma-proxy-signature")
            .and_then(|v| v.to_str().ok())
            .map(str::trim)
            .filter(|s| !s.is_empty())
        else {
            return Err(AuthError {
                code: "unauthenticated",
                message: "Missing x-openma-proxy-signature".to_string(),
            });
        };
        let subject = headers
            .get("x-openma-proxy-subject")
            .and_then(|v| v.to_str().ok())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| AuthError {
                code: "invalid_proxy_headers",
                message: "Missing x-openma-proxy-subject".to_string(),
            })?;
        let workspace = headers
            .get("x-openma-proxy-workspace")
            .and_then(|v| v.to_str().ok())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("default");
        let exp_raw = headers
            .get("x-openma-proxy-exp")
            .and_then(|v| v.to_str().ok())
            .map(str::trim)
            .ok_or_else(|| AuthError {
                code: "invalid_proxy_headers",
                message: "Missing x-openma-proxy-exp".to_string(),
            })?;
        let exp_secs = exp_raw.parse::<i64>().map_err(|_| AuthError {
            code: "invalid_proxy_headers",
            message: "Invalid x-openma-proxy-exp integer".to_string(),
        })?;
        if now_secs > exp_secs + self.clock_skew_secs {
            return Err(AuthError {
                code: "proxy_signature_expired",
                message: "Signed BFF proxy assertion has expired".to_string(),
            });
        }
        let scopes_csv = headers
            .get("x-openma-proxy-scopes")
            .and_then(|v| v.to_str().ok())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("*");

        let canonical = format!("{subject}|{workspace}|{exp_secs}|{scopes_csv}");
        let expected_sig = hmac_sha256(&self.shared_secret, canonical.as_bytes());
        let provided_sig = hex::decode(sig_hex).map_err(|_| AuthError {
            code: "invalid_proxy_signature",
            message: "Invalid hex in x-openma-proxy-signature".to_string(),
        })?;
        if !constant_time_eq(&expected_sig, &provided_sig) {
            return Err(AuthError {
                code: "invalid_proxy_signature",
                message: "BFF proxy HMAC signature verification failed".to_string(),
            });
        }

        let scopes = scopes_csv
            .split(',')
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string)
            .collect();
        Ok(AuthPrincipal {
            workspace_id: workspace.to_string(),
            subject_id: subject.to_string(),
            scopes,
        })
    }
}

impl AuthShell for TrustedProxyAuthShell {
    fn authenticate(&self, headers: &HeaderMap) -> Result<AuthPrincipal, AuthError> {
        self.authenticate_at(headers, current_unix_secs())
    }
}

// ---------------------------------------------------------------------------
// ILVM-Governed OIDC JWKS Asymmetric Auth Shell (RS256 & ES256, `INV-SEC5`)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone)]
pub enum JwkPublicKey {
    RsaDer(Vec<u8>),
    EcP256Uncompressed([u8; 65]),
}

#[derive(Debug, Clone)]
pub struct JwkKeyEntry {
    pub kid: Option<String>,
    pub alg: Option<String>,
    pub key: JwkPublicKey,
}

#[derive(Debug, Clone)]
struct JwksOpaques;

impl JwksOpaqueTypes for JwksOpaques {
    type JwkKeySet = Vec<JwkKeyEntry>;
}

fn push_der_len(buf: &mut Vec<u8>, len: usize) {
    if len < 0x80 {
        buf.push(len as u8);
    } else if len <= 0xff {
        buf.push(0x81);
        buf.push(len as u8);
    } else {
        buf.push(0x82);
        buf.push(((len >> 8) & 0xff) as u8);
        buf.push((len & 0xff) as u8);
    }
}

fn encode_der_integer(raw: &[u8]) -> Vec<u8> {
    let stripped = match raw.iter().position(|&b| b != 0) {
        Some(idx) => &raw[idx..],
        None => &[0u8][..],
    };
    let needs_pad = (stripped[0] & 0x80) != 0;
    let body_len = stripped.len() + usize::from(needs_pad);
    let mut out = Vec::with_capacity(body_len + 4);
    out.push(0x02);
    push_der_len(&mut out, body_len);
    if needs_pad {
        out.push(0x00);
    }
    out.extend_from_slice(stripped);
    out
}

/// Encodes unsigned big-endian RSA `(n, e)` into RFC 3447 `RSAPublicKey` DER for `ring`.
pub fn encode_rsa_public_key_der(n: &[u8], e: &[u8]) -> Vec<u8> {
    let n_der = encode_der_integer(n);
    let e_der = encode_der_integer(e);
    let seq_len = n_der.len() + e_der.len();
    let mut out = Vec::with_capacity(seq_len + 4);
    out.push(0x30);
    push_der_len(&mut out, seq_len);
    out.extend_from_slice(&n_der);
    out.extend_from_slice(&e_der);
    out
}

pub fn parse_jwks_json(raw: &str) -> Result<Vec<JwkKeyEntry>, String> {
    let doc: serde_json::Value =
        serde_json::from_str(raw).map_err(|e| format!("invalid JWKS JSON: {e}"))?;
    let keys_arr = doc
        .get("keys")
        .and_then(|v| v.as_array())
        .ok_or_else(|| "JWKS document missing `keys` array".to_string())?;
    let mut entries = Vec::new();
    for k in keys_arr {
        let kty = k.get("kty").and_then(|v| v.as_str()).unwrap_or("");
        if let Some(use_str) = k.get("use").and_then(|v| v.as_str())
            && use_str != "sig"
        {
            continue;
        }
        let kid = k
            .get("kid")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string);
        let alg = k
            .get("alg")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string);
        if kty == "RSA"
            && let (Some(n_b64), Some(e_b64)) = (
                k.get("n").and_then(|v| v.as_str()),
                k.get("e").and_then(|v| v.as_str()),
            )
            && let (Ok(n), Ok(e)) = (base64url_decode(n_b64), base64url_decode(e_b64))
        {
            entries.push(JwkKeyEntry {
                kid,
                alg,
                key: JwkPublicKey::RsaDer(encode_rsa_public_key_der(&n, &e)),
            });
        } else if kty == "EC"
            && k.get("crv").and_then(|v| v.as_str()) == Some("P-256")
            && let (Some(x_b64), Some(y_b64)) = (
                k.get("x").and_then(|v| v.as_str()),
                k.get("y").and_then(|v| v.as_str()),
            )
            && let (Ok(x), Ok(y)) = (base64url_decode(x_b64), base64url_decode(y_b64))
            && x.len() <= 32
            && y.len() <= 32
        {
            let mut pt = [0u8; 65];
            pt[0] = 0x04;
            pt[1 + (32 - x.len())..33].copy_from_slice(&x);
            pt[33 + (32 - y.len())..65].copy_from_slice(&y);
            entries.push(JwkKeyEntry {
                kid,
                alg,
                key: JwkPublicKey::EcP256Uncompressed(pt),
            });
        }
    }
    if entries.is_empty() {
        return Err("JWKS document contains no supported RS256/ES256 signing keys".to_string());
    }
    Ok(entries)
}

/// Cryptographic OIDC Asymmetric JWT Auth Shell (`RS256` & `ES256` via `ring::signature`)
/// with an ILVM-verified Single-Flight JWKS Key Cache (`spec/protocols/bonds/jwks_key_cache.ilvm`,
/// `INV-SEC5`, `INV-L23`).
pub struct JwksAuthShell {
    jwks_url: Option<String>,
    issuer: Option<String>,
    audience: Option<String>,
    cookie_names: Vec<String>,
    clock_skew_secs: i64,
    default_workspace_id: String,
    fsm: Arc<RwLock<JwksMachine<JwksOpaques>>>,
    refresh_notify: Arc<Notify>,
}

impl JwksAuthShell {
    pub fn from_static_jwks_json(raw_json: &str) -> Result<Self, String> {
        let keys = parse_jwks_json(raw_json)?;
        let mut machine = JwksMachine::<JwksOpaques>::with_opaques();
        let _ = machine
            .step(JwksInput::StartInitialFetch)
            .map_err(|e| e.to_string())?;
        let _ = machine
            .step(JwksInput::Resume(JwksEffectOutcome::FetchJwksDocumentOk(
                keys,
            )))
            .map_err(|e| e.to_string())?;
        machine
            .check_invariants()
            .map_err(|(id, desc)| format!("{id}: {desc}"))?;
        Ok(Self {
            jwks_url: None,
            issuer: None,
            audience: None,
            cookie_names: vec![
                "openma_session".to_string(),
                "better-auth.session_token".to_string(),
            ],
            clock_skew_secs: 60,
            default_workspace_id: "default".to_string(),
            fsm: Arc::new(RwLock::new(machine)),
            refresh_notify: Arc::new(Notify::new()),
        })
    }

    pub fn from_jwks_url(url: impl Into<String>) -> Self {
        Self {
            jwks_url: Some(url.into()),
            issuer: None,
            audience: None,
            cookie_names: vec![
                "openma_session".to_string(),
                "better-auth.session_token".to_string(),
            ],
            clock_skew_secs: 60,
            default_workspace_id: "default".to_string(),
            fsm: Arc::new(RwLock::new(JwksMachine::<JwksOpaques>::with_opaques())),
            refresh_notify: Arc::new(Notify::new()),
        }
    }

    pub fn with_issuer(mut self, issuer: impl Into<String>) -> Self {
        let s = issuer.into();
        if !s.trim().is_empty() {
            self.issuer = Some(s);
        }
        self
    }

    pub fn with_audience(mut self, audience: impl Into<String>) -> Self {
        let s = audience.into();
        if !s.trim().is_empty() {
            self.audience = Some(s);
        }
        self
    }

    pub fn with_cookie_name(mut self, name: impl Into<String>) -> Self {
        let s = name.into().trim().to_string();
        if !s.is_empty() && !self.cookie_names.contains(&s) {
            self.cookie_names.insert(0, s);
        }
        self
    }

    pub fn with_default_workspace(mut self, workspace_id: impl Into<String>) -> Self {
        self.default_workspace_id = workspace_id.into();
        self
    }

    pub fn cache_phase(&self) -> CachePhase {
        self.fsm
            .read()
            .map(|m| m.state.phase)
            .unwrap_or(CachePhase::Cold)
    }

    /// Performs one single-flight JWKS HTTP refresh strictly governed by ILVM `jwks_key_cache_v1`.
    pub async fn refresh_now(&self) -> Result<usize, String> {
        let Some(ref url) = self.jwks_url else {
            return Ok(self
                .fsm
                .read()
                .ok()
                .and_then(|m| m.state.keys.as_ref().map(Vec::len))
                .unwrap_or(0));
        };
        // Step 1: Enter Fetching/Refreshing via ILVM single-flight guard
        {
            let mut guard = self.fsm.write().map_err(|_| "jwks lock poisoned".to_string())?;
            if guard.state.fetch_in_flight {
                return Ok(guard.state.keys.as_ref().map(Vec::len).unwrap_or(0));
            }
            let input = if guard.state.phase == CachePhase::Cold {
                JwksInput::StartInitialFetch
            } else {
                // Reset bounded model-check counter if refreshing past epoch 2 in long-lived host
                if guard.state.cache_epoch >= 2 || guard.state.refresh_count >= 2 {
                    let existing = guard.state.keys.clone();
                    *guard = JwksMachine::<JwksOpaques>::with_opaques();
                    if let Some(k) = existing {
                        let _ = guard.step(JwksInput::StartInitialFetch);
                        let _ = guard.step(JwksInput::Resume(
                            JwksEffectOutcome::FetchJwksDocumentOk(k),
                        ));
                    }
                }
                if guard.state.phase == CachePhase::Cold {
                    JwksInput::StartInitialFetch
                } else {
                    JwksInput::StartRefreshKeys
                }
            };
            guard
                .step(input)
                .map_err(|e| format!("ilvm jwks start error: {e}"))?;
            guard
                .check_invariants()
                .map_err(|(id, desc)| format!("ilvm jwks {id}: {desc}"))?;
        }

        // Step 2: Execute async HTTP fetch outside the lock
        let client = reqwest::Client::builder()
            .no_proxy()
            .timeout(Duration::from_secs(10))
            .build()
            .map_err(|e| format!("jwks http client error: {e}"))?;
        let outcome = match client.get(url).send().await {
            Ok(resp) if resp.status().is_success() => match resp.text().await {
                Ok(text) => match parse_jwks_json(&text) {
                    Ok(keys) => Ok(keys),
                    Err(e) => Err((false, e)),
                },
                Err(e) => Err((true, format!("jwks body read error: {e}"))),
            },
            Ok(resp) => Err((false, format!("jwks http status {}", resp.status()))),
            Err(e) => Err((true, format!("jwks network error: {e}"))),
        };

        // Step 3: Commit result through ILVM Resume + invariant check
        let mut guard = self.fsm.write().map_err(|_| "jwks lock poisoned".to_string())?;
        match outcome {
            Ok(keys) => {
                let n = keys.len();
                let _ = guard.step(JwksInput::Resume(
                    JwksEffectOutcome::FetchJwksDocumentOk(keys),
                ));
                guard
                    .check_invariants()
                    .map_err(|(id, desc)| format!("ilvm jwks {id}: {desc}"))?;
                Ok(n)
            }
            Err((is_ambiguous, msg)) => {
                let res_out = if is_ambiguous {
                    JwksEffectOutcome::Ambiguous
                } else {
                    JwksEffectOutcome::Rejected
                };
                let _ = guard.step(JwksInput::Resume(res_out));
                guard
                    .check_invariants()
                    .map_err(|(id, desc)| format!("ilvm jwks {id}: {desc}"))?;
                Err(msg)
            }
        }
    }

    pub fn spawn_background_refresher(self: &Arc<Self>, interval: Duration) {
        if self.jwks_url.is_none() {
            return;
        }
        let me = Arc::clone(self);
        tokio::spawn(async move {
            loop {
                tokio::select! {
                    _ = me.refresh_notify.notified() => {
                        let _ = me.refresh_now().await;
                        tokio::time::sleep(Duration::from_secs(5)).await;
                    }
                    _ = tokio::time::sleep(interval) => {
                        let _ = me.refresh_now().await;
                    }
                }
            }
        });
    }

    fn extract_jwt<'a>(&self, headers: &'a HeaderMap) -> Option<&'a str> {
        if let Some(val) = headers.get("authorization").and_then(|v| v.to_str().ok()) {
            let trimmed = val.trim();
            if let Some(rest) = trimmed
                .strip_prefix("Bearer ")
                .or_else(|| trimmed.strip_prefix("bearer "))
            {
                let token = rest.trim();
                if token.split('.').count() == 3 {
                    return Some(token);
                }
            }
        }
        if let Some(cookie_val) = extract_cookie_value(headers, &self.cookie_names)
            && cookie_val.split('.').count() == 3
        {
            return Some(cookie_val);
        }
        None
    }

    pub fn verify_token_at(
        &self,
        token: &str,
        now_secs: i64,
        requested_workspace: Option<&str>,
    ) -> Result<AuthPrincipal, AuthError> {
        let parts: Vec<&str> = token.split('.').collect();
        if parts.len() != 3 {
            return Err(AuthError {
                code: "invalid_jwt",
                message: "Malformed JWT".to_string(),
            });
        }
        let header_bytes = base64url_decode(parts[0]).map_err(|_| AuthError {
            code: "invalid_jwt",
            message: "Invalid base64url in JWT header".to_string(),
        })?;
        let header_json: serde_json::Value =
            serde_json::from_slice(&header_bytes).map_err(|_| AuthError {
                code: "invalid_jwt",
                message: "Invalid JSON in JWT header".to_string(),
            })?;
        let alg = header_json
            .get("alg")
            .and_then(|v| v.as_str())
            .unwrap_or("");
        if alg != "RS256" && alg != "ES256" {
            return Err(AuthError {
                code: "unsupported_jwt_alg",
                message: "JWKS shell supports RS256 and ES256 only".to_string(),
            });
        }
        let kid = header_json
            .get("kid")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty());

        let signing_input = format!("{}.{}", parts[0], parts[1]);
        let provided_sig = base64url_decode(parts[2]).map_err(|_| AuthError {
            code: "invalid_jwt_signature",
            message: "Invalid base64url in JWT signature".to_string(),
        })?;

        let keys_snapshot: Vec<JwkKeyEntry> = self
            .fsm
            .read()
            .ok()
            .and_then(|m| m.state.keys.clone())
            .unwrap_or_default();
        if keys_snapshot.is_empty() {
            self.refresh_notify.notify_one();
            return Err(AuthError {
                code: "jwks_unavailable",
                message: "OIDC JWKS key cache is empty".to_string(),
            });
        }

        let candidates: Vec<&JwkKeyEntry> = if let Some(target_kid) = kid {
            let matched: Vec<&JwkKeyEntry> = keys_snapshot
                .iter()
                .filter(|k| k.kid.as_deref() == Some(target_kid))
                .collect();
            if matched.is_empty() {
                // Unknown kid -> wake background single-flight refresher for key rotation
                self.refresh_notify.notify_one();
            }
            matched
        } else {
            keys_snapshot.iter().collect()
        };

        let mut verified = false;
        for entry in candidates {
            if let Some(ref key_alg) = entry.alg
                && key_alg != alg
            {
                continue;
            }
            let ok = match (alg, &entry.key) {
                ("RS256", JwkPublicKey::RsaDer(der)) => {
                    UnparsedPublicKey::new(&RSA_PKCS1_2048_8192_SHA256, der)
                        .verify(signing_input.as_bytes(), &provided_sig)
                        .is_ok()
                }
                ("ES256", JwkPublicKey::EcP256Uncompressed(pt)) => {
                    UnparsedPublicKey::new(&ECDSA_P256_SHA256_FIXED, pt)
                        .verify(signing_input.as_bytes(), &provided_sig)
                        .is_ok()
                }
                _ => false,
            };
            if ok {
                verified = true;
                break;
            }
        }
        if !verified {
            return Err(AuthError {
                code: "invalid_jwt_signature",
                message: format!("OIDC JWKS {alg} signature verification failed"),
            });
        }

        let payload_bytes = base64url_decode(parts[1]).map_err(|_| AuthError {
            code: "invalid_jwt",
            message: "Invalid base64url in JWT payload".to_string(),
        })?;
        let claims: serde_json::Value =
            serde_json::from_slice(&payload_bytes).map_err(|_| AuthError {
                code: "invalid_jwt",
                message: "Invalid JSON in JWT payload".to_string(),
            })?;

        let Some(exp) = claims.get("exp").and_then(|v| v.as_i64()) else {
            return Err(AuthError {
                code: "missing_jwt_exp",
                message: "JWT is missing required numeric exp claim".to_string(),
            });
        };
        if now_secs > exp + self.clock_skew_secs {
            return Err(AuthError {
                code: "token_expired",
                message: "JWT has expired".to_string(),
            });
        }
        if let Some(nbf) = claims.get("nbf").and_then(|v| v.as_i64())
            && now_secs + self.clock_skew_secs < nbf
        {
            return Err(AuthError {
                code: "token_not_yet_valid",
                message: "JWT nbf claim is in the future".to_string(),
            });
        }
        if let Some(ref expected_iss) = self.issuer {
            let actual_iss = claims.get("iss").and_then(|v| v.as_str()).unwrap_or("");
            if actual_iss != expected_iss {
                return Err(AuthError {
                    code: "invalid_jwt_issuer",
                    message: format!("JWT issuer mismatch (expected `{expected_iss}`)"),
                });
            }
        }
        if let Some(ref expected_aud) = self.audience {
            let aud_ok = match claims.get("aud") {
                Some(serde_json::Value::String(s)) => s == expected_aud,
                Some(serde_json::Value::Array(arr)) => arr
                    .iter()
                    .any(|v| v.as_str().is_some_and(|s| s == expected_aud)),
                _ => false,
            };
            if !aud_ok {
                return Err(AuthError {
                    code: "invalid_jwt_audience",
                    message: format!("JWT audience mismatch (expected `{expected_aud}`)"),
                });
            }
        }
        let Some(sub) = claims
            .get("sub")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
        else {
            return Err(AuthError {
                code: "missing_jwt_sub",
                message: "JWT is missing required sub claim".to_string(),
            });
        };
        let scopes: Vec<String> = if let Some(arr) = claims.get("scopes").and_then(|v| v.as_array())
        {
            arr.iter()
                .filter_map(|v| v.as_str().map(str::trim).filter(|s| !s.is_empty()))
                .map(ToString::to_string)
                .collect()
        } else if let Some(scope_str) = claims.get("scope").and_then(|v| v.as_str()) {
            scope_str
                .split_whitespace()
                .filter(|s| !s.is_empty())
                .map(ToString::to_string)
                .collect()
        } else {
            vec!["*".to_string()]
        };
        let token_ws = claims
            .get("workspace_id")
            .or_else(|| claims.get("org_id"))
            .or_else(|| claims.get("tenant_id"))
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(&self.default_workspace_id);

        let workspace_id = match requested_workspace.map(str::trim).filter(|s| !s.is_empty()) {
            Some(req_ws) if req_ws != token_ws => {
                let explicitly_allowed = claims
                    .get("allowed_workspaces")
                    .and_then(|v| v.as_array())
                    .is_some_and(|arr| arr.iter().any(|v| v.as_str() == Some(req_ws)));
                let has_switch_scope = scopes.iter().any(|s| s == "workspace:switch");
                if explicitly_allowed || has_switch_scope {
                    req_ws.to_string()
                } else {
                    return Err(AuthError {
                        code: "forbidden_workspace",
                        message: format!(
                            "JWT subject `{sub}` is not authorized for workspace `{req_ws}`"
                        ),
                    });
                }
            }
            _ => token_ws.to_string(),
        };

        Ok(AuthPrincipal {
            workspace_id,
            subject_id: sub.to_string(),
            scopes,
        })
    }
}

impl AuthShell for JwksAuthShell {
    fn authenticate(&self, headers: &HeaderMap) -> Result<AuthPrincipal, AuthError> {
        let Some(token) = self.extract_jwt(headers) else {
            return Err(AuthError {
                code: "unauthenticated",
                message: "Missing JWT Bearer token or session cookie".to_string(),
            });
        };
        let requested_ws = headers
            .get("x-openma-workspace")
            .and_then(|v| v.to_str().ok());
        self.verify_token_at(token, current_unix_secs(), requested_ws)
    }
}

/// Composes multiple `AuthShell` plugins in priority order so a single OpenMA host seamlessly
/// serves SDK API keys, OIDC/JWKS (`RS256`/`ES256`) & HS256 JWT Bearer tokens, and Better Auth / BFF HttpOnly cookies.
pub struct CompositeAuthShell {
    shells: Vec<Arc<dyn AuthShell>>,
    jwks_shells: Vec<Arc<JwksAuthShell>>,
}

impl CompositeAuthShell {
    pub fn new(shells: Vec<Arc<dyn AuthShell>>) -> Self {
        Self {
            shells,
            jwks_shells: Vec::new(),
        }
    }

    pub async fn warmup_and_spawn_jwks(&self) {
        for jwks in &self.jwks_shells {
            let _ = jwks.refresh_now().await;
            jwks.spawn_background_refresher(Duration::from_secs(300));
        }
    }

    /// Builds a production auth stack from environment variables:
    /// - `OPENMA_API_KEY` (and optional comma-separated `OPENMA_API_KEYS`) -> `ApiKeyAuthShell`
    /// - `OPENMA_AUTH_JWKS_URL` or `OPENMA_AUTH_JWKS_JSON` (+ optional `OPENMA_AUTH_JWT_ISSUER`,
    ///   `OPENMA_AUTH_JWT_AUDIENCE`, `OPENMA_AUTH_COOKIE_NAME`) -> `JwksAuthShell` (`RS256`/`ES256`)
    /// - `OPENMA_AUTH_JWT_SECRET` (+ optional issuer/audience/cookie) -> `JwtAuthShell` (`HS256`)
    /// - `OPENMA_AUTH_PROXY_SECRET` -> `TrustedProxyAuthShell`
    pub fn from_env(primary_api_key: &str, default_workspace_id: &str) -> Self {
        let mut api_keys = ApiKeyAuthShell::new().with_key(
            primary_api_key,
            default_workspace_id,
            "operator",
        );
        if let Ok(extra) = std::env::var("OPENMA_API_KEYS") {
            for (idx, raw) in extra.split(',').enumerate() {
                let k = raw.trim();
                if !k.is_empty() {
                    api_keys = api_keys.with_key(
                        k,
                        default_workspace_id,
                        &format!("operator_{idx}"),
                    );
                }
            }
        }

        let mut shells: Vec<Arc<dyn AuthShell>> = Vec::new();
        let mut jwks_shells: Vec<Arc<JwksAuthShell>> = Vec::new();
        if let Ok(proxy_secret) = std::env::var("OPENMA_AUTH_PROXY_SECRET")
            && !proxy_secret.trim().is_empty()
        {
            shells.push(Arc::new(TrustedProxyAuthShell::new(
                proxy_secret.trim().as_bytes().to_vec(),
            )));
        }
        if let Ok(jwks_json) = std::env::var("OPENMA_AUTH_JWKS_JSON")
            && !jwks_json.trim().is_empty()
            && let Ok(mut jwks) = JwksAuthShell::from_static_jwks_json(jwks_json.trim())
        {
            jwks = jwks.with_default_workspace(default_workspace_id);
            if let Ok(iss) = std::env::var("OPENMA_AUTH_JWT_ISSUER") {
                jwks = jwks.with_issuer(iss);
            }
            if let Ok(aud) = std::env::var("OPENMA_AUTH_JWT_AUDIENCE") {
                jwks = jwks.with_audience(aud);
            }
            if let Ok(cookie) = std::env::var("OPENMA_AUTH_COOKIE_NAME") {
                jwks = jwks.with_cookie_name(cookie);
            }
            let arc = Arc::new(jwks);
            jwks_shells.push(Arc::clone(&arc));
            shells.push(arc);
        }
        if let Ok(jwks_url) = std::env::var("OPENMA_AUTH_JWKS_URL")
            && !jwks_url.trim().is_empty()
        {
            let mut jwks = JwksAuthShell::from_jwks_url(jwks_url.trim())
                .with_default_workspace(default_workspace_id);
            if let Ok(iss) = std::env::var("OPENMA_AUTH_JWT_ISSUER") {
                jwks = jwks.with_issuer(iss);
            }
            if let Ok(aud) = std::env::var("OPENMA_AUTH_JWT_AUDIENCE") {
                jwks = jwks.with_audience(aud);
            }
            if let Ok(cookie) = std::env::var("OPENMA_AUTH_COOKIE_NAME") {
                jwks = jwks.with_cookie_name(cookie);
            }
            let arc = Arc::new(jwks);
            jwks_shells.push(Arc::clone(&arc));
            shells.push(arc);
        }
        if let Ok(jwt_secret) = std::env::var("OPENMA_AUTH_JWT_SECRET")
            && !jwt_secret.trim().is_empty()
        {
            let mut jwt = JwtAuthShell::new(jwt_secret.trim().as_bytes().to_vec())
                .with_default_workspace(default_workspace_id);
            if let Ok(iss) = std::env::var("OPENMA_AUTH_JWT_ISSUER") {
                jwt = jwt.with_issuer(iss);
            }
            if let Ok(aud) = std::env::var("OPENMA_AUTH_JWT_AUDIENCE") {
                jwt = jwt.with_audience(aud);
            }
            if let Ok(cookie) = std::env::var("OPENMA_AUTH_COOKIE_NAME") {
                jwt = jwt.with_cookie_name(cookie);
            }
            shells.push(Arc::new(jwt));
        }
        shells.push(Arc::new(api_keys));
        Self {
            shells,
            jwks_shells,
        }
    }
}

impl AuthShell for CompositeAuthShell {
    fn authenticate(&self, headers: &HeaderMap) -> Result<AuthPrincipal, AuthError> {
        let mut specific_err: Option<AuthError> = None;
        for shell in &self.shells {
            match shell.authenticate(headers) {
                Ok(principal) => return Ok(principal),
                Err(err) => {
                    if err.code != "unauthenticated" && specific_err.is_none() {
                        specific_err = Some(err);
                    }
                }
            }
        }
        Err(specific_err.unwrap_or_else(|| AuthError {
            code: "unauthenticated",
            message: "Missing valid API key, JWT Bearer token, session cookie, or BFF proxy signature"
                .to_string(),
        }))
    }
}
