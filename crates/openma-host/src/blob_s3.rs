//! Ring 3 S3 / Cloudflare R2 / Aliyun OSS / MinIO Compatible `BlobStorePort` Adapter.
//!
//! Pure safe Rust (`#![forbid(unsafe_code)]`) AWS Signature V4 (`AWS4-HMAC-SHA256`) over
//! pooled `reqwest::Client` — ZERO heavy cloud SDK bloat, verified against the official
//! AWS S3 SigV4 reference test vector and live HTTP mock S3 roundtrips.

use std::collections::BTreeMap;
use std::path::Path;
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use async_trait::async_trait;
use openma_storage::{
    BlobMeta, BlobStorePort, InMemoryBlobStore, LocalFsBlobStore, StorageError, slice_blob_range,
    validate_blob_key,
};
use reqwest::Method;
use sha2::{Digest, Sha256};
use tokio::sync::{Mutex as AsyncMutex, OwnedSemaphorePermit, Semaphore};

use crate::generated::outbound_http_retry_v1::{
    self as ohr, AttemptVerdict, BackoffVerdict, Effect, EffectOutcome, Input, OnViolation,
    OutboundHttpRetry, RetryPhase,
};
use crate::generated::outbound_http_retry_v1_tokio::{OutboundHttpRetryAsyncPort, drive_tokio};

const EMPTY_PAYLOAD_SHA256: &str =
    "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

/// Configuration for any S3-compatible object store (AWS S3, Cloudflare R2, Aliyun OSS, MinIO, Tigris).
#[derive(Debug, Clone)]
pub struct S3BlobStoreConfig {
    pub endpoint: String,
    pub bucket: String,
    pub region: String,
    pub access_key_id: String,
    pub secret_access_key: String,
    pub session_token: Option<String>,
    pub key_prefix: Option<String>,
    pub path_style: bool,
    pub request_timeout: Duration,
    pub max_attempts: usize,
}

impl S3BlobStoreConfig {
    /// Reads S3/R2/OSS configuration from environment variables:
    /// - `OPENMA_S3_BUCKET` (required)
    /// - `OPENMA_S3_ENDPOINT` (required, e.g. `https://<acct>.r2.cloudflarestorage.com` or `https://s3.us-east-1.amazonaws.com`)
    /// - `OPENMA_S3_ACCESS_KEY_ID` (fallback `AWS_ACCESS_KEY_ID`)
    /// - `OPENMA_S3_SECRET_ACCESS_KEY` (fallback `AWS_SECRET_ACCESS_KEY`)
    /// - `OPENMA_S3_REGION` (fallback `AWS_REGION`, default `"auto"`)
    /// - `OPENMA_S3_SESSION_TOKEN` (optional)
    /// - `OPENMA_S3_PREFIX` (optional logical bucket prefix)
    /// - `OPENMA_S3_PATH_STYLE` (optional bool, defaults to `true`)
    pub fn from_env() -> Option<Self> {
        let bucket = non_empty_env("OPENMA_S3_BUCKET")
            .or_else(|| non_empty_env("AWS_S3_BUCKET"))
            .or_else(|| non_empty_env("BUCKET_NAME"))?;
        let endpoint = non_empty_env("OPENMA_S3_ENDPOINT")
            .or_else(|| non_empty_env("AWS_ENDPOINT_URL_S3"))?;
        let access_key_id =
            non_empty_env("OPENMA_S3_ACCESS_KEY_ID").or_else(|| non_empty_env("AWS_ACCESS_KEY_ID"))?;
        let secret_access_key = non_empty_env("OPENMA_S3_SECRET_ACCESS_KEY")
            .or_else(|| non_empty_env("AWS_SECRET_ACCESS_KEY"))?;
        let region = non_empty_env("OPENMA_S3_REGION")
            .or_else(|| non_empty_env("AWS_REGION"))
            .unwrap_or_else(|| "auto".to_string());
        let session_token = non_empty_env("OPENMA_S3_SESSION_TOKEN")
            .or_else(|| non_empty_env("AWS_SESSION_TOKEN"));
        let key_prefix = non_empty_env("OPENMA_S3_PREFIX");
        let path_style = non_empty_env("OPENMA_S3_PATH_STYLE")
            .map(|v| !matches!(v.to_ascii_lowercase().as_str(), "0" | "false" | "no"))
            .unwrap_or(true);
        let timeout_ms = non_empty_env("OPENMA_S3_TIMEOUT_MS")
            .and_then(|v| v.parse::<u64>().ok())
            .filter(|&ms| ms >= 500)
            .unwrap_or(30_000);
        Some(Self {
            endpoint,
            bucket,
            region,
            access_key_id,
            secret_access_key,
            session_token,
            key_prefix,
            path_style,
            request_timeout: Duration::from_millis(timeout_ms),
            max_attempts: 3,
        })
    }
}

fn non_empty_env(name: &str) -> Option<String> {
    std::env::var(name)
        .ok()
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty())
}

/// Resolves the host's concrete `BlobStorePort`:
/// 1. `S3CompatibleBlobStore` when `OPENMA_S3_BUCKET` + endpoint/credentials are configured
/// 2. `LocalFsBlobStore` when `OPENMA_BLOB_DIR` or `fallback_local_dir` is available
/// 3. `InMemoryBlobStore` fallback
pub fn resolve_blob_store_from_env(fallback_local_dir: Option<&Path>) -> Arc<dyn BlobStorePort> {
    if let Some(cfg) = S3BlobStoreConfig::from_env()
        && let Ok(s3) = S3CompatibleBlobStore::new(cfg)
    {
        return Arc::new(s3);
    }
    if let Some(dir) = non_empty_env("OPENMA_BLOB_DIR")
        && let Ok(fs) = LocalFsBlobStore::new(dir)
    {
        return Arc::new(fs);
    }
    if let Some(dir) = fallback_local_dir
        && let Ok(fs) = LocalFsBlobStore::new(dir)
    {
        return Arc::new(fs);
    }
    Arc::new(InMemoryBlobStore::new())
}

/// Pooled HTTP + AWS SigV4 `BlobStorePort` supporting S3, Cloudflare R2, Aliyun OSS, and MinIO.
#[derive(Clone)]
pub struct S3CompatibleBlobStore {
    cfg: S3BlobStoreConfig,
    client: reqwest::Client,
    semaphore: Arc<Semaphore>,
    scheme: String,
    base_host: String,
    base_path: String,
}

impl S3CompatibleBlobStore {
    pub fn new(cfg: S3BlobStoreConfig) -> Result<Self, StorageError> {
        let trimmed = cfg.endpoint.trim().trim_end_matches('/');
        let (scheme, rest) = if let Some(r) = trimmed.strip_prefix("https://") {
            ("https".to_string(), r)
        } else if let Some(r) = trimmed.strip_prefix("http://") {
            ("http".to_string(), r)
        } else {
            return Err(StorageError::Backend(format!(
                "invalid S3 endpoint `{}`: must start with http:// or https://",
                cfg.endpoint
            )));
        };
        let (base_host, base_path) = match rest.find('/') {
            Some(idx) => (rest[..idx].to_string(), rest[idx..].trim_end_matches('/').to_string()),
            None => (rest.to_string(), String::new()),
        };
        if base_host.is_empty() || cfg.bucket.trim().is_empty() {
            return Err(StorageError::Backend(
                "S3 endpoint host and bucket must be non-empty".to_string(),
            ));
        }

        let client = reqwest::Client::builder()
            .pool_max_idle_per_host(16)
            .pool_idle_timeout(Duration::from_secs(60))
            .connect_timeout(Duration::from_secs(10))
            .timeout(cfg.request_timeout)
            .build()
            .map_err(|e| StorageError::Backend(format!("failed to build S3 HTTP client: {e}")))?;

        Ok(Self {
            cfg,
            client,
            semaphore: Arc::new(Semaphore::new(16)),
            scheme,
            base_host,
            base_path,
        })
    }

    fn resolve_object_target(&self, key: &str) -> Result<(String, String, String), StorageError> {
        let norm_key = validate_blob_key(key)?;
        let full_key = match &self.cfg.key_prefix {
            Some(prefix) => {
                let norm_prefix = validate_blob_key(prefix)?;
                format!("{norm_prefix}/{norm_key}")
            }
            None => norm_key,
        };
        let encoded_key = aws_uri_encode(&full_key, false);
        if self.cfg.path_style {
            let encoded_bucket = aws_uri_encode(self.cfg.bucket.trim(), true);
            let canonical_uri = if self.base_path.is_empty() {
                format!("/{encoded_bucket}/{encoded_key}")
            } else {
                format!("{}/{encoded_bucket}/{encoded_key}", self.base_path)
            };
            let url = format!("{}://{}{}", self.scheme, self.base_host, canonical_uri);
            Ok((url, self.base_host.clone(), canonical_uri))
        } else {
            let host = format!("{}.{}", self.cfg.bucket.trim(), self.base_host);
            let canonical_uri = if self.base_path.is_empty() {
                format!("/{encoded_key}")
            } else {
                format!("{}/{encoded_key}", self.base_path)
            };
            let url = format!("{}://{}{}", self.scheme, host, canonical_uri);
            Ok((url, host, canonical_uri))
        }
    }

    async fn send_signed(
        &self,
        method: Method,
        key: &str,
        body: Option<&[u8]>,
        extra_headers: &[(&str, &str)],
    ) -> Result<reqwest::Response, StorageError> {
        let (url, host, canonical_uri) = self.resolve_object_target(key)?;
        let payload_sha256 = match body {
            Some(bytes) if !bytes.is_empty() => sha256_hex(bytes),
            _ => EMPTY_PAYLOAD_SHA256.to_string(),
        };
        let attempts_cap = self.cfg.max_attempts.clamp(1, 3) as u64;
        let extra_vec: Vec<(String, String)> = extra_headers
            .iter()
            .map(|(k, v)| (k.to_ascii_lowercase(), (*v).to_string()))
            .collect();

        struct S3RetryPort<'a> {
            store: &'a S3CompatibleBlobStore,
            method: Method,
            url: String,
            host: String,
            canonical_uri: String,
            payload_sha256: String,
            body: Option<&'a [u8]>,
            extra_headers: Vec<(String, String)>,
            attempts_cap: u64,
            permit: AsyncMutex<Option<OwnedSemaphorePermit>>,
            response: AsyncMutex<Option<reqwest::Response>>,
            last_err: AsyncMutex<String>,
        }

        impl OutboundHttpRetryAsyncPort for S3RetryPort<'_> {
            async fn execute<'a>(
                &'a self,
                effect: Effect,
                state: &'a OutboundHttpRetry,
            ) -> EffectOutcome {
                match effect {
                    Effect::AcquirePermit => {
                        match Arc::clone(&self.store.semaphore).acquire_owned().await {
                            Ok(permit) => {
                                *self.permit.lock().await = Some(permit);
                                EffectOutcome::AcquirePermitOk(true)
                            }
                            Err(_) => EffectOutcome::Rejected,
                        }
                    }
                    Effect::SendHttpAttempt => {
                        let attempt_num = state.attempts_made + 1;
                        let now_secs = SystemTime::now()
                            .duration_since(UNIX_EPOCH)
                            .map(|d| d.as_secs())
                            .unwrap_or(0);
                        let (amz_date, date_stamp) = format_amz_datetime(now_secs);
                        let mut extra = BTreeMap::new();
                        for (k, v) in &self.extra_headers {
                            extra.insert(k.clone(), v.clone());
                        }
                        let signed = sign_aws_sigv4(
                            self.method.as_str(),
                            &self.host,
                            &self.canonical_uri,
                            "",
                            &extra,
                            &self.payload_sha256,
                            &self.store.cfg.region,
                            "s3",
                            &self.store.cfg.access_key_id,
                            &self.store.cfg.secret_access_key,
                            self.store.cfg.session_token.as_deref(),
                            &amz_date,
                            &date_stamp,
                        );

                        let mut req = self.store.client.request(self.method.clone(), &self.url);
                        for (k, v) in &signed {
                            req = req.header(k.as_str(), v.as_str());
                        }
                        if let Some(bytes) = self.body {
                            req = req.body(bytes.to_vec());
                        }

                        match req.send().await {
                            Ok(resp) => {
                                let status = resp.status();
                                if (status.as_u16() == 429 || status.is_server_error())
                                    && attempt_num < self.attempts_cap
                                {
                                    *self.last_err.lock().await =
                                        format!("S3 HTTP {status} on attempt {attempt_num}");
                                    EffectOutcome::SendHttpAttemptOk(AttemptVerdict::RespRetryable)
                                } else {
                                    *self.response.lock().await = Some(resp);
                                    EffectOutcome::SendHttpAttemptOk(AttemptVerdict::RespOk)
                                }
                            }
                            Err(err) => {
                                *self.last_err.lock().await =
                                    format!("S3 transport error on attempt {attempt_num}: {err}");
                                EffectOutcome::Ambiguous
                            }
                        }
                    }
                    Effect::WaitRetryBackoff => {
                        if state.attempts_made >= self.attempts_cap {
                            return EffectOutcome::WaitRetryBackoffOk(
                                BackoffVerdict::BudgetExhausted,
                            );
                        }
                        tokio::time::sleep(Duration::from_millis(50 * state.attempts_made)).await;
                        EffectOutcome::WaitRetryBackoffOk(BackoffVerdict::RetryNow)
                    }
                    Effect::ReleasePermit => {
                        *self.permit.lock().await = None;
                        EffectOutcome::ReleasePermitOk(true)
                    }
                }
            }
        }

        let port = S3RetryPort {
            store: self,
            method,
            url,
            host,
            canonical_uri,
            payload_sha256,
            body,
            extra_headers: extra_vec,
            attempts_cap,
            permit: AsyncMutex::new(None),
            response: AsyncMutex::new(None),
            last_err: AsyncMutex::new(String::new()),
        };

        let mut machine = ohr::Machine::new();
        let _ = drive_tokio(
            &mut machine,
            Input::StartStartIdempotent,
            &port,
            4,
            OnViolation::FailFast,
        )
        .await;

        while machine.state.terminal_rank == 0 {
            let next_input = match machine.state.phase {
                RetryPhase::PermitHeld => Input::StartSendAttempt,
                RetryPhase::BackingOff => Input::StartBackoffForRetry,
                RetryPhase::ReleasingPermit => Input::StartFinishReleasePermit,
                _ => break,
            };
            let _ = drive_tokio(&mut machine, next_input, &port, 4, OnViolation::FailFast).await;
        }

        // Defense-in-depth: permit is guaranteed released by INV_OHR_PERMIT_CONSERVATION
        debug_assert!(!machine.state.permit_held);
        *port.permit.lock().await = None;

        if machine.state.phase == RetryPhase::Succeeded
            && let Some(resp) = port.response.lock().await.take()
        {
            return Ok(resp);
        }
        let err_msg = port.last_err.lock().await.clone();
        Err(StorageError::Backend(if err_msg.is_empty() {
            format!("S3 request failed in phase {:?}", machine.state.phase)
        } else {
            err_msg
        }))
    }
}

#[async_trait]
impl BlobStorePort for S3CompatibleBlobStore {
    async fn put_blob(
        &self,
        key: &str,
        bytes: Vec<u8>,
        sha256: &str,
    ) -> Result<BlobMeta, StorageError> {
        let norm = validate_blob_key(key)?;
        let size_bytes = bytes.len() as u64;
        let resp = self
            .send_signed(
                Method::PUT,
                &norm,
                Some(&bytes),
                &[("content-type", "application/octet-stream")],
            )
            .await?;
        if !resp.status().is_success() {
            let status = resp.status();
            let text = resp.text().await.unwrap_or_default();
            return Err(StorageError::Backend(format!(
                "S3 PUT `{norm}` failed with HTTP {status}: {text}"
            )));
        }
        Ok(BlobMeta {
            key: norm,
            sha256: sha256.to_string(),
            size_bytes,
        })
    }

    async fn get_blob(&self, key: &str) -> Result<Option<Vec<u8>>, StorageError> {
        let norm = validate_blob_key(key)?;
        let resp = self.send_signed(Method::GET, &norm, None, &[]).await?;
        if resp.status().as_u16() == 404 {
            return Ok(None);
        }
        if !resp.status().is_success() {
            let status = resp.status();
            let text = resp.text().await.unwrap_or_default();
            return Err(StorageError::Backend(format!(
                "S3 GET `{norm}` failed with HTTP {status}: {text}"
            )));
        }
        let data = resp
            .bytes()
            .await
            .map_err(|e| StorageError::Backend(format!("S3 GET body read failed: {e}")))?;
        Ok(Some(data.to_vec()))
    }

    async fn get_blob_range(
        &self,
        key: &str,
        offset: u64,
        length: u64,
    ) -> Result<Option<Vec<u8>>, StorageError> {
        let norm = validate_blob_key(key)?;
        if length == 0 {
            return Ok(Some(Vec::new()));
        }
        let end = offset
            .checked_add(length)
            .and_then(|v| v.checked_sub(1))
            .ok_or_else(|| StorageError::Backend("S3 Range end overflow".into()))?;
        let range_header = format!("bytes={offset}-{end}");
        let resp = self
            .send_signed(Method::GET, &norm, None, &[("range", &range_header)])
            .await?;
        let status = resp.status();
        if status.as_u16() == 404 {
            return Ok(None);
        }
        if status.as_u16() != 206 && !status.is_success() {
            let text = resp.text().await.unwrap_or_default();
            return Err(StorageError::Backend(format!(
                "S3 Range GET `{norm}` ({range_header}) failed with HTTP {status}: {text}"
            )));
        }
        let data = resp
            .bytes()
            .await
            .map_err(|e| StorageError::Backend(format!("S3 Range GET body read failed: {e}")))?;
        if status.as_u16() == 206 {
            Ok(Some(data.to_vec()))
        } else {
            // Fallback when a proxy/origin ignores Range and returns full 200 OK body
            slice_blob_range(&data, offset, length).map(Some)
        }
    }

    async fn head_blob(&self, key: &str) -> Result<Option<BlobMeta>, StorageError> {
        let norm = validate_blob_key(key)?;
        let resp = self.send_signed(Method::HEAD, &norm, None, &[]).await?;
        if resp.status().as_u16() == 404 {
            return Ok(None);
        }
        if !resp.status().is_success() {
            return Err(StorageError::Backend(format!(
                "S3 HEAD `{norm}` failed with HTTP {}",
                resp.status()
            )));
        }
        let size_bytes = resp
            .headers()
            .get(reqwest::header::CONTENT_LENGTH)
            .and_then(|v| v.to_str().ok())
            .and_then(|s| s.parse::<u64>().ok())
            .unwrap_or(0);
        let etag = resp
            .headers()
            .get(reqwest::header::ETAG)
            .and_then(|v| v.to_str().ok())
            .map(|s| s.trim_matches('"').to_string())
            .unwrap_or_default();
        Ok(Some(BlobMeta {
            key: norm,
            sha256: etag,
            size_bytes,
        }))
    }

    async fn delete_blob(&self, key: &str) -> Result<bool, StorageError> {
        let norm = validate_blob_key(key)?;
        let resp = self.send_signed(Method::DELETE, &norm, None, &[]).await?;
        if resp.status().as_u16() == 404 {
            return Ok(false);
        }
        if !resp.status().is_success() {
            let status = resp.status();
            let text = resp.text().await.unwrap_or_default();
            return Err(StorageError::Backend(format!(
                "S3 DELETE `{norm}` failed with HTTP {status}: {text}"
            )));
        }
        Ok(true)
    }
}

/// Pure RFC 2104 HMAC-SHA256 using `sha2::Sha256` (zero extra crate dependencies).
pub fn hmac_sha256(key: &[u8], data: &[u8]) -> [u8; 32] {
    const BLOCK_LEN: usize = 64;
    let mut key_block = [0u8; BLOCK_LEN];
    if key.len() > BLOCK_LEN {
        let digest = Sha256::digest(key);
        key_block[..32].copy_from_slice(&digest);
    } else {
        key_block[..key.len()].copy_from_slice(key);
    }
    let mut ipad = [0x36u8; BLOCK_LEN];
    let mut opad = [0x5cu8; BLOCK_LEN];
    for i in 0..BLOCK_LEN {
        ipad[i] ^= key_block[i];
        opad[i] ^= key_block[i];
    }
    let mut inner = Sha256::new();
    inner.update(ipad);
    inner.update(data);
    let inner_hash = inner.finalize();

    let mut outer = Sha256::new();
    outer.update(opad);
    outer.update(inner_hash);
    let out = outer.finalize();
    let mut arr = [0u8; 32];
    arr.copy_from_slice(&out);
    arr
}

pub fn sha256_hex(bytes: &[u8]) -> String {
    hex::encode(Sha256::digest(bytes))
}

/// Strict RFC 3986 AWS URI percent-encoder.
pub fn aws_uri_encode(input: &str, encode_slash: bool) -> String {
    let mut out = String::with_capacity(input.len());
    for b in input.bytes() {
        let unreserved = b.is_ascii_alphanumeric()
            || matches!(b, b'-' | b'_' | b'.' | b'~')
            || (!encode_slash && b == b'/');
        if unreserved {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

/// Pure UTC calendar conversion (`YYYYMMDDTHHMMSSZ`, `YYYYMMDD`) via Hinnant civil-from-days.
pub fn format_amz_datetime(unix_secs: u64) -> (String, String) {
    let days = (unix_secs / 86_400) as i64;
    let secs_of_day = unix_secs % 86_400;
    let hour = secs_of_day / 3600;
    let minute = (secs_of_day % 3600) / 60;
    let second = secs_of_day % 60;

    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = (yoe as i64) + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = y + if m <= 2 { 1 } else { 0 };

    let date_stamp = format!("{year:04}{m:02}{d:02}");
    let amz_date = format!("{date_stamp}T{hour:02}{minute:02}{second:02}Z");
    (amz_date, date_stamp)
}

/// Deterministic AWS Signature V4 (`AWS4-HMAC-SHA256`) header signer.
#[allow(clippy::too_many_arguments)]
pub fn sign_aws_sigv4(
    method: &str,
    host: &str,
    canonical_uri: &str,
    canonical_query: &str,
    extra_headers: &BTreeMap<String, String>,
    payload_sha256: &str,
    region: &str,
    service: &str,
    access_key_id: &str,
    secret_access_key: &str,
    session_token: Option<&str>,
    amz_date: &str,
    date_stamp: &str,
) -> BTreeMap<String, String> {
    let mut headers: BTreeMap<String, String> = BTreeMap::new();
    headers.insert("host".to_string(), host.trim().to_string());
    headers.insert("x-amz-content-sha256".to_string(), payload_sha256.to_string());
    headers.insert("x-amz-date".to_string(), amz_date.to_string());
    if let Some(tok) = session_token {
        headers.insert("x-amz-security-token".to_string(), tok.trim().to_string());
    }
    for (k, v) in extra_headers {
        headers.insert(k.to_ascii_lowercase(), v.trim().to_string());
    }

    let mut canonical_headers = String::new();
    let mut signed_headers_vec = Vec::with_capacity(headers.len());
    for (k, v) in &headers {
        canonical_headers.push_str(k);
        canonical_headers.push(':');
        canonical_headers.push_str(v);
        canonical_headers.push('\n');
        signed_headers_vec.push(k.as_str());
    }
    let signed_headers = signed_headers_vec.join(";");

    let canonical_request = format!(
        "{method}\n{canonical_uri}\n{canonical_query}\n{canonical_headers}\n{signed_headers}\n{payload_sha256}"
    );
    let credential_scope = format!("{date_stamp}/{region}/{service}/aws4_request");
    let string_to_sign = format!(
        "AWS4-HMAC-SHA256\n{amz_date}\n{credential_scope}\n{}",
        sha256_hex(canonical_request.as_bytes())
    );

    let k_date = hmac_sha256(format!("AWS4{secret_access_key}").as_bytes(), date_stamp.as_bytes());
    let k_region = hmac_sha256(&k_date, region.as_bytes());
    let k_service = hmac_sha256(&k_region, service.as_bytes());
    let k_signing = hmac_sha256(&k_service, b"aws4_request");
    let signature = hex::encode(hmac_sha256(&k_signing, string_to_sign.as_bytes()));

    let authorization = format!(
        "AWS4-HMAC-SHA256 Credential={access_key_id}/{credential_scope},SignedHeaders={signed_headers},Signature={signature}"
    );

    // Return headers to attach on HTTP request (omit `host` since reqwest sets it from URL)
    let mut out = headers;
    out.remove("host");
    out.insert("authorization".to_string(), authorization);
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::RwLock;

    use axum::Router;
    use axum::body::Bytes;
    use axum::extract::{Path as AxumPath, State};
    use axum::http::{HeaderMap, StatusCode};
    use axum::routing::get;

    #[test]
    fn aws_sigv4_matches_official_s3_get_object_reference_vector() {
        // Official AWS S3 SigV4 documentation Example 1: GET Object (`test.txt`)
        let mut extra = BTreeMap::new();
        extra.insert("range".to_string(), "bytes=0-9".to_string());
        let signed = sign_aws_sigv4(
            "GET",
            "examplebucket.s3.amazonaws.com",
            "/test.txt",
            "",
            &extra,
            EMPTY_PAYLOAD_SHA256,
            "us-east-1",
            "s3",
            "AKIAIOSFODNN7EXAMPLE",
            "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
            None,
            "20130524T000000Z",
            "20130524",
        );
        let auth = signed.get("authorization").expect("authorization header");
        assert_eq!(
            auth,
            "AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request,SignedHeaders=host;range;x-amz-content-sha256;x-amz-date,Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41"
        );
        assert_eq!(
            format_amz_datetime(1_369_353_600),
            ("20130524T000000Z".to_string(), "20130524".to_string())
        );
    }

    #[tokio::test]
    async fn s3_compatible_blob_store_roundtrips_and_retries_against_live_mock_s3() {
        #[derive(Default)]
        struct MockS3 {
            objects: RwLock<BTreeMap<String, Vec<u8>>>,
            fail_first_put: std::sync::atomic::AtomicBool,
            seen_auth_headers: RwLock<Vec<String>>,
        }

        let state = Arc::new(MockS3 {
            objects: RwLock::new(BTreeMap::new()),
            fail_first_put: std::sync::atomic::AtomicBool::new(true),
            seen_auth_headers: RwLock::new(Vec::new()),
        });

        let app = Router::new()
            .route(
                "/{bucket}/{*key}",
                get(
                    |State(st): State<Arc<MockS3>>,
                     AxumPath((bucket, key)): AxumPath<(String, String)>,
                     headers: HeaderMap| async move {
                        if let Some(a) = headers.get("authorization").and_then(|v| v.to_str().ok()) {
                            st.seen_auth_headers.write().unwrap().push(a.to_string());
                        }
                        let full = format!("{bucket}/{key}");
                        match st.objects.read().unwrap().get(&full) {
                            Some(bytes) => {
                                if let Some(range) = headers
                                    .get("range")
                                    .and_then(|v| v.to_str().ok())
                                    .and_then(|s| s.strip_prefix("bytes="))
                                    && let Some((a, b)) = range.split_once('-')
                                    && let (Ok(start), Ok(end)) =
                                        (a.parse::<usize>(), b.parse::<usize>())
                                    && end < bytes.len()
                                    && start <= end
                                {
                                    return (
                                        StatusCode::PARTIAL_CONTENT,
                                        bytes[start..=end].to_vec(),
                                    );
                                }
                                (StatusCode::OK, bytes.clone())
                            }
                            None => (StatusCode::NOT_FOUND, Vec::new()),
                        }
                    },
                )
                .put(
                    |State(st): State<Arc<MockS3>>,
                     AxumPath((bucket, key)): AxumPath<(String, String)>,
                     headers: HeaderMap,
                     body: Bytes| async move {
                        if let Some(a) = headers.get("authorization").and_then(|v| v.to_str().ok()) {
                            st.seen_auth_headers.write().unwrap().push(a.to_string());
                        }
                        if st
                            .fail_first_put
                            .swap(false, std::sync::atomic::Ordering::SeqCst)
                        {
                            return StatusCode::SERVICE_UNAVAILABLE;
                        }
                        st.objects
                            .write()
                            .unwrap()
                            .insert(format!("{bucket}/{key}"), body.to_vec());
                        StatusCode::OK
                    },
                )
                .head(
                    |State(st): State<Arc<MockS3>>,
                     AxumPath((bucket, key)): AxumPath<(String, String)>| async move {
                        let full = format!("{bucket}/{key}");
                        match st.objects.read().unwrap().get(&full) {
                            Some(bytes) => (
                                StatusCode::OK,
                                [
                                    ("content-length", bytes.len().to_string()),
                                    ("etag", format!("\"{}\"", sha256_hex(bytes))),
                                ],
                            ),
                            None => (
                                StatusCode::NOT_FOUND,
                                [
                                    ("content-length", "0".to_string()),
                                    ("etag", String::new()),
                                ],
                            ),
                        }
                    },
                )
                .delete(
                    |State(st): State<Arc<MockS3>>,
                     AxumPath((bucket, key)): AxumPath<(String, String)>| async move {
                        let full = format!("{bucket}/{key}");
                        if st.objects.write().unwrap().remove(&full).is_some() {
                            StatusCode::NO_CONTENT
                        } else {
                            StatusCode::NOT_FOUND
                        }
                    },
                ),
            )
            .with_state(state.clone());

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let srv = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        let store = S3CompatibleBlobStore::new(S3BlobStoreConfig {
            endpoint: format!("http://{addr}"),
            bucket: "openma-cold".to_string(),
            region: "auto".to_string(),
            access_key_id: "r2_test_key".to_string(),
            secret_access_key: "r2_test_secret".to_string(),
            session_token: None,
            key_prefix: Some("prod".to_string()),
            path_style: true,
            request_timeout: Duration::from_secs(5),
            max_attempts: 3,
        })
        .unwrap();

        // Missing object returns Ok(None)
        assert_eq!(store.get_blob("events/ws/s/main/missing.jsonl").await.unwrap(), None);

        // PUT retries transient 503 and succeeds cleanly
        let meta = store
            .put_blob("events/ws/s/main/seg-1-4.jsonl", b"{\"seq\":1}\n".to_vec(), "fnv_1")
            .await
            .unwrap();
        assert_eq!(meta.size_bytes, 10);

        // GET, Range GET & HEAD roundtrip
        let fetched = store
            .get_blob("events/ws/s/main/seg-1-4.jsonl")
            .await
            .unwrap()
            .expect("object exists");
        assert_eq!(fetched, b"{\"seq\":1}\n");

        let partial = store
            .get_blob_range("events/ws/s/main/seg-1-4.jsonl", 2, 5)
            .await
            .unwrap()
            .expect("range exists");
        assert_eq!(partial, b"seq\":");

        let head = store
            .head_blob("events/ws/s/main/seg-1-4.jsonl")
            .await
            .unwrap()
            .expect("head exists");
        assert_eq!(head.size_bytes, 10);

        // Verify valid SigV4 Authorization headers were sent
        let auths = state.seen_auth_headers.read().unwrap().clone();
        assert!(!auths.is_empty());
        assert!(auths
            .iter()
            .all(|h| h.starts_with("AWS4-HMAC-SHA256 Credential=r2_test_key/") && h.contains("/auto/s3/aws4_request")));

        // DELETE returns true then false
        assert!(store.delete_blob("events/ws/s/main/seg-1-4.jsonl").await.unwrap());
        assert!(!store.delete_blob("events/ws/s/main/seg-1-4.jsonl").await.unwrap());
        assert_eq!(
            store.semaphore.available_permits(),
            16,
            "INV_OHR_PERMIT_CONSERVATION: all S3 concurrency permits must be released"
        );

        srv.abort();
    }

    #[tokio::test]
    async fn outbound_http_retry_ilvm_blocks_non_idempotent_replay_and_releases_semaphore_permits() {
        use std::sync::atomic::{AtomicUsize, Ordering};

        struct ScriptedRetryPort {
            ambiguous_send: bool,
            sends: AtomicUsize,
            permits_acquired: AtomicUsize,
            permits_released: AtomicUsize,
        }

        impl OutboundHttpRetryAsyncPort for ScriptedRetryPort {
            async fn execute<'a>(
                &'a self,
                effect: Effect,
                _state: &'a OutboundHttpRetry,
            ) -> EffectOutcome {
                match effect {
                    Effect::AcquirePermit => {
                        self.permits_acquired.fetch_add(1, Ordering::SeqCst);
                        EffectOutcome::AcquirePermitOk(true)
                    }
                    Effect::SendHttpAttempt => {
                        let n = self.sends.fetch_add(1, Ordering::SeqCst);
                        if self.ambiguous_send {
                            EffectOutcome::Ambiguous
                        } else if n < 2 {
                            EffectOutcome::SendHttpAttemptOk(AttemptVerdict::RespRetryable)
                        } else {
                            EffectOutcome::SendHttpAttemptOk(AttemptVerdict::RespOk)
                        }
                    }
                    Effect::WaitRetryBackoff => {
                        EffectOutcome::WaitRetryBackoffOk(BackoffVerdict::RetryNow)
                    }
                    Effect::ReleasePermit => {
                        self.permits_released.fetch_add(1, Ordering::SeqCst);
                        EffectOutcome::ReleasePermitOk(true)
                    }
                }
            }
        }

        // 1. NonIdempotent Ambiguous fails closed after EXACTLY 1 send, never BackingOff, permit released!
        let non_idem_port = ScriptedRetryPort {
            ambiguous_send: true,
            sends: AtomicUsize::new(0),
            permits_acquired: AtomicUsize::new(0),
            permits_released: AtomicUsize::new(0),
        };
        let mut m = ohr::Machine::new();
        drive_tokio(&mut m, Input::StartStartNonIdempotent, &non_idem_port, 4, OnViolation::FailFast)
            .await
            .unwrap();
        let _ = drive_tokio(&mut m, Input::StartSendAttempt, &non_idem_port, 4, OnViolation::FailFast)
            .await
            .unwrap();
        assert_eq!(m.state.phase, RetryPhase::ReleasingPermit);
        assert!(m.state.ambiguous_outcome);
        assert_eq!(m.state.attempts_made, 1);
        // Structurally impossible to retry or send a 2nd attempt on NonIdempotent!
        assert!(
            drive_tokio(&mut m, Input::StartBackoffForRetry, &non_idem_port, 4, OnViolation::FailFast)
                .await
                .is_err()
        );
        assert!(
            drive_tokio(&mut m, Input::StartSendAttempt, &non_idem_port, 4, OnViolation::FailFast)
                .await
                .is_err()
        );
        drive_tokio(&mut m, Input::StartFinishReleasePermit, &non_idem_port, 4, OnViolation::FailFast)
            .await
            .unwrap();
        assert_eq!(m.state.phase, RetryPhase::FailedAmbiguous);
        assert!(!m.state.permit_held);
        assert_eq!(m.state.terminal_rank, 1);
        assert_eq!(non_idem_port.sends.load(Ordering::SeqCst), 1);
        assert_eq!(non_idem_port.permits_acquired.load(Ordering::SeqCst), 1);
        assert_eq!(non_idem_port.permits_released.load(Ordering::SeqCst), 1);

        // 2. SafeIdempotent retries transient 5xx cleanly up to 3 attempts and releases permit!
        let idem_port = ScriptedRetryPort {
            ambiguous_send: false,
            sends: AtomicUsize::new(0),
            permits_acquired: AtomicUsize::new(0),
            permits_released: AtomicUsize::new(0),
        };
        let mut m2 = ohr::Machine::new();
        drive_tokio(&mut m2, Input::StartStartIdempotent, &idem_port, 4, OnViolation::FailFast)
            .await
            .unwrap();
        while m2.state.terminal_rank == 0 {
            let inp = match m2.state.phase {
                RetryPhase::PermitHeld => Input::StartSendAttempt,
                RetryPhase::BackingOff => Input::StartBackoffForRetry,
                RetryPhase::ReleasingPermit => Input::StartFinishReleasePermit,
                _ => break,
            };
            drive_tokio(&mut m2, inp, &idem_port, 4, OnViolation::FailFast)
                .await
                .unwrap();
        }
        assert_eq!(m2.state.phase, RetryPhase::Succeeded);
        assert_eq!(m2.state.attempts_made, 3);
        assert!(!m2.state.permit_held);
        assert_eq!(idem_port.sends.load(Ordering::SeqCst), 3);
        assert_eq!(idem_port.permits_acquired.load(Ordering::SeqCst), 1);
        assert_eq!(idem_port.permits_released.load(Ordering::SeqCst), 1);
    }
}
