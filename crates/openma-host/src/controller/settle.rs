//! Pre-inference compaction cutover (`INV-S11`) and post-loop episode settlement
//! (release & tombstone Environment Bond, emit `session.status_idle`, fenced CAS #5 settle,
//! and opt-in `HybridAsync` background compaction draft spawn).

use std::sync::Arc;

use openma_core::pomdp::{
    COMPACTION_DRAFT_KV_NAMESPACE, CompactionCutDecision, CompactionDraft, CompactionMode,
    CompactionPolicy, build_deterministic_compaction_summary, compaction_draft_kv_key,
    decide_compaction_cutover, has_unreconciled_ambiguous_in_events,
    slice_events_for_active_window, verify_compaction_cutover_rv,
};
use openma_core::protocol::{SessionEventRecord, SessionThreadHead};
use openma_storage::{NewEventInput, StorageError, ThreadHeadPatch, ThreadKey};

use super::EpisodeController;
use crate::ports::{EnvironmentSession, McpCatalogSnapshot};

impl EpisodeController {
    /// Formally verified Pre-Inference Compaction Cutover (`INV-S11`):
    /// supports `Disabled`, `SyncOnly` (default), and `HybridAsync`, atomically advancing the
    /// MCP `window_generation` whenever `base_seq` moves, and deterministically restoring
    /// `activated_tools` from the post-compaction active EventLog window.
    #[allow(clippy::too_many_arguments)]
    pub(super) async fn run_pre_inference_compaction(
        &self,
        key: &ThreadKey,
        epoch: u64,
        turn_id: &str,
        effective_compaction: &CompactionPolicy,
        explicit_compact_requested: bool,
        resumed_ambiguous: bool,
        base_seq: &mut u64,
        applied_seq: &mut u64,
        consumed_input_seq: u64,
        cached_events: &mut Vec<SessionEventRecord>,
        mcp_ctx: &mut McpCatalogSnapshot,
    ) {
        let fresh_head = self.storage.read_head(key).await.ok();
        if let Some(ref fh) = fresh_head {
            *base_seq = fh.base_seq;
            *applied_seq = fh.applied_seq;
            let settled_seq = fh.settled_seq;
            let calls_settled_seq = fh.calls_settled_seq;
            let open_calls_count = fh.open_calls_count;
            let ambiguous_unreconciled = resumed_ambiguous
                || has_unreconciled_ambiguous_in_events(cached_events, *base_seq);

            let kv_key = compaction_draft_kv_key(&key.workspace_id, &key.session_id, &key.thread_id);
            let mut ready_draft: Option<CompactionDraft> = None;
            if effective_compaction.mode == CompactionMode::HybridAsync
                && let Ok(Some(raw_draft)) = self
                    .storage
                    .get_kv(COMPACTION_DRAFT_KV_NAMESPACE, &kv_key, self.now_ms())
                    .await
                && let Ok(draft) = serde_json::from_value::<CompactionDraft>(raw_draft)
            {
                if draft.from_base_seq < *base_seq {
                    // Formally verified stale-draft discard (`discard_stale_draft` in `thread_compaction.ilvm`)
                    let _ = self
                        .storage
                        .delete_kv(COMPACTION_DRAFT_KV_NAMESPACE, &kv_key)
                        .await;
                } else {
                    ready_draft = Some(draft);
                }
            }

            let prior_drift_voi_renew = effective_compaction.renew_on_mcp_drift
                && effective_compaction.mode != CompactionMode::Disabled
                && mcp_ctx.has_schema_drift
                && *base_seq < settled_seq.min(calls_settled_seq);

            let cut_decision = decide_compaction_cutover(
                effective_compaction,
                cached_events,
                *base_seq,
                settled_seq,
                calls_settled_seq,
                open_calls_count,
                ambiguous_unreconciled,
                explicit_compact_requested,
                prior_drift_voi_renew,
                ready_draft.as_ref(),
            );

            let mut compacted_now = false;
            match cut_decision {
                CompactionCutDecision::None => {}
                CompactionCutDecision::RefusedUnsettled { reason } => {
                    if explicit_compact_requested {
                        let t_ref = self.now_ms();
                        let ref_ev = NewEventInput {
                            event_id: self.next_ev_id("cmp_ref"),
                            event_type: "session.compaction_refused".to_string(),
                            dedupe_key: None,
                            payload: serde_json::json!({
                                "reason": reason,
                                "base_seq": *base_seq,
                                "open_calls_count": open_calls_count,
                                "ambiguous_unreconciled": ambiguous_unreconciled
                            }),
                            is_user_input: false,
                            created_at_ms: t_ref,
                        };
                        let _ = self
                            .commit_with_steering_refresh(
                                key,
                                epoch,
                                applied_seq,
                                cached_events,
                                &[ref_ev],
                                |seq| ThreadHeadPatch {
                                    expected_applied_seq: seq,
                                    next_settled_seq: None,
                                    next_calls_settled_seq: None,
                                    next_consumed_input_seq: Some(consumed_input_seq),
                                    next_phase: "running".to_string(),
                                    next_ready_kind: "none".to_string(),
                                    next_wake_at_ms: None,
                                    next_open_calls_count: open_calls_count,
                                    next_active_turn_id: Some(turn_id.to_string()),
                                    now_ms: t_ref,
                                },
                            )
                            .await;
                    }
                }
                CompactionCutDecision::PromoteAsyncDraft(draft) => {
                    if verify_compaction_cutover_rv(
                        true,
                        *base_seq,
                        draft.through_seq,
                        settled_seq,
                        calls_settled_seq,
                        open_calls_count,
                        ambiguous_unreconciled,
                    )
                    .is_ok()
                        && self
                            .commit_compaction_with_retry(
                                key,
                                epoch,
                                base_seq,
                                applied_seq,
                                cached_events,
                                draft.from_base_seq,
                                draft.through_seq,
                                draft.compacted_events,
                                draft.summary,
                                "hybrid_async_promote",
                            )
                            .await
                            .is_ok()
                    {
                        let _ = self
                            .storage
                            .delete_kv(COMPACTION_DRAFT_KV_NAMESPACE, &kv_key)
                            .await;
                        compacted_now = true;
                    }
                }
                CompactionCutDecision::RunSyncCompaction {
                    from_base_seq,
                    through_seq,
                } => {
                    if verify_compaction_cutover_rv(
                        false,
                        *base_seq,
                        through_seq,
                        settled_seq,
                        calls_settled_seq,
                        open_calls_count,
                        ambiguous_unreconciled,
                    )
                    .is_ok()
                    {
                        let (prior_summary, _) =
                            slice_events_for_active_window(cached_events, from_base_seq);
                        let slice: Vec<SessionEventRecord> = cached_events
                            .iter()
                            .filter(|e| {
                                e.thread_seq > from_base_seq
                                    && e.thread_seq <= through_seq
                                    && e.event_type != "session.compaction"
                            })
                            .cloned()
                            .collect();
                        let summary = match self
                            .compaction_summarizer
                            .summarize(&slice, prior_summary.as_deref())
                            .await
                        {
                            Ok(s) => s,
                            Err(_) => build_deterministic_compaction_summary(
                                &slice,
                                prior_summary.as_deref(),
                            ),
                        };
                        if self
                            .commit_compaction_with_retry(
                                key,
                                epoch,
                                base_seq,
                                applied_seq,
                                cached_events,
                                from_base_seq,
                                through_seq,
                                slice.len(),
                                summary,
                                "sync_compaction",
                            )
                            .await
                            .is_ok()
                        {
                            let _ = self
                                .storage
                                .delete_kv(COMPACTION_DRAFT_KV_NAMESPACE, &kv_key)
                                .await;
                            compacted_now = true;
                        }
                    }
                }
            }

            if compacted_now
                && let Some(mcp_port) = &self.mcp_port
                && mcp_port.advance_compaction_window(key, self.now_ms()).await
            {
                self.mcp_wake.notify_one();
                *mcp_ctx = self.load_mcp_context(key).await;
            }
        }

        // Deterministically restore `activated_tools` / `unlocked_tools` strictly from the active
        // post-compaction EventLog window (`thread_seq > base_seq`)!
        if let Some(mcp_port) = &self.mcp_port {
            let (_, active_for_mcp) = slice_events_for_active_window(cached_events, *base_seq);
            mcp_port.restore_activated_from_events(mcp_ctx, &active_for_mcp);
        }
    }

    /// Releases & tombstones the Environment Bond, appends `session.status_idle`, settles the
    /// thread head via fenced CAS #5, and optionally spawns a `HybridAsync` compaction draft.
    #[allow(clippy::too_many_arguments)]
    pub(super) async fn finalize_episode_settle(
        &self,
        key: &ThreadKey,
        epoch: u64,
        turn_id: &str,
        env_bond: &Arc<dyn EnvironmentSession>,
        effective_compaction: &CompactionPolicy,
        interrupted_by_seq: Option<u64>,
        applied_seq: &mut u64,
        consumed_input_seq: &mut u64,
        cached_events: &mut Vec<SessionEventRecord>,
    ) {
        let _ = env_bond.release_and_tombstone();
        let t_idle = self.now_ms();
        let idle_payload = if let Some(int_seq) = interrupted_by_seq {
            *consumed_input_seq = (*consumed_input_seq).max(int_seq);
            serde_json::json!({
                "turn_id": turn_id,
                "epoch": epoch,
                "owner_id": self.config.owner_id,
                "env_state": env_bond.lease_state_label(),
                "stop_reason": "interrupted",
                "interrupted_by_seq": int_seq,
            })
        } else {
            serde_json::json!({
                "turn_id": turn_id,
                "epoch": epoch,
                "owner_id": self.config.owner_id,
                "env_state": env_bond.lease_state_label(),
                "stop_reason": "end_turn",
            })
        };
        let idle_ev = NewEventInput {
            event_id: self.next_ev_id("idle"),
            event_type: "session.status_idle".to_string(),
            dedupe_key: None,
            payload: idle_payload,
            is_user_input: false,
            created_at_ms: t_idle,
        };
        let _ = self
            .commit_with_steering_refresh(
                key,
                epoch,
                applied_seq,
                cached_events,
                &[idle_ev],
                |seq| ThreadHeadPatch {
                    expected_applied_seq: seq,
                    next_settled_seq: None,
                    next_calls_settled_seq: Some(seq + 1),
                    next_consumed_input_seq: Some(*consumed_input_seq),
                    next_phase: "running".to_string(),
                    next_ready_kind: "none".to_string(),
                    next_wake_at_ms: None,
                    next_open_calls_count: 0,
                    next_active_turn_id: Some(turn_id.to_string()),
                    now_ms: t_idle,
                },
            )
            .await;

        let mut settled_head: Option<SessionThreadHead> = None;
        for _ in 0..3 {
            match self
                .storage
                .settle_thread(
                    key,
                    &self.config.owner_id,
                    epoch,
                    *applied_seq,
                    *consumed_input_seq,
                    t_idle + 1,
                )
                .await
            {
                Ok(h) => {
                    settled_head = Some(h);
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

        // Opt-in `HybridAsync` ONLY: spawn non-blocking background draft precomputation into
        // `kv_entries` once settled context crosses `soft_context_chars`.
        if effective_compaction.mode == CompactionMode::HybridAsync
            && let Some(ref sh) = settled_head
        {
            self.maybe_spawn_async_compaction_draft(key, sh, cached_events, effective_compaction)
                .await;
        }
    }
}
