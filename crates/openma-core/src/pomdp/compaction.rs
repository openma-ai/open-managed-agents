//! Pure Sans-I/O Dual-Mode Belief Compaction Kernel (`Disabled` / `SyncOnly` / `HybridAsync`).
//!
//! Models Compaction as a cost-bounded POMDP belief-compression operator `K: h_{1:tau} -> b_hat`:
//! - **L0 Micro-Compaction**: zero-latency deterministic folding of oversized historical
//!   observations older than the recent tail (`keep_recent_events`), preserving exact FNV-128 digests.
//! - **L1 Async Background Pre-Compaction** (opt-in `CompactionMode::HybridAsync` only):
//!   precomputes a `CompactionDraft` pinned to `(from_base_seq, through_seq)` into `kv_entries`
//!   once active context crosses `soft_context_chars`, enabling 0ms atomic cutover on future turns.
//! - **L2 Sync Compaction** (`CompactionMode::SyncOnly` default, and emergency fallback for
//!   `HybridAsync`): runs inline ONLY when hitting `hard_context_chars`, explicit user compaction,
//!   or Value-of-Information prior-drift renewal (`should_renew_prior_window`).
//! - **Fail-Closed Cut-Boundary Invariant (`INV-S11`)**: `find_safe_compaction_cut_seq` strictly
//!   refuses to cut while `open_calls_count > 0` or `ambiguous_unreconciled == true`, and NEVER
//!   splits an action dispatch from its paired observation.
//!
//! 100% pure Rust (`#![forbid(unsafe_code)]`, deterministic ordered sets, zero I/O, `wasm32`-clean).

use std::collections::BTreeSet;

use serde::{Deserialize, Serialize};

use crate::protocol::SessionEventRecord;

pub const COMPACTION_DRAFT_KV_NAMESPACE: &str = "compaction_draft";

/// Configurable execution mode for horizon belief compaction.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CompactionMode {
    /// Completely disable automatic compaction.
    Disabled,
    /// Default: zero background tasks & zero wasted summary tokens; runs L0 micro-compaction +
    /// synchronous L2 compaction only at `hard_context_chars`, explicit `/compact`, or drift VoI.
    #[default]
    SyncOnly,
    /// Opt-in: precomputes background `CompactionDraft` into `kv_entries` at `soft_context_chars`
    /// for 0ms CAS cutover, with automatic `SyncOnly` emergency fallback at `hard_context_chars`.
    HybridAsync,
}

impl CompactionMode {
    pub fn parse_str(raw: &str) -> Option<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "disabled" | "off" | "none" => Some(Self::Disabled),
            "sync_only" | "sync" => Some(Self::SyncOnly),
            "hybrid_async" | "async" | "hybrid" => Some(Self::HybridAsync),
            _ => None,
        }
    }
}

/// Configurable thresholds and retention parameters for dual-mode compaction.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CompactionPolicy {
    pub mode: CompactionMode,
    /// Soft char threshold triggering background draft precomputation (only when `HybridAsync`).
    pub soft_context_chars: usize,
    /// Hard char threshold forcing immediate cutover (promotes ready draft or runs sync fallback).
    pub hard_context_chars: usize,
    /// Number of newest events retained verbatim after the cut point.
    pub keep_recent_events: usize,
    /// L0 micro-compaction threshold for older historical observation payloads.
    pub micro_compact_max_payload_chars: usize,
    /// TTL (ms) for precomputed `CompactionDraft` entries stored in `kv_entries`.
    pub draft_ttl_ms: i64,
    /// Optional VoI trigger: immediately renew compaction window when external tool schemas drift.
    /// Defaults to `false` to preserve Prompt Cache prefix freeze until normal compaction (`ADR 0091`).
    pub renew_on_mcp_drift: bool,
}

impl Default for CompactionPolicy {
    fn default() -> Self {
        Self {
            mode: CompactionMode::SyncOnly,
            soft_context_chars: 48_000,
            hard_context_chars: 96_000,
            keep_recent_events: 4,
            micro_compact_max_payload_chars: 4_000,
            draft_ttl_ms: 300_000,
            renew_on_mcp_drift: false,
        }
    }
}

impl CompactionPolicy {
    /// Resolves per-session compaction overrides (`session.config.compaction`) on top of host defaults.
    pub fn resolve_for_session(config: &serde_json::Value, base: &Self) -> Self {
        let mut out = base.clone();
        let Some(cfg) = config.get("compaction") else {
            return out;
        };
        if let Some(mode_str) = cfg.as_str() {
            if let Some(m) = CompactionMode::parse_str(mode_str) {
                out.mode = m;
            }
            return out;
        }
        if let Some(obj) = cfg.as_object() {
            if let Some(m) = obj
                .get("mode")
                .and_then(|v| v.as_str())
                .and_then(CompactionMode::parse_str)
            {
                out.mode = m;
            }
            if let Some(v) = obj.get("soft_context_chars").and_then(|v| v.as_u64()) {
                out.soft_context_chars = (v as usize).max(64);
            }
            if let Some(v) = obj.get("hard_context_chars").and_then(|v| v.as_u64()) {
                out.hard_context_chars = (v as usize).max(128);
            }
            if let Some(v) = obj.get("keep_recent_events").and_then(|v| v.as_u64()) {
                out.keep_recent_events = v as usize;
            }
            if let Some(v) = obj
                .get("micro_compact_max_payload_chars")
                .and_then(|v| v.as_u64())
            {
                out.micro_compact_max_payload_chars = (v as usize).max(128);
            }
            if let Some(v) = obj.get("draft_ttl_ms").and_then(|v| v.as_i64()) {
                out.draft_ttl_ms = v.max(1_000);
            }
            if let Some(v) = obj.get("renew_on_mcp_drift").and_then(|v| v.as_bool()) {
                out.renew_on_mcp_drift = v;
            }
        }
        out
    }
}

/// Default payload byte threshold above which a single event observation should be
/// offloaded via Claim-Check (`BlobRef`) to `BlobStorePort` before SQL persistence.
pub const EXTERNAL_PAYLOAD_THRESHOLD_BYTES: usize = 32_768;

/// Deterministic control-plane snapshot embedded inside `session.compaction` payloads.
///
/// Guarantees that when historical events `<= base_seq` are compacted or physically offloaded
/// to cold OSS/R2, `reconstruct_episode_with_checkpoint` restores exact cumulative budget
/// accounting and window metadata in O(1) with ZERO cold-storage reads.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct CompactionCheckpoint {
    pub cumulative_spent_steps: u64,
    pub cumulative_spent_cost_picodollars: u64,
    #[serde(default = "default_window_gen")]
    pub mcp_window_gen: u64,
    #[serde(default)]
    pub active_options: Vec<String>,
}

fn default_window_gen() -> u64 {
    1
}

/// Content-addressed Claim-Check pointer replacing oversized inline event payloads (`> 32 KiB`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct BlobRef {
    pub key: String,
    pub sha256: String,
    pub size_bytes: u64,
    pub preview: String,
}

/// Extracts the latest structured `CompactionCheckpoint` from durable `session.compaction` events.
pub fn extract_latest_compaction_checkpoint(
    events: &[SessionEventRecord],
) -> Option<CompactionCheckpoint> {
    events
        .iter()
        .rev()
        .find(|e| e.event_type == "session.compaction")
        .and_then(|e| e.payload.get("checkpoint"))
        .and_then(|v| serde_json::from_value::<CompactionCheckpoint>(v.clone()).ok())
}

/// Wraps a `BlobRef` into a compact Claim-Check JSON payload for `session_events.payload_json`.
pub fn make_blob_ref_payload(blob_ref: &BlobRef, extra_meta: serde_json::Value) -> serde_json::Value {
    let mut obj = match extra_meta {
        serde_json::Value::Object(m) => m,
        _ => serde_json::Map::new(),
    };
    obj.insert("externalized".to_string(), serde_json::Value::Bool(true));
    if let Ok(v) = serde_json::to_value(blob_ref) {
        obj.insert("blob_ref".to_string(), v);
    }
    serde_json::Value::Object(obj)
}

/// Extracts a Claim-Check `BlobRef` if an event payload was externalized to `BlobStorePort`.
pub fn extract_blob_ref(payload: &serde_json::Value) -> Option<BlobRef> {
    payload
        .get("blob_ref")
        .and_then(|v| serde_json::from_value::<BlobRef>(v.clone()).ok())
}

/// Epoch-pinned asynchronous compaction draft stored in `kv_entries` (`namespace = compaction_draft`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CompactionDraft {
    pub from_base_seq: u64,
    pub through_seq: u64,
    pub compacted_events: usize,
    pub summary: String,
    pub created_at_ms: i64,
}

/// Pure decision produced before inference for the active thread horizon.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CompactionCutDecision {
    /// No cutover needed on this step.
    None,
    /// Promote an already-ready async draft pinned to `from_base_seq == current_base_seq` (0ms!).
    PromoteAsyncDraft(CompactionDraft),
    /// Execute synchronous compaction covering `(from_base_seq, through_seq]`.
    RunSyncCompaction {
        from_base_seq: u64,
        through_seq: u64,
    },
    /// Compaction requested/needed, but strictly refused to preserve `INV-S11` safety.
    RefusedUnsettled { reason: &'static str },
}

/// Deterministic `kv_entries.entry_key` for one thread's precomputed compaction draft.
pub fn compaction_draft_kv_key(workspace_id: &str, session_id: &str, thread_id: &str) -> String {
    format!("{workspace_id}:{session_id}:{thread_id}")
}

/// Extracts the latest durable `session.compaction` summary and the active uncompacted event
/// tail (`thread_seq > base_seq`), ensuring compacted historical events are never re-injected.
pub fn slice_events_for_active_window(
    events: &[SessionEventRecord],
    base_seq: u64,
) -> (Option<String>, Vec<SessionEventRecord>) {
    let latest_summary = events
        .iter()
        .rev()
        .find(|e| e.event_type == "session.compaction")
        .and_then(|e| e.payload.get("summary").and_then(|v| v.as_str()))
        .map(str::to_string);

    let active: Vec<SessionEventRecord> = events
        .iter()
        .filter(|e| e.thread_seq > base_seq && e.event_type != "session.compaction")
        .cloned()
        .collect();
    (latest_summary, active)
}

/// Estimates serialized context character size of the active window + latest compaction summary.
pub fn estimate_window_chars(summary: Option<&str>, active_events: &[SessionEventRecord]) -> usize {
    let mut total = summary.map_or(0, str::len);
    for ev in active_events {
        total = total.saturating_add(ev.event_type.len());
        total = total.saturating_add(ev.payload.to_string().len());
    }
    total
}

/// Finds the highest safe compaction cut boundary `through_seq` obeying `INV-S11`:
/// - Returns `None` if `open_calls_count > 0` or `ambiguous_unreconciled == true`;
/// - Never cuts past `min(settled_seq, calls_settled_seq)`;
/// - Never splits any action dispatch (`agent.tool_use` / `agent.mcp_tool_use`) from its
///   paired observation (`agent.tool_result` / `agent.mcp_tool_result`).
pub fn find_safe_compaction_cut_seq(
    events: &[SessionEventRecord],
    base_seq: u64,
    settled_seq: u64,
    calls_settled_seq: u64,
    open_calls_count: u64,
    ambiguous_unreconciled: bool,
    keep_recent_events: usize,
) -> Option<u64> {
    if open_calls_count > 0 || ambiguous_unreconciled {
        return None;
    }
    let upper_bound = settled_seq.min(calls_settled_seq);
    if upper_bound <= base_seq {
        return None;
    }

    let eligible: Vec<&SessionEventRecord> = events
        .iter()
        .filter(|e| e.thread_seq > base_seq && e.thread_seq <= upper_bound)
        .collect();
    if eligible.len() <= keep_recent_events {
        return None;
    }

    let max_cut_index = eligible.len().saturating_sub(keep_recent_events);
    let mut open_call_ids: BTreeSet<String> = BTreeSet::new();
    let mut safe_cuts: Vec<u64> = Vec::new();

    for (idx, ev) in eligible.iter().enumerate() {
        match ev.event_type.as_str() {
            "agent.tool_use" | "agent.mcp_tool_use" => {
                if let Some(cid) = ev.payload.get("call_id").and_then(|v| v.as_str()) {
                    open_call_ids.insert(cid.to_string());
                }
            }
            "agent.tool_result" | "agent.mcp_tool_result" => {
                if let Some(cid) = ev.payload.get("call_id").and_then(|v| v.as_str()) {
                    open_call_ids.remove(cid);
                }
            }
            _ => {}
        }
        if idx + 1 <= max_cut_index && open_call_ids.is_empty() {
            safe_cuts.push(ev.thread_seq);
        }
    }

    safe_cuts.into_iter().last().filter(|&seq| seq > base_seq)
}

/// Evaluates whether the active horizon should promote an async draft, run sync compaction,
/// or refuse due to unsettled/ambiguous state.
#[allow(clippy::too_many_arguments)]
pub fn decide_compaction_cutover(
    policy: &CompactionPolicy,
    events: &[SessionEventRecord],
    base_seq: u64,
    settled_seq: u64,
    calls_settled_seq: u64,
    open_calls_count: u64,
    ambiguous_unreconciled: bool,
    explicit_requested: bool,
    prior_drift_voi_renew: bool,
    ready_draft: Option<&CompactionDraft>,
) -> CompactionCutDecision {
    if policy.mode == CompactionMode::Disabled && !explicit_requested {
        return CompactionCutDecision::None;
    }
    let (summary, active) = slice_events_for_active_window(events, base_seq);
    let window_chars = estimate_window_chars(summary.as_deref(), &active);
    let over_hard = window_chars >= policy.hard_context_chars;
    let should_cut = explicit_requested || over_hard || prior_drift_voi_renew;

    if !should_cut {
        return CompactionCutDecision::None;
    }
    if open_calls_count > 0 {
        return CompactionCutDecision::RefusedUnsettled {
            reason: "cannot compact while open tool calls remain unsettled",
        };
    }
    if ambiguous_unreconciled {
        return CompactionCutDecision::RefusedUnsettled {
            reason: "cannot compact across unresolved Ambiguous observation",
        };
    }

    // 0ms fast-path: promote valid epoch-pinned async draft when `HybridAsync` has one ready!
    if policy.mode == CompactionMode::HybridAsync
        && let Some(draft) = ready_draft
        && draft.from_base_seq == base_seq
        && draft.through_seq > base_seq
        && draft.through_seq <= settled_seq.min(calls_settled_seq)
    {
        return CompactionCutDecision::PromoteAsyncDraft(draft.clone());
    }

    let keep = if explicit_requested || prior_drift_voi_renew {
        0
    } else {
        policy.keep_recent_events
    };
    let Some(through_seq) = find_safe_compaction_cut_seq(
        events,
        base_seq,
        settled_seq,
        calls_settled_seq,
        open_calls_count,
        ambiguous_unreconciled,
        keep,
    ) else {
        return CompactionCutDecision::None;
    };

    CompactionCutDecision::RunSyncCompaction {
        from_base_seq: base_seq,
        through_seq,
    }
}

/// L0 Zero-Latency Deterministic Micro-Compaction: folds oversized historical observation
/// payloads older than the newest `keep_recent` events into compact FNV-128 digest pointers.
pub fn micro_compact_events(
    events: &[SessionEventRecord],
    keep_recent: usize,
    max_payload_chars: usize,
) -> Vec<SessionEventRecord> {
    let cutoff = events.len().saturating_sub(keep_recent);
    events
        .iter()
        .enumerate()
        .map(|(idx, ev)| {
            if idx >= cutoff {
                return ev.clone();
            }
            if ev.event_type != "agent.tool_result" && ev.event_type != "agent.mcp_tool_result" {
                return ev.clone();
            }
            let raw = ev.payload.to_string();
            if raw.len() <= max_payload_chars {
                return ev.clone();
            }
            let digest = fnv128_hex(raw.as_bytes());
            let preview: String = raw.chars().take(240).collect();
            let mut compacted = ev.clone();
            let mut next_payload = serde_json::json!({
                "call_id": ev.payload.get("call_id").cloned().unwrap_or(serde_json::Value::Null),
                "micro_compacted": true,
                "original_bytes": raw.len(),
                "fnv128": digest,
                "preview": preview,
            });
            if let Some(name) = ev.payload.get("name") {
                next_payload["name"] = name.clone();
            }
            if let Some(srv) = ev.payload.get("server_name") {
                next_payload["server_name"] = srv.clone();
            }
            if let Some(tname) = ev.payload.get("tool_name") {
                next_payload["tool_name"] = tname.clone();
            }
            compacted.payload = next_payload;
            compacted
        })
        .collect()
}

/// Pure deterministic sufficient-statistic summarizer for `(from_base_seq, through_seq]`.
/// Works identically across Local Rust, Cloud Workers, and `wasm32-unknown-unknown` with zero LLM cost.
pub fn build_deterministic_compaction_summary(
    slice: &[SessionEventRecord],
    prior_summary: Option<&str>,
) -> String {
    let mut lines: Vec<String> = Vec::new();
    if let Some(prev) = prior_summary
        && !prev.trim().is_empty()
    {
        let prev_trimmed: String = prev.chars().take(600).collect();
        lines.push(format!("[Prior compacted summary]\n{prev_trimmed}"));
    }

    let mut user_goals: Vec<String> = Vec::new();
    let mut tool_outcomes: Vec<String> = Vec::new();
    let mut assistant_notes: Vec<String> = Vec::new();

    for ev in slice {
        match ev.event_type.as_str() {
            "user.message" => {
                if let Some(t) = ev.payload.get("text").and_then(|v| v.as_str()) {
                    let clip: String = t.chars().take(160).collect();
                    user_goals.push(format!("seq {}: {}", ev.thread_seq, clip));
                }
            }
            "agent.tool_result" => {
                let name = ev
                    .payload
                    .get("name")
                    .and_then(|v| v.as_str())
                    .unwrap_or("tool");
                tool_outcomes.push(format!("seq {} `{name}` completed", ev.thread_seq));
            }
            "agent.mcp_tool_result" => {
                let srv = ev
                    .payload
                    .get("server_name")
                    .and_then(|v| v.as_str())
                    .unwrap_or("ext");
                let tool = ev
                    .payload
                    .get("tool_name")
                    .and_then(|v| v.as_str())
                    .unwrap_or("call");
                tool_outcomes.push(format!("seq {} `{srv}::{tool}` completed", ev.thread_seq));
            }
            "agent.message" => {
                if let Some(t) = ev.payload.get("text").and_then(|v| v.as_str()) {
                    let clip: String = t.chars().take(180).collect();
                    assistant_notes.push(format!("seq {}: {}", ev.thread_seq, clip));
                }
            }
            _ => {}
        }
    }

    let first_seq = slice.first().map_or(0, |e| e.thread_seq);
    let last_seq = slice.last().map_or(0, |e| e.thread_seq);
    lines.push(format!(
        "[Compacted horizon seq {first_seq}..={last_seq} ({} events)]",
        slice.len()
    ));
    if !user_goals.is_empty() {
        lines.push(format!("User intents: {}", user_goals.join(" | ")));
    }
    if !tool_outcomes.is_empty() {
        let kept: Vec<&str> = tool_outcomes
            .iter()
            .rev()
            .take(8)
            .rev()
            .map(String::as_str)
            .collect();
        lines.push(format!("Settled actions: {}", kept.join("; ")));
    }
    if !assistant_notes.is_empty() {
        let last_note = assistant_notes.last().unwrap();
        lines.push(format!("Latest conclusion: {last_note}"));
    }

    lines.join("\n")
}

/// Deterministically inspects the active EventLog window (`thread_seq > base_seq`) to check
/// whether any `Ambiguous` observation remains unreconciled (`INV_CMP_NO_CUT_UNSETTLED`).
pub fn has_unreconciled_ambiguous_in_events(
    events: &[SessionEventRecord],
    base_seq: u64,
) -> bool {
    let mut unresolved: BTreeSet<String> = BTreeSet::new();
    for ev in events.iter().filter(|e| e.thread_seq > base_seq) {
        match ev.event_type.as_str() {
            "agent.tool_result" | "agent.mcp_tool_result" => {
                let cid = ev
                    .payload
                    .get("call_id")
                    .and_then(|v| v.as_str())
                    .unwrap_or(&ev.event_id)
                    .to_string();
                let is_amb = ev
                    .payload
                    .get("observation")
                    .and_then(|o| o.get("Ambiguous"))
                    .is_some();
                if is_amb {
                    unresolved.insert(cid);
                } else {
                    unresolved.remove(&cid);
                }
            }
            "user.mcp_tool_result" | "user.custom_tool_result" => {
                let cid = ev
                    .payload
                    .get("call_id")
                    .and_then(|v| v.as_str())
                    .unwrap_or(&ev.event_id)
                    .to_string();
                if ev.payload.get("status").and_then(|v| v.as_str()) == Some("ambiguous") {
                    unresolved.insert(cid);
                } else {
                    unresolved.remove(&cid);
                }
            }
            "user.tool_disambiguation" | "user.tool_confirmation" => {
                if let Some(cid) = ev.payload.get("call_id").and_then(|v| v.as_str()) {
                    unresolved.remove(cid);
                } else if ev
                    .payload
                    .get("resolve_all")
                    .and_then(|v| v.as_bool())
                    .unwrap_or(false)
                {
                    unresolved.clear();
                }
            }
            _ => {}
        }
    }
    !unresolved.is_empty()
}

/// Online Runtime Verification (RV) monitor binding concrete cutover parameters to the
/// formally verified `thread_compaction_v1::Machine` (`PROVED_UNBOUNDED` via Z3 k-induction).
#[allow(clippy::too_many_arguments)]
pub fn verify_compaction_cutover_rv(
    is_async_promotion: bool,
    base_seq: u64,
    next_base_seq: u64,
    settled_seq: u64,
    calls_settled_seq: u64,
    open_calls_count: u64,
    ambiguous_unreconciled: bool,
) -> Result<(), &'static str> {
    use crate::generated::thread_compaction_v1 as cmp_fsm;

    if open_calls_count > 0 {
        return Err("INV_CMP_NO_CUT_UNSETTLED: open_calls_count > 0");
    }
    if ambiguous_unreconciled {
        return Err("INV_CMP_NO_CUT_UNSETTLED: ambiguous observation unreconciled");
    }
    if next_base_seq <= base_seq {
        return Err("INV_CMP_BASE_MONOTONIC: next_base_seq must strictly exceed base_seq");
    }
    if next_base_seq > settled_seq || next_base_seq > calls_settled_seq {
        return Err("INV_CMP_BASE_MONOTONIC: next_base_seq exceeds settled watermarks");
    }

    // Drive generated zero-drift ILVM FSM online monitor to confirm safety transition & MCP sync.
    let mut machine = cmp_fsm::Machine::new();
    machine
        .step_into(cmp_fsm::Input::StartAppendAndSettleTurn, |_| {})
        .map_err(|_| "ILVM monitor failed to model settled horizon")?;
    if is_async_promotion {
        machine
            .step_into(cmp_fsm::Input::StartBeginAsyncDraft, |_| {})
            .map_err(|_| "ILVM monitor rejected BeginAsyncDraft")?;
        machine
            .step_into(cmp_fsm::Input::StartFinishAsyncDraft, |_| {})
            .map_err(|_| "ILVM monitor rejected FinishAsyncDraft")?;
        machine
            .step_into(
                cmp_fsm::Input::Resume(cmp_fsm::EffectOutcome::SummarizeAsyncOk(true)),
                |_| {},
            )
            .map_err(|_| "ILVM monitor rejected SummarizeAsyncOk")?;
        machine
            .step_into(cmp_fsm::Input::StartPromoteAsyncDraft, |_| {})
            .map_err(|_| "ILVM monitor rejected PromoteAsyncDraft")?;
        machine
            .step_into(
                cmp_fsm::Input::Resume(cmp_fsm::EffectOutcome::CasAdvanceBaseAndMcpWindowOk(true)),
                |_| {},
            )
            .map_err(|_| "ILVM monitor rejected PromoteCas")?;
    } else {
        machine
            .step_into(cmp_fsm::Input::StartRunSyncCompaction, |_| {})
            .map_err(|_| "ILVM monitor rejected RunSyncCompaction")?;
        machine
            .step_into(
                cmp_fsm::Input::Resume(cmp_fsm::EffectOutcome::SummarizeSyncOk(true)),
                |_| {},
            )
            .map_err(|_| "ILVM monitor rejected SummarizeSyncOk")?;
        machine
            .step_into(
                cmp_fsm::Input::Resume(cmp_fsm::EffectOutcome::CasAdvanceBaseAndMcpWindowOk(true)),
                |_| {},
            )
            .map_err(|_| "ILVM monitor rejected SyncCas")?;
    }
    machine
        .check_invariants()
        .map_err(|(inv_id, _)| inv_id)?;
    Ok(())
}

fn fnv128_hex(bytes: &[u8]) -> String {
    const OFFSET: u128 = 0x6c62272e07bb014262b821756295c58d;
    const PRIME: u128 = 0x0000000001000000000000000000013b;
    let mut h = OFFSET;
    for &b in bytes {
        h ^= b as u128;
        h = h.wrapping_mul(PRIME);
    }
    format!("{h:032x}")
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::generated::thread_compaction_v1 as cmp_fsm;

    fn mk_ev(seq: u64, etype: &str, payload: serde_json::Value) -> SessionEventRecord {
        SessionEventRecord {
            workspace_id: "ws_1".into(),
            session_id: "sess_1".into(),
            thread_id: "main".into(),
            thread_seq: seq,
            event_id: format!("ev_{seq}"),
            event_type: etype.into(),
            dedupe_key: None,
            payload,
            created_at_ms: (seq as i64) * 100,
        }
    }

    #[test]
    fn thread_compaction_ilvm_anti_vacuity_catches_invalid_base_and_unsettled_cut() {
        // 1. base_seq > settled_seq -> MUST fail INV_CMP_BASE_MONOTONIC
        let mut bad_base = cmp_fsm::ThreadCompaction::initial();
        bad_base.applied_seq = 2;
        bad_base.settled_seq = 1;
        bad_base.base_seq = 2;
        bad_base.compactions = 1;
        bad_base.mcp_window_gen = 2;
        let err1 = cmp_fsm::check_state_invariants(&bad_base).expect_err("must reject base > settled");
        assert_eq!(err1.0, "INV_CMP_BASE_MONOTONIC");

        // 2. mcp_window_gen out of sync with compactions -> MUST fail INV_CMP_MCP_WINDOW_SYNC
        let mut bad_win = cmp_fsm::ThreadCompaction::initial();
        bad_win.applied_seq = 2;
        bad_win.settled_seq = 2;
        bad_win.base_seq = 1;
        bad_win.compactions = 1;
        bad_win.mcp_window_gen = 1; // forgot to bump MCP window!
        let err2 = cmp_fsm::check_state_invariants(&bad_win).expect_err("must reject stale mcp_window_gen");
        assert_eq!(err2.0, "INV_CMP_MCP_WINDOW_SYNC");

        // 3. Ready draft exceeding settled_seq -> MUST fail INV_CMP_DRAFT_BASE_PINNED
        let mut bad_draft = cmp_fsm::ThreadCompaction::initial();
        bad_draft.applied_seq = 2;
        bad_draft.settled_seq = 1;
        bad_draft.safety = cmp_fsm::ThreadSafety::OpenCalls;
        bad_draft.draft_phase = cmp_fsm::DraftPhase::Ready;
        bad_draft.draft_from_base = 0;
        bad_draft.draft_through_seq = 2; // cuts across unsettled open call!
        let err3 = cmp_fsm::check_state_invariants(&bad_draft)
            .expect_err("must reject draft cutting across unsettled call");
        assert_eq!(err3.0, "INV_CMP_DRAFT_BASE_PINNED");
    }

    #[test]
    fn safe_cut_finder_never_splits_tool_pairs_or_cuts_ambiguous() {
        let events = vec![
            mk_ev(1, "user.message", serde_json::json!({ "text": "hello" })),
            mk_ev(2, "agent.tool_use", serde_json::json!({ "call_id": "c1", "name": "read_file" })),
            mk_ev(3, "agent.tool_result", serde_json::json!({ "call_id": "c1", "name": "read_file" })),
            mk_ev(4, "agent.message", serde_json::json!({ "text": "done 1" })),
            mk_ev(5, "user.message", serde_json::json!({ "text": "next" })),
        ];

        // keep_recent=3 => max_cut_index = 2 (seq 2 is an OPEN tool_use!) -> MUST back off to seq 1!
        let cut = find_safe_compaction_cut_seq(&events, 0, 5, 5, 0, false, 3);
        assert_eq!(cut, Some(1), "must never split agent.tool_use(seq=2) from agent.tool_result(seq=3)");

        // keep_recent=2 => max_cut_index = 3 (seq 3 closes c1!) -> safe cut at seq 3!
        let cut2 = find_safe_compaction_cut_seq(&events, 0, 5, 5, 0, false, 2);
        assert_eq!(cut2, Some(3));

        // Ambiguous or open_calls_count > 0 -> strictly None!
        assert_eq!(find_safe_compaction_cut_seq(&events, 0, 5, 5, 1, false, 1), None);
        assert_eq!(find_safe_compaction_cut_seq(&events, 0, 5, 5, 0, true, 1), None);
    }

    #[test]
    fn micro_compaction_folds_old_large_observations_while_preserving_recent_tail() {
        let big = "A".repeat(8000);
        let events = vec![
            mk_ev(1, "agent.tool_result", serde_json::json!({ "call_id": "old", "name": "read_file", "data": big })),
            mk_ev(2, "agent.tool_result", serde_json::json!({ "call_id": "recent", "name": "read_file", "data": big })),
        ];
        let compacted = micro_compact_events(&events, 1, 1000);
        assert_eq!(compacted[0].payload["micro_compacted"], true);
        assert!(compacted[0].payload["fnv128"].as_str().unwrap().len() == 32);
        assert_eq!(compacted[1].payload["data"].as_str().unwrap().len(), 8000);
    }

    #[test]
    fn compaction_checkpoint_and_claim_check_blob_ref_roundtrip() {
        let cp = CompactionCheckpoint {
            cumulative_spent_steps: 14,
            cumulative_spent_cost_picodollars: 3_500_000_000,
            mcp_window_gen: 3,
            active_options: vec!["skill_rust".into()],
        };
        let events = vec![
            mk_ev(
                7,
                "session.compaction",
                serde_json::json!({
                    "from_base_seq": 0,
                    "compacted_through_seq": 6,
                    "summary": "prior summary",
                    "checkpoint": cp,
                }),
            ),
            mk_ev(8, "user.message", serde_json::json!({ "text": "next" })),
        ];
        let extracted = extract_latest_compaction_checkpoint(&events).expect("checkpoint present");
        assert_eq!(extracted, cp);

        // Verify reconstruct_episode_with_checkpoint preserves cumulative budget across compaction!
        let mut h = crate::pomdp::History::new("main");
        h.push(
            Some(crate::pomdp::Action {
                id: "a1".into(),
                kind: "read_file".into(),
                effect_class: crate::pomdp::ActionEffectClass::Epistemic,
                estimated_cost_picodollars: 100,
                params: serde_json::json!({ "path": "a.rs" }),
            }),
            crate::pomdp::Observation::Deterministic {
                action_id: "a1".into(),
                payload: serde_json::json!({ "ok": true }),
                cost_picodollars: 500_000_000,
            },
        );
        let ep = crate::pomdp::reconstruct_episode_with_checkpoint(
            "ep_cmp",
            2,
            crate::pomdp::ShieldLevel::Standard,
            crate::pomdp::Budget::new(20, 5_000_000_000),
            Some(&extracted),
            &h,
        );
        assert_eq!(ep.budget.spent_steps, 15);
        assert_eq!(ep.budget.spent_cost_picodollars, 4_000_000_000);

        // Claim-Check BlobRef helper round-trip
        let br = BlobRef {
            key: "ws_1/blobs/sha256/abc123".into(),
            sha256: "abc123".into(),
            size_bytes: 65_536,
            preview: "head preview...".into(),
        };
        let wrapped = make_blob_ref_payload(&br, serde_json::json!({ "call_id": "c_big" }));
        assert_eq!(wrapped["externalized"], true);
        assert_eq!(wrapped["call_id"], "c_big");
        assert_eq!(extract_blob_ref(&wrapped), Some(br));
    }
}
