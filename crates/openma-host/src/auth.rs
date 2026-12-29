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
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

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

/// Composes multiple `AuthShell` plugins in priority order so a single OpenMA host seamlessly
/// serves SDK API keys, OIDC/JWT Bearer tokens, and Better Auth / BFF HttpOnly cookies.
pub struct CompositeAuthShell {
    shells: Vec<Arc<dyn AuthShell>>,
}

impl CompositeAuthShell {
    pub fn new(shells: Vec<Arc<dyn AuthShell>>) -> Self {
        Self { shells }
    }

    /// Builds a production auth stack from environment variables:
    /// - `OPENMA_API_KEY` (and optional comma-separated `OPENMA_API_KEYS`) -> `ApiKeyAuthShell`
    /// - `OPENMA_AUTH_JWT_SECRET` (+ optional `OPENMA_AUTH_JWT_ISSUER`, `OPENMA_AUTH_JWT_AUDIENCE`,
    ///   `OPENMA_AUTH_COOKIE_NAME`) -> `JwtAuthShell`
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
        if let Ok(proxy_secret) = std::env::var("OPENMA_AUTH_PROXY_SECRET")
            && !proxy_secret.trim().is_empty()
        {
            shells.push(Arc::new(TrustedProxyAuthShell::new(
                proxy_secret.trim().as_bytes().to_vec(),
            )));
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
        Self::new(shells)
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
