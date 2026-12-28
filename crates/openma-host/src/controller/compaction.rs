//! Dual-mode thread compaction (`SyncOnly` / `HybridAsync`) and post-compaction
//! ILVM `cold_offload_pipeline_v1` active-prefix offload (`INV-S10`, `INV-S14`, `INV-S18`).

use std::sync::Arc;

use async_trait::async_trait;
use openma_core::pomdp::{
    COMPACTION_DRAFT_KV_NAMESPACE, CompactionCheckpoint, CompactionDraft, CompactionPolicy,
    build_deterministic_compaction_summary, compaction_draft_kv_key, estimate_window_chars,
    extract_latest_compaction_checkpoint, find_safe_compaction_cut_seq,
    has_unreconciled_ambiguous_in_events, slice_events_for_active_window,
};
use openma_core::pomdp::tiering::TieringOperation;
use openma_core::protocol::{SessionEventRecord, SessionThreadHead};
use openma_storage::{NewEventInput, StorageError, ThreadKey};

use super::EpisodeController;
use super::helpers::now_ms_raw;

/// `HybridAsync` (background draft precomputation into `kv_entries` at `soft_context_chars`).
#[async_trait]
pub trait CompactionSummarizer: Send + Sync {
    async fn summarize(
        &self,
        slice: &[SessionEventRecord],
        prior_summary: Option<&str>,
    ) -> Result<String, String>;
}

/// Zero-cost deterministic summarizer (`build_deterministic_compaction_summary`).
#[derive(Debug, Default)]
pub struct DeterministicCompactionSummarizer;

#[async_trait]
impl CompactionSummarizer for DeterministicCompactionSummarizer {
    async fn summarize(
        &self,
        slice: &[SessionEventRecord],
        prior_summary: Option<&str>,
    ) -> Result<String, String> {
        Ok(build_deterministic_compaction_summary(slice, prior_summary))
    }
}


impl EpisodeController {
    #[allow(clippy::too_many_arguments)]
    pub(super) async fn commit_compaction_with_retry(
        &self,
        key: &ThreadKey,
        epoch: u64,
        base_seq: &mut u64,
        applied_seq: &mut u64,
        cached_events: &mut Vec<SessionEventRecord>,
        from_base_seq: u64,
        through_seq: u64,
        compacted_events: usize,
        summary: String,
        mode_tag: &str,
    ) -> Result<(), StorageError> {
        let t_now = self.now_ms();
        // Embed deterministic `CompactionCheckpoint` inside `session.compaction` so offloading
        // or deleting compacted history (`<= base_seq`) never resets cumulative session budget
        // or window metadata.
        let prior_cp = extract_latest_compaction_checkpoint(cached_events).unwrap_or_default();
        let slice_steps = cached_events
            .iter()
            .filter(|e| {
                e.thread_seq > from_base_seq
                    && e.thread_seq <= through_seq
                    && matches!(
                        e.event_type.as_str(),
                        "agent.tool_result" | "agent.mcp_tool_result" | "agent.tool_ambiguous"
                    )
            })
            .count() as u64;
        let checkpoint = CompactionCheckpoint {
            cumulative_spent_steps: prior_cp.cumulative_spent_steps.saturating_add(slice_steps),
            cumulative_spent_cost_picodollars: prior_cp.cumulative_spent_cost_picodollars,
            mcp_window_gen: prior_cp.mcp_window_gen.max(1).saturating_add(1),
            active_options: prior_cp.active_options,
        };
        let cmp_ev = NewEventInput {
            event_id: self.next_ev_id("cmp"),
            event_type: "session.compaction".to_string(),
            dedupe_key: Some(format!("cmp:{from_base_seq}:{through_seq}")),
            payload: serde_json::json!({
                "from_base_seq": from_base_seq,
                "compacted_through_seq": through_seq,
                "compacted_events": compacted_events,
                "mode": mode_tag,
                "summary": summary,
                "checkpoint": checkpoint,
            }),
            is_user_input: false,
            created_at_ms: t_now,
        };
        for _ in 0..3 {
            match self
                .storage
                .commit_compaction_cutover(
                    key,
                    &self.config.owner_id,
                    epoch,
                    *applied_seq,
                    from_base_seq,
                    through_seq,
                    &cmp_ev,
                    t_now,
                )
                .await
            {
                Ok((next_head, committed)) => {
                    *base_seq = next_head.base_seq;
                    *applied_seq = next_head.applied_seq;
                    cached_events.push(committed.clone());
                    self.doorbell.publish(&[committed]).await;
                    // Best-effort post-compaction Active Partial Offload (`archived_seq <= base_seq`):
                    // immediately offloads settled compacted prefix to S3/R2/LocalFS and GCs hot SQL
                    // while keeping the active inference window `(base_seq, applied_seq]` 100% hot!
                    if self.config.auto_offload_on_compaction
                        && next_head.base_seq > next_head.archived_seq
                        && let Some(blobs) = &self.blob_store
                    {
                        let _ = crate::cold_offload_driver::offload_thread_via_ilvm(
                            Arc::clone(&self.storage),
                            Arc::clone(blobs),
                            Arc::clone(&self.manifest_cache),
                            key.clone(),
                            TieringOperation::ActivePrefixOffload,
                            self.now_ms(),
                        )
                        .await;
                    }
                    return Ok(());
                }
                Err(StorageError::CasConflict { .. }) => {
                    let prev = *applied_seq;
                    let fresh = self.storage.read_head(key).await?;
                    if fresh.base_seq != from_base_seq
                        || fresh.open_calls_count > 0
                        || through_seq > fresh.settled_seq.min(fresh.calls_settled_seq)
                    {
                        return Err(StorageError::CasConflict {
                            entity: "session_threads",
                            detail: "compaction cutover preconditions shifted during steering retry"
                                .to_string(),
                        });
                    }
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
            detail: "compaction cutover exhausted CAS retries".to_string(),
        })
    }

    pub(super) async fn maybe_spawn_async_compaction_draft(
        &self,
        key: &ThreadKey,
        settled_head: &SessionThreadHead,
        cached_events: &[SessionEventRecord],
        policy: &CompactionPolicy,
    ) {
        if settled_head.open_calls_count > 0
            || has_unreconciled_ambiguous_in_events(cached_events, settled_head.base_seq)
        {
            return;
        }
        let (prior_summary, active_events) =
            slice_events_for_active_window(cached_events, settled_head.base_seq);
        let window_chars = estimate_window_chars(prior_summary.as_deref(), &active_events);
        if window_chars < policy.soft_context_chars {
            return;
        }
        let Some(through_seq) = find_safe_compaction_cut_seq(
            cached_events,
            settled_head.base_seq,
            settled_head.settled_seq,
            settled_head.calls_settled_seq,
            settled_head.open_calls_count,
            false,
            policy.keep_recent_events,
        ) else {
            return;
        };

        let kv_key = compaction_draft_kv_key(&key.workspace_id, &key.session_id, &key.thread_id);
        let now = self.now_ms();
        if let Ok(Some(existing)) = self
            .storage
            .get_kv(COMPACTION_DRAFT_KV_NAMESPACE, &kv_key, now)
            .await
            && let Ok(d) = serde_json::from_value::<CompactionDraft>(existing)
            && d.from_base_seq == settled_head.base_seq
            && d.through_seq >= through_seq
        {
            return;
        }

        let from_base_seq = settled_head.base_seq;
        let slice: Vec<SessionEventRecord> = cached_events
            .iter()
            .filter(|e| {
                e.thread_seq > from_base_seq
                    && e.thread_seq <= through_seq
                    && e.event_type != "session.compaction"
            })
            .cloned()
            .collect();
        if slice.is_empty() {
            return;
        }

        let storage = Arc::clone(&self.storage);
        let summarizer = Arc::clone(&self.compaction_summarizer);
        let draft_ttl_ms = policy.draft_ttl_ms;
        tokio::spawn(async move {
            let summary = match summarizer.summarize(&slice, prior_summary.as_deref()).await {
                Ok(s) => s,
                Err(_) => build_deterministic_compaction_summary(&slice, prior_summary.as_deref()),
            };
            let created_at_ms = now_ms_raw();
            let draft = CompactionDraft {
                from_base_seq,
                through_seq,
                compacted_events: slice.len(),
                summary,
                created_at_ms,
            };
            if let Ok(val) = serde_json::to_value(&draft) {
                let _ = storage
                    .put_kv(
                        COMPACTION_DRAFT_KV_NAMESPACE,
                        &kv_key,
                        &val,
                        created_at_ms + draft_ttl_ms,
                    )
                    .await;
            }
        });
    }

}
