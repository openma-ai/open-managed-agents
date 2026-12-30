//! Shared runtime helpers for `EpisodeController`: steering-aware CAS commit,
//! interrupt/lease watch futures, terminal error emission, turn history reconstruction,
//! and active-window belief projection.

use std::collections::BTreeMap;
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

use openma_core::pomdp::{
    Action, ActionEffectClass, Belief, CompactionPolicy, Episode, History, Observation,
    extract_active_outcome_from_events, micro_compact_events, slice_events_for_active_window,
};
use openma_core::protocol::SessionEventRecord;
use openma_storage::{NewEventInput, StorageError, StoragePort, ThreadHeadPatch, ThreadKey};
use tokio::sync::watch;

use super::EpisodeController;
use crate::doorbell::DoorbellFrame;
use crate::ports::McpCatalogSnapshot;

pub(super) struct AbortOnDrop(pub(super) tokio::task::JoinHandle<()>);

impl Drop for AbortOnDrop {
    fn drop(&mut self) {
        self.0.abort();
    }
}

impl EpisodeController {
    pub(super) async fn commit_with_steering_refresh<F>(
        &self,
        key: &ThreadKey,
        epoch: u64,
        applied_seq: &mut u64,
        cached_events: &mut Vec<SessionEventRecord>,
        events: &[NewEventInput],
        build_patch: F,
    ) -> Result<(), StorageError>
    where
        F: Fn(u64) -> ThreadHeadPatch,
    {
        // Optional Northbound OSS-First Claim-Check: offload oversized tool results / messages to
        // OSS (Zstd) BEFORE Southbound DB CAS so hot SQL strictly holds compact window envelopes.
        let compact_events = if self.config.claim_check_threshold_bytes.is_some()
            && let Some(tiering) = self.tiering_service()
        {
            tiering.externalize_new_events(key, events).await?.0
        } else {
            events.to_vec()
        };

        for _ in 0..3 {
            let patch = build_patch(*applied_seq);
            match self
                .storage
                .commit_runner_events(key, &self.config.owner_id, epoch, &compact_events, &patch)
                .await
            {
                Ok((next_head, committed)) => {
                    *applied_seq = next_head.applied_seq;
                    cached_events.extend(committed.iter().cloned());
                    // Live SSE doorbell receives lossless payloads straight from RAM (0 extra OSS GETs).
                    let mut live_events = committed;
                    for ev in &mut live_events {
                        if let Some(orig) = events.iter().find(|r| r.event_id == ev.event_id) {
                            ev.payload = orig.payload.clone();
                        }
                    }
                    self.doorbell.publish(&live_events).await;
                    return Ok(());
                }
                Err(StorageError::CasConflict { .. }) => {
                    let prev = *applied_seq;
                    let fresh = self.storage.read_head(key).await?;
                    if let Ok(delta) = self.storage.list_thread_events(key, prev).await {
                        for ev in delta {
                            if ev.thread_seq > cached_events.last().map_or(0, |e| e.thread_seq) {
                                cached_events.push(ev);
                            }
                        }
                    }
                    *applied_seq = fresh.applied_seq;
                }
                Err(err) => return Err(err),
            }
        }
        Err(StorageError::CasConflict {
            entity: "session_threads",
            detail: "runner commit exhausted steering CAS retries".to_string(),
        })
    }

    pub(super) async fn find_pending_interrupt_seq(
        &self,
        key: &ThreadKey,
        after_seq: u64,
        min_interrupt_seq: u64,
    ) -> Option<u64> {
        let evs = self
            .storage
            .list_thread_events(key, after_seq.min(min_interrupt_seq))
            .await
            .ok()?;
        evs.iter()
            .rev()
            .find(|e| e.event_type == "user.interrupt" && e.thread_seq > min_interrupt_seq)
            .map(|e| e.thread_seq)
    }

    pub(super) async fn emit_terminal_error(
        &self,
        key: &ThreadKey,
        applied_seq: &mut u64,
        consumed_input_seq: u64,
        epoch: u64,
        message: &str,
    ) {
        self.emit_terminal_error_with_span(
            key,
            applied_seq,
            consumed_input_seq,
            epoch,
            None,
            message,
        )
        .await;
    }

    pub(super) async fn emit_terminal_error_with_span(
        &self,
        key: &ThreadKey,
        applied_seq: &mut u64,
        consumed_input_seq: u64,
        epoch: u64,
        model_request_start_id: Option<&str>,
        message: &str,
    ) {
        let now = self.now_ms();
        let mut batch = Vec::with_capacity(2);
        if let Some(req_id) = model_request_start_id {
            batch.push(NewEventInput {
                event_id: self.next_ev_id("mreq_end"),
                event_type: "span.model_request_end".to_string(),
                dedupe_key: None,
                payload: serde_json::json!({
                    "model_request_start_id": req_id,
                    "is_error": true,
                    "model_usage": {
                        "input_tokens": 0,
                        "output_tokens": 0,
                        "cache_read_input_tokens": 0,
                        "cache_creation_input_tokens": 0,
                    },
                    "epoch": epoch,
                }),
                is_user_input: false,
                created_at_ms: now,
            });
        }
        batch.push(NewEventInput {
            event_id: self.next_ev_id("err"),
            event_type: "session.error".to_string(),
            dedupe_key: None,
            payload: serde_json::json!({
                "message": message,
                "retry_status": { "type": "terminal" },
                "model_request_start_id": model_request_start_id,
                "epoch": epoch,
            }),
            is_user_input: false,
            created_at_ms: now,
        });
        let batch_len = batch.len() as u64;
        for _ in 0..4 {
            match self
                .storage
                .commit_runner_events(
                    key,
                    &self.config.owner_id,
                    epoch,
                    &batch,
                    &ThreadHeadPatch {
                        expected_applied_seq: *applied_seq,
                        next_settled_seq: None,
                        next_calls_settled_seq: Some(*applied_seq + batch_len),
                        next_consumed_input_seq: Some(consumed_input_seq),
                        next_phase: "running".to_string(),
                        next_ready_kind: "none".to_string(),
                        next_wake_at_ms: None,
                        next_open_calls_count: 0,
                        next_active_turn_id: None,
                        now_ms: now,
                    },
                )
                .await
            {
                Ok((next_head, committed)) => {
                    *applied_seq = next_head.applied_seq;
                    self.doorbell.publish(&committed).await;
                    break;
                }
                Err(StorageError::CasConflict { .. }) => {
                    if let Ok(fresh) = self.storage.read_head(key).await {
                        *applied_seq = fresh.applied_seq;
                    } else {
                        break;
                    }
                }
                Err(_) => break,
            }
        }
        let _ = self
            .storage
            .settle_thread(
                key,
                &self.config.owner_id,
                epoch,
                *applied_seq,
                consumed_input_seq,
                now + 1,
            )
            .await;
    }

}

pub(super) async fn wait_cancel_flag(rx: &mut watch::Receiver<bool>) {
    if *rx.borrow() {
        return;
    }
    while rx.changed().await.is_ok() {
        if *rx.borrow() {
            return;
        }
    }
    std::future::pending::<()>().await;
}


pub(super) fn is_external_result_event(event_type: &str) -> bool {
    matches!(
        event_type,
        "user.mcp_tool_result"
            | "user.custom_tool_result"
            | "user.tool_confirmation"
            | "user.server_tool_result"
            | "user.code_step_result"
    )
}

pub(super) fn external_result_to_observation(call_id: &str, payload: &serde_json::Value) -> Observation {
    if payload.get("status").and_then(|v| v.as_str()) == Some("ambiguous") {
        Observation::Ambiguous {
            action_id: call_id.to_string(),
            reason: payload
                .get("reason")
                .and_then(|v| v.as_str())
                .unwrap_or("external call ambiguous")
                .to_string(),
        }
    } else {
        Observation::Deterministic {
            action_id: call_id.to_string(),
            payload: payload.clone(),
            cost_picodollars: 0,
        }
    }
}

/// Purely reconstructs the current turn's `pomdp::History` from committed EventLog entries
/// since the latest `user.message` or `user.outcome_revision`. Zero hidden state!
pub(super) fn build_turn_history(thread_id: &str, events: &[SessionEventRecord]) -> History {
    let mut history = History::new(thread_id);
    let start_idx = events
        .iter()
        .rposition(|e| {
            e.event_type == "user.message"
                || e.event_type == "user.outcome_revision"
                || e.event_type == "user.define_outcome"
        })
        .unwrap_or(0);
    let turn_slice = &events[start_idx..];

    let mut effect_classes: BTreeMap<String, ActionEffectClass> = BTreeMap::new();
    for ev in turn_slice {
        if (ev.event_type == "agent.tool_use" || ev.event_type == "agent.mcp_tool_use")
            && let Some(cid) = ev.payload.get("call_id").and_then(|v| v.as_str()) {
                let cls = ev
                    .payload
                    .get("effect_class")
                    .and_then(|v| serde_json::from_value::<ActionEffectClass>(v.clone()).ok())
                    .unwrap_or(ActionEffectClass::Pragmatic);
                effect_classes.insert(cid.to_string(), cls);
            }
    }

    for ev in turn_slice {
        if ev.event_type == "agent.tool_result" || ev.event_type == "agent.mcp_tool_result" {
            let cid = ev
                .payload
                .get("call_id")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let kind = ev
                .payload
                .get("name")
                .or_else(|| ev.payload.get("tool_name"))
                .and_then(|v| v.as_str())
                .unwrap_or("tool")
                .to_string();
            let effect_class = effect_classes
                .get(&cid)
                .copied()
                .unwrap_or(ActionEffectClass::Epistemic);
            let obs = ev
                .payload
                .get("observation")
                .and_then(|v| serde_json::from_value::<Observation>(v.clone()).ok())
                .unwrap_or_else(|| Observation::Deterministic {
                    action_id: cid.clone(),
                    payload: ev.payload.clone(),
                    cost_picodollars: 0,
                });
            history.push(
                Some(Action {
                    id: cid,
                    kind,
                    effect_class,
                    estimated_cost_picodollars: 0,
                    params: serde_json::Value::Null,
                }),
                obs,
            );
        }
    }
    history
}

pub(super) fn now_ms_raw() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

pub(super) async fn wait_lease_lost(rx: &mut watch::Receiver<bool>) {
    if *rx.borrow() {
        return;
    }
    while rx.changed().await.is_ok() {
        if *rx.borrow() {
            return;
        }
    }
    std::future::pending::<()>().await;
}

/// Resolves immediately (<1ms via Doorbell, with storage resync only on lag) when a
/// `user.interrupt` event with `thread_seq > min_interrupt_seq` commits on `key`.
/// Callers check `find_pending_interrupt_seq` before entering `tokio::select!` so no
/// SQL query future is ever cancelled mid-flight inside `select!`.
pub(super) async fn wait_for_user_interrupt(
    storage: &Arc<dyn StoragePort>,
    key: &ThreadKey,
    rx: &mut tokio::sync::broadcast::Receiver<DoorbellFrame>,
    min_interrupt_seq: u64,
) -> u64 {
    loop {
        match rx.recv().await {
            Ok(DoorbellFrame::Canonical(ev))
                if ev.thread_id == key.thread_id
                    && ev.event_type == "user.interrupt"
                    && ev.thread_seq > min_interrupt_seq =>
            {
                return ev.thread_seq;
            }
            Ok(_) => continue,
            Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {
                if let Ok(evs) = storage.list_thread_events(key, min_interrupt_seq).await
                    && let Some(ev) = evs.iter().rev().find(|e| {
                        e.event_type == "user.interrupt" && e.thread_seq > min_interrupt_seq
                    })
                {
                    return ev.thread_seq;
                }
            }
            Err(tokio::sync::broadcast::error::RecvError::Closed) => {
                std::future::pending::<()>().await;
            }
        }
    }
}

#[allow(clippy::too_many_arguments)]
pub(super) fn project_belief(
    thread_id: &str,
    base_seq: u64,
    events: &[SessionEventRecord],
    policy: &CompactionPolicy,
    episode: &Episode,
    mcp_ctx: &McpCatalogSnapshot,
    memory_store_id: Option<&str>,
    delegation_tools: &[serde_json::Value],
) -> Belief {
    let (compaction_summary, active_events) = slice_events_for_active_window(events, base_seq);
    let micro_compacted = micro_compact_events(
        &active_events,
        policy.keep_recent_events,
        policy.micro_compact_max_payload_chars,
    );

    let last_user_prompt = micro_compacted
        .iter()
        .rev()
        .find(|e| {
            e.event_type == "user.message"
                || e.event_type == "user.outcome_revision"
                || e.event_type == "user.define_outcome"
        })
        .and_then(|e| {
            e.payload
                .get("text")
                .or_else(|| e.payload.get("description"))
                .and_then(|v| v.as_str())
        })
        .unwrap_or("")
        .to_string();
    let last_observation = micro_compacted
        .iter()
        .rev()
        .find(|e| e.event_type == "agent.tool_result" || e.event_type == "agent.mcp_tool_result")
        .map(|e| e.payload.clone())
        .unwrap_or(serde_json::Value::Null);
    let compact_events: Vec<serde_json::Value> = micro_compacted
        .iter()
        .map(|e| {
            serde_json::json!({
                "seq": e.thread_seq,
                "type": e.event_type,
                "payload": e.payload
            })
        })
        .collect();

    let mut projected = serde_json::json!({
        "base_seq": base_seq,
        "last_user_prompt": last_user_prompt,
        "last_observation": last_observation,
        "events": compact_events
    });
    if let Some(summary) = compaction_summary {
        projected["compaction_summary"] = serde_json::Value::String(summary);
    }
    if let Some(ms_id) = memory_store_id {
        projected["memory_store_id"] = serde_json::Value::String(ms_id.to_string());
    }
    if !mcp_ctx.is_empty() {
        projected["mcp_catalog"] = mcp_ctx.to_context_json();
    }
    if !delegation_tools.is_empty() {
        projected["delegation_tools"] = serde_json::Value::Array(delegation_tools.to_vec());
    }
    if (thread_id == "main" || thread_id == "sthr_primary")
        && let Some(active_outcome) = extract_active_outcome_from_events(events)
    {
        projected["active_outcome"] = serde_json::json!({
            "outcome_id": active_outcome.outcome_id,
            "description": active_outcome.description,
            "iteration": active_outcome.current_iteration,
            "max_iterations": active_outcome.max_iterations,
        });
    }

    Belief {
        thread_id: thread_id.to_string(),
        history_watermark: events.last().map_or(0, |e| e.thread_seq),
        active_options: Vec::new(),
        ambiguous_unreconciled: episode.ambiguous_action_id.is_some(),
        projected_context: projected,
        remaining_budget: episode.budget,
    }
}
