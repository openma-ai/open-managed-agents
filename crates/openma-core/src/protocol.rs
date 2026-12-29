//! External CMA v2 wire DTOs and gap-free cursor codecs.
//!
//! Cursor iron rules:
//! - Physical surrogate `pk` NEVER appears in any wire cursor or ordering rule.
//! - Single-thread cursor uses contiguous `thread_seq`.
//! - Cross-thread session delta cursor uses per-thread watermark vector `{ [thread_id]: thread_seq }`.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

/// Per-thread watermark vector `{ thread_id -> last_seen_thread_seq }` immune to
/// PostgreSQL/MySQL non-transactional auto-increment out-of-order commit visibility holes.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct SessionWatermarkVector {
    pub threads: BTreeMap<String, u64>,
}

impl SessionWatermarkVector {
    pub const OPAQUE_PAGE_PREFIX: &'static str = "oma_p1_";

    pub fn advance(&mut self, thread_id: impl Into<String>, thread_seq: u64) -> Result<(), &'static str> {
        let key = thread_id.into();
        if let Some(&prev) = self.threads.get(&key)
            && thread_seq < prev
        {
            return Err("watermark regression rejected");
        }
        self.threads.insert(key, thread_seq);
        Ok(())
    }

    pub fn seq_for(&self, thread_id: &str) -> u64 {
        self.threads.get(thread_id).copied().unwrap_or(0)
    }

    /// Encodes the per-thread watermark vector into a CMA-compatible opaque `page` / `next_page`
    /// cursor token (`oma_p1_<base64url-unpadded(canonical_json)>`), hiding internal multi-thread
    /// watermarks behind an opaque wire token without leaking physical `pk`.
    pub fn encode_opaque_page(&self) -> String {
        let payload = serde_json::json!({ "v": 1, "t": self.threads }).to_string();
        let mut out = String::with_capacity(Self::OPAQUE_PAGE_PREFIX.len() + (payload.len() * 4).div_ceil(3));
        out.push_str(Self::OPAQUE_PAGE_PREFIX);
        encode_base64url_unpadded(payload.as_bytes(), &mut out);
        out
    }

    /// Decodes a CMA-compatible opaque `page` cursor token back into a `SessionWatermarkVector`.
    pub fn decode_opaque_page(token: &str) -> Result<Self, &'static str> {
        let encoded = token
            .trim()
            .strip_prefix(Self::OPAQUE_PAGE_PREFIX)
            .ok_or("invalid opaque page cursor prefix")?;
        let raw = decode_base64url_unpadded(encoded)?;
        #[derive(Deserialize)]
        struct OpaquePagePayload {
            v: u8,
            t: BTreeMap<String, u64>,
        }
        let parsed: OpaquePagePayload =
            serde_json::from_slice(&raw).map_err(|_| "invalid opaque page cursor payload")?;
        if parsed.v != 1 {
            return Err("unsupported opaque page cursor version");
        }
        Ok(Self { threads: parsed.t })
    }
}

const B64URL_ALPHABET: &[u8; 64] =
    b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

fn encode_base64url_unpadded(input: &[u8], out: &mut String) {
    let mut i = 0;
    while i + 3 <= input.len() {
        let n = ((input[i] as u32) << 16) | ((input[i + 1] as u32) << 8) | (input[i + 2] as u32);
        out.push(B64URL_ALPHABET[((n >> 18) & 0x3f) as usize] as char);
        out.push(B64URL_ALPHABET[((n >> 12) & 0x3f) as usize] as char);
        out.push(B64URL_ALPHABET[((n >> 6) & 0x3f) as usize] as char);
        out.push(B64URL_ALPHABET[(n & 0x3f) as usize] as char);
        i += 3;
    }
    match input.len() - i {
        1 => {
            let n = (input[i] as u32) << 16;
            out.push(B64URL_ALPHABET[((n >> 18) & 0x3f) as usize] as char);
            out.push(B64URL_ALPHABET[((n >> 12) & 0x3f) as usize] as char);
        }
        2 => {
            let n = ((input[i] as u32) << 16) | ((input[i + 1] as u32) << 8);
            out.push(B64URL_ALPHABET[((n >> 18) & 0x3f) as usize] as char);
            out.push(B64URL_ALPHABET[((n >> 12) & 0x3f) as usize] as char);
            out.push(B64URL_ALPHABET[((n >> 6) & 0x3f) as usize] as char);
        }
        _ => {}
    }
}

fn decode_b64url_byte(b: u8) -> Result<u8, &'static str> {
    match b {
        b'A'..=b'Z' => Ok(b - b'A'),
        b'a'..=b'z' => Ok(b - b'a' + 26),
        b'0'..=b'9' => Ok(b - b'0' + 52),
        b'-' => Ok(62),
        b'_' => Ok(63),
        _ => Err("invalid base64url character in page cursor"),
    }
}

fn decode_base64url_unpadded(input: &str) -> Result<Vec<u8>, &'static str> {
    let bytes = input.as_bytes();
    if bytes.len() % 4 == 1 {
        return Err("invalid base64url length in page cursor");
    }
    let mut out = Vec::with_capacity((bytes.len() * 3) / 4);
    let mut i = 0;
    while i + 4 <= bytes.len() {
        let a = decode_b64url_byte(bytes[i])? as u32;
        let b = decode_b64url_byte(bytes[i + 1])? as u32;
        let c = decode_b64url_byte(bytes[i + 2])? as u32;
        let d = decode_b64url_byte(bytes[i + 3])? as u32;
        let n = (a << 18) | (b << 12) | (c << 6) | d;
        out.push(((n >> 16) & 0xff) as u8);
        out.push(((n >> 8) & 0xff) as u8);
        out.push((n & 0xff) as u8);
        i += 4;
    }
    match bytes.len() - i {
        2 => {
            let a = decode_b64url_byte(bytes[i])? as u32;
            let b = decode_b64url_byte(bytes[i + 1])? as u32;
            let n = (a << 18) | (b << 12);
            out.push(((n >> 16) & 0xff) as u8);
        }
        3 => {
            let a = decode_b64url_byte(bytes[i])? as u32;
            let b = decode_b64url_byte(bytes[i + 1])? as u32;
            let c = decode_b64url_byte(bytes[i + 2])? as u32;
            let n = (a << 18) | (b << 12) | (c << 6);
            out.push(((n >> 16) & 0xff) as u8);
            out.push(((n >> 8) & 0xff) as u8);
        }
        _ => {}
    }
    Ok(out)
}

/// External event envelope stored in `session_events` and streamed over SSE.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SessionEventRecord {
    pub workspace_id: String,
    pub session_id: String,
    pub thread_id: String,
    pub thread_seq: u64,
    pub event_id: String,
    pub event_type: String,
    pub dedupe_key: Option<String>,
    pub payload: serde_json::Value,
    pub created_at_ms: i64,
}

/// Zero-JSON fixed-width scalar watermark head row for `session_threads`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SessionThreadHead {
    pub workspace_id: String,
    pub session_id: String,
    pub thread_id: String,
    pub applied_seq: u64,
    pub base_seq: u64,
    pub settled_seq: u64,
    pub calls_settled_seq: u64,
    pub last_input_seq: u64,
    pub consumed_input_seq: u64,
    pub outcome_seq: u64,
    pub outcome_iteration: u64,
    pub interrupt_seq: u64,
    pub active_turn_id: Option<String>,
    pub phase: String,
    pub ready_kind: String,
    pub wake_at_ms: Option<i64>,
    pub open_calls_count: u64,
    /// Monotonic cold-tiering watermark (`INV-S14`): events `<= archived_seq` are durably in OSS.
    #[serde(default)]
    pub archived_seq: u64,
    /// Immutable Zone-Map archive manifest key in `BlobStorePort` (NULL when `archived_seq == 0`).
    #[serde(default)]
    pub archive_manifest_key: Option<String>,
    pub updated_at_ms: i64,
}

impl SessionThreadHead {
    pub fn initial(
        workspace_id: impl Into<String>,
        session_id: impl Into<String>,
        thread_id: impl Into<String>,
        now_ms: i64,
    ) -> Self {
        Self {
            workspace_id: workspace_id.into(),
            session_id: session_id.into(),
            thread_id: thread_id.into(),
            applied_seq: 0,
            base_seq: 0,
            settled_seq: 0,
            calls_settled_seq: 0,
            last_input_seq: 0,
            consumed_input_seq: 0,
            outcome_seq: 0,
            outcome_iteration: 0,
            interrupt_seq: 0,
            active_turn_id: None,
            phase: "idle".to_string(),
            ready_kind: "none".to_string(),
            wake_at_ms: None,
            open_calls_count: 0,
            archived_seq: 0,
            archive_manifest_key: None,
            updated_at_ms: now_ms,
        }
    }

    pub fn has_unconsumed_input(&self) -> bool {
        self.last_input_seq > self.consumed_input_seq
    }

    /// Returns `true` when the thread was dormant-frozen past `base_seq` and needs lazy hydration
    /// from cold storage before reconstructing its full `(base_seq, applied_seq]` window.
    pub fn needs_lazy_hydration(&self) -> bool {
        self.archived_seq > self.base_seq
    }
}

/// 1:1 thread lease row in `session_thread_leases`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SessionThreadLease {
    pub workspace_id: String,
    pub session_id: String,
    pub thread_id: String,
    pub epoch: u64,
    pub owner_id: Option<String>,
    pub lease_expires_at_ms: i64,
    pub last_heartbeat_ms: i64,
}

/// Pure CMA v2 Agent record (`agents` + latest `agent_versions`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AgentRecord {
    pub workspace_id: String,
    pub agent_id: String,
    pub name: String,
    pub version: u64,
    pub provider: String,
    pub model: String,
    pub harness: String,
    pub spec: serde_json::Value,
    #[serde(default)]
    pub archived_at_ms: Option<i64>,
    pub created_at_ms: i64,
    pub updated_at_ms: i64,
}

/// Immutable agent version snapshot row (`agent_versions`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AgentVersionRecord {
    pub workspace_id: String,
    pub agent_id: String,
    pub version: u64,
    pub provider: String,
    pub model: String,
    pub harness: String,
    pub spec: serde_json::Value,
    pub created_at_ms: i64,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct UpdateAgentRequest {
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub provider: Option<String>,
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default)]
    pub harness: Option<String>,
    #[serde(default)]
    pub spec: Option<serde_json::Value>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct UpdateSessionRequest {
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub metadata: Option<serde_json::Value>,
    #[serde(default)]
    pub config: Option<serde_json::Value>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SessionResourceRecord {
    pub id: String,
    #[serde(rename = "type")]
    pub resource_type: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub file_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub checkout: Option<serde_json::Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mount_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub memory_store_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub access: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub instructions: Option<String>,
    pub created_at_ms: i64,
    pub updated_at_ms: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CreateSessionResourceRequest {
    #[serde(default)]
    pub id: Option<String>,
    #[serde(rename = "type")]
    pub resource_type: String,
    #[serde(default)]
    pub file_id: Option<String>,
    #[serde(default)]
    pub url: Option<String>,
    #[serde(default)]
    pub checkout: Option<serde_json::Value>,
    #[serde(default)]
    pub mount_path: Option<String>,
    #[serde(default)]
    pub memory_store_id: Option<String>,
    #[serde(default)]
    pub access: Option<String>,
    #[serde(default)]
    pub instructions: Option<String>,
}

/// Pure CMA v2 Session record (`sessions`, read-only snapshot at runtime; NO `last_seq`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SessionRecord {
    pub workspace_id: String,
    pub session_id: String,
    pub agent_id: String,
    pub agent_version: u64,
    pub config: serde_json::Value,
    pub status: String,
    pub created_at_ms: i64,
    pub updated_at_ms: i64,
}

/// Generic outer Bond registration row (`bonds`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct BondRecord {
    pub workspace_id: String,
    pub bond_id: String,
    pub kind: String,
    pub endpoint: String,
    pub config: serde_json::Value,
    pub status: String,
    pub created_at_ms: i64,
    pub updated_at_ms: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CreateAgentRequest {
    pub agent_id: Option<String>,
    pub name: String,
    #[serde(default)]
    pub provider: String,
    #[serde(default)]
    pub model: String,
    #[serde(default = "default_harness")]
    pub harness: String,
    #[serde(default)]
    pub spec: serde_json::Value,
}

fn default_harness() -> String {
    "default".to_string()
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CreateSessionRequest {
    pub session_id: Option<String>,
    pub agent_id: String,
    pub agent_version: Option<u64>,
    #[serde(default)]
    pub config: serde_json::Value,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CreateBondRequest {
    pub bond_id: Option<String>,
    pub kind: String,
    pub endpoint: String,
    #[serde(default)]
    pub config: serde_json::Value,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct IncomingEventDto {
    pub event_id: Option<String>,
    #[serde(rename = "type")]
    pub event_type: String,
    pub dedupe_key: Option<String>,
    #[serde(default)]
    pub payload: serde_json::Value,
    /// Official Anthropic Managed Agents top-level `content` field (`[{type:"text", text:"..."}]`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub content: Option<serde_json::Value>,
}

impl IncomingEventDto {
    /// Normalizes both OpenMA `payload` and official Anthropic CMA top-level `content` blocks
    /// into a single canonical event payload (extracting concatenated text for POMDP history).
    pub fn effective_payload(&self) -> serde_json::Value {
        let Some(content) = self.content.as_ref() else {
            return self.payload.clone();
        };
        let mut obj = match &self.payload {
            serde_json::Value::Object(map) => map.clone(),
            serde_json::Value::Null => serde_json::Map::new(),
            other => {
                let mut m = serde_json::Map::new();
                m.insert("value".to_string(), other.clone());
                m
            }
        };
        obj.entry("content".to_string())
            .or_insert_with(|| content.clone());
        if !obj.contains_key("text") {
            let extracted = match content {
                serde_json::Value::String(s) => Some(s.clone()),
                serde_json::Value::Array(items) => {
                    let parts: Vec<&str> = items
                        .iter()
                        .filter_map(|item| {
                            item.as_str()
                                .or_else(|| item.get("text").and_then(|v| v.as_str()))
                        })
                        .collect();
                    if parts.is_empty() {
                        None
                    } else {
                        Some(parts.join("\n"))
                    }
                }
                _ => None,
            };
            if let Some(text) = extracted {
                obj.insert("text".to_string(), serde_json::Value::String(text));
            }
        }
        serde_json::Value::Object(obj)
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AppendEventsRequest {
    #[serde(default = "default_thread_id")]
    pub thread_id: String,
    pub events: Vec<IncomingEventDto>,
}

fn default_thread_id() -> String {
    "main".to_string()
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AppendEventsResponse {
    pub head: SessionThreadHead,
    pub events: Vec<SessionEventRecord>,
}

/// Pure Kernel Table #7 (`vaults`): tenant-scoped secret container.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct VaultRecord {
    pub workspace_id: String,
    pub vault_id: String,
    pub name: String,
    pub created_at_ms: i64,
    pub updated_at_ms: i64,
}

/// Internal Pure Kernel Table #8 (`credentials`): stores ONLY DEK-wrapped AEAD ciphertext.
/// NEVER serialize `CredentialRecord` directly in external HTTP list/get API responses —
/// always project to `CredentialSummary` (`INV-SEC3`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CredentialRecord {
    pub workspace_id: String,
    pub vault_id: String,
    pub credential_id: String,
    pub kind: String,
    pub display_name: String,
    pub ciphertext: String,
    pub created_at_ms: i64,
    pub updated_at_ms: i64,
}

/// External wire-safe metadata projection for `credentials` — strictly omits `ciphertext` & secrets.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CredentialSummary {
    pub workspace_id: String,
    pub vault_id: String,
    pub credential_id: String,
    pub kind: String,
    pub display_name: String,
    pub created_at_ms: i64,
    pub updated_at_ms: i64,
}

impl From<CredentialRecord> for CredentialSummary {
    fn from(r: CredentialRecord) -> Self {
        Self {
            workspace_id: r.workspace_id,
            vault_id: r.vault_id,
            credential_id: r.credential_id,
            kind: r.kind,
            display_name: r.display_name,
            created_at_ms: r.created_at_ms,
            updated_at_ms: r.updated_at_ms,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CreateVaultRequest {
    pub vault_id: Option<String>,
    pub name: String,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct UpdateVaultRequest {
    #[serde(default)]
    pub name: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct UpdateMemoryStoreRequest {
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub description: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CreateEnvironmentRequest {
    #[serde(default)]
    pub environment_id: Option<String>,
    pub name: String,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default)]
    pub config: serde_json::Value,
    #[serde(default)]
    pub metadata: serde_json::Value,
    #[serde(default)]
    pub scope: Option<String>,
    #[serde(default)]
    pub prep_strategy: Option<crate::env_layers::EnvPrepStrategy>,
    #[serde(default)]
    pub _oma: Option<serde_json::Value>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct UpdateEnvironmentRequest {
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default)]
    pub config: Option<serde_json::Value>,
    #[serde(default)]
    pub metadata: Option<serde_json::Value>,
    #[serde(default)]
    pub scope: Option<String>,
    #[serde(default)]
    pub prep_strategy: Option<crate::env_layers::EnvPrepStrategy>,
    #[serde(default)]
    pub _oma: Option<serde_json::Value>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct UpsertCredentialRequest {
    pub credential_id: Option<String>,
    pub kind: String,
    pub display_name: String,
    /// Raw secret payload (sealed via AES-256-GCM DEK envelope before storage; never echoed back).
    pub secret: serde_json::Value,
}

// --- Pure Kernel Tables #9-#10 (`skills`, `skill_versions`) ---

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SkillRecord {
    pub workspace_id: String,
    pub skill_id: String,
    pub name: String,
    pub latest_version: u64,
    pub created_at_ms: i64,
    pub updated_at_ms: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SkillVersionRecord {
    pub workspace_id: String,
    pub skill_id: String,
    pub version: u64,
    pub blob_key: String,
    pub sha256: String,
    pub created_at_ms: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct UpsertSkillRequest {
    pub skill_id: Option<String>,
    pub name: String,
    /// Raw UTF-8 skill package/markdown content (hashed via SHA-256 into content-addressed blob).
    pub content: String,
}

// --- Pure Kernel Table #11 (`files`) ---

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FileRecord {
    pub workspace_id: String,
    pub file_id: String,
    pub filename: String,
    pub mime_type: String,
    pub size_bytes: u64,
    pub blob_key: String,
    pub sha256: String,
    pub created_at_ms: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CreateFileRequest {
    pub file_id: Option<String>,
    pub filename: String,
    #[serde(default = "default_mime_type")]
    pub mime_type: String,
    /// UTF-8 content or base64-encoded content when `encoding == "base64"`.
    pub content: String,
}

fn default_mime_type() -> String {
    "text/plain; charset=utf-8".to_string()
}

// --- Pure Kernel Tables #12-#14 (`memory_stores`, `memories`, `memory_versions`) ---

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MemoryStoreRecord {
    pub workspace_id: String,
    pub store_id: String,
    pub name: String,
    pub description: Option<String>,
    pub created_at_ms: i64,
    pub updated_at_ms: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CreateMemoryStoreRequest {
    pub store_id: Option<String>,
    pub name: String,
    #[serde(default)]
    pub description: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MemoryRecord {
    pub workspace_id: String,
    pub store_id: String,
    pub memory_id: String,
    pub path: String,
    pub content_sha256: String,
    pub size_bytes: u64,
    pub version: u64,
    pub updated_at_ms: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MemoryVersionRecord {
    pub workspace_id: String,
    pub store_id: String,
    pub memory_id: String,
    pub version_id: String,
    pub version: u64,
    pub content_sha256: Option<String>,
    pub inline_content: Option<String>,
    pub redacted_at_ms: Option<i64>,
    pub created_at_ms: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WriteMemoryRequest {
    pub path: String,
    pub content: String,
    /// Optimistic CAS concurrency guard (`None` / `Some(0)` creates new; `Some(v)` updates v -> v+1).
    #[serde(default)]
    pub expected_version: Option<u64>,
}

// --- Pure Kernel Table #16 (`usage_events`) ---

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct UsageEventRecord {
    pub workspace_id: String,
    pub usage_event_id: String,
    pub session_id: String,
    pub thread_id: String,
    pub provider: String,
    pub model: String,
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub cost_picodollars: u64,
    pub created_at_ms: i64,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct UsageTotals {
    pub events_count: u64,
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub cost_picodollars: u64,
}
