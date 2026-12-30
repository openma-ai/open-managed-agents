//! External tool orchestration: MCP catalog warmup, hot-wait/reconcile for external
//! tool calls, built-in memory store operations, speculative prefetch staging, and
//! parallel `ScoreboardDag` local action bundles.

use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;
use std::time::{Duration, Instant};

use openma_core::bonds::{ServerToolRequest, ServerToolResponse};
use openma_core::metering::{MemoryAuditOp, normalize_memory_path, verify_memory_audit_rv};
use openma_core::pomdp::{
    Action, ActionEffectClass, Observation, ScoreboardDag, SpeculativePrefetchKey,
    infer_action_scope,
};
use openma_core::protocol::SessionEventRecord;
use openma_storage::prefetch::PrefetchStagingPort;
use openma_storage::{NewEventInput, StorageError, ThreadHeadPatch, ThreadKey};
use sha2::{Digest, Sha256};
use tokio::sync::watch;
use tokio::task::JoinSet;

use super::EpisodeController;
use super::helpers::{
    external_result_to_observation, is_external_result_event, now_ms_raw, wait_lease_lost,
};
use crate::doorbell::DoorbellFrame;
use crate::ports::{EnvironmentSession, McpCatalogSnapshot};

impl EpisodeController {
    pub(super) async fn load_mcp_context(&self, key: &ThreadKey) -> McpCatalogSnapshot {
        let Some(mcp_port) = &self.mcp_port else {
            return McpCatalogSnapshot::default();
        };
        mcp_port
            .load_thread_catalog(
                key,
                self.now_ms(),
                self.config.mcp_warmup_grace_window,
                &self.mcp_wake,
                &self.mcp_ready_notify,
            )
            .await
    }

    pub(super) async fn hot_wait_for_external_results_batch(
        &self,
        key: &ThreadKey,
        call_ids: &[String],
        after_seq: u64,
        mut doorbell_rx: tokio::sync::broadcast::Receiver<DoorbellFrame>,
        lease_lost_rx: &mut watch::Receiver<bool>,
    ) -> Result<BTreeMap<String, SessionEventRecord>, ()> {
        let target: BTreeSet<&str> = call_ids.iter().map(String::as_str).collect();
        let mut collected: BTreeMap<String, SessionEventRecord> = BTreeMap::new();
        let deadline = Instant::now() + self.config.hot_wait_window;

        loop {
            if let Ok(evs) = self.storage.list_thread_events(key, after_seq).await {
                for ev in evs {
                    if is_external_result_event(&ev.event_type)
                        && let Some(cid) = ev.payload.get("call_id").and_then(|v| v.as_str())
                        && target.contains(cid)
                    {
                        collected.entry(cid.to_string()).or_insert(ev);
                    }
                }
            }
            if collected.len() == target.len() {
                return Ok(collected);
            }
            let Some(remaining) = deadline.checked_duration_since(Instant::now()) else {
                return Ok(collected);
            };
            let poll_wait = remaining.min(Duration::from_millis(25));
            tokio::select! {
                _ = wait_lease_lost(lease_lost_rx) => return Err(()),
                res = doorbell_rx.recv() => {
                    if let Ok(DoorbellFrame::Canonical(ev)) = res
                        && ev.thread_id == key.thread_id
                        && is_external_result_event(&ev.event_type)
                        && let Some(cid) = ev.payload.get("call_id").and_then(|v| v.as_str())
                        && target.contains(cid)
                    {
                        collected.entry(cid.to_string()).or_insert(ev);
                        if collected.len() == target.len() {
                            return Ok(collected);
                        }
                    }
                }
                _ = tokio::time::sleep(poll_wait) => {}
            }
        }
    }

    pub(super) async fn hot_wait_for_external_result(
        &self,
        key: &ThreadKey,
        call_id: &str,
        after_seq: u64,
        doorbell_rx: tokio::sync::broadcast::Receiver<DoorbellFrame>,
        lease_lost_rx: &mut watch::Receiver<bool>,
    ) -> Result<Option<SessionEventRecord>, ()> {
        let mut map = self
            .hot_wait_for_external_results_batch(
                key,
                &[call_id.to_string()],
                after_seq,
                doorbell_rx,
                lease_lost_rx,
            )
            .await?;
        Ok(map.remove(call_id))
    }

    /// Reconciles any `user.mcp_tool_result` / `user.custom_tool_result` that arrived during
    /// Cold Hibernation (or crash recovery) and has not yet produced an `agent.mcp_tool_result`.
    #[allow(clippy::too_many_arguments)]
    pub(super) async fn reconcile_pending_external_results(
        &self,
        key: &ThreadKey,
        epoch: u64,
        turn_id: &str,
        applied_seq: &mut u64,
        consumed_input_seq: &mut u64,
        cached_events: &mut Vec<SessionEventRecord>,
    ) -> Result<bool, StorageError> {
        let mut produced_agent_results = BTreeSet::new();
        let mut pending_uses: BTreeMap<String, (String, String, bool)> = BTreeMap::new();
        for ev in cached_events.iter() {
            if ev.event_type == "agent.mcp_tool_result" || ev.event_type == "agent.tool_result" {
                if let Some(cid) = ev.payload.get("call_id").and_then(|v| v.as_str()) {
                    produced_agent_results.insert(cid.to_string());
                }
            } else if ev.event_type == "agent.mcp_tool_use" {
                if let Some(cid) = ev.payload.get("call_id").and_then(|v| v.as_str()) {
                    let srv = ev
                        .payload
                        .get("server_name")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .to_string();
                    let tool = ev
                        .payload
                        .get("tool_name")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .to_string();
                    pending_uses.insert(cid.to_string(), (srv, tool, true));
                }
            } else if ev.event_type == "agent.custom_tool_use" {
                if let Some(cid) = ev.payload.get("call_id").and_then(|v| v.as_str()) {
                    let tool = ev
                        .payload
                        .get("name")
                        .or_else(|| ev.payload.get("tool_name"))
                        .and_then(|v| v.as_str())
                        .unwrap_or("custom_tool")
                        .to_string();
                    pending_uses.insert(cid.to_string(), (String::new(), tool, false));
                }
            }
        }

        let arrived: Vec<SessionEventRecord> = cached_events
            .iter()
            .filter(|ev| {
                is_external_result_event(&ev.event_type)
                    && ev
                        .payload
                        .get("call_id")
                        .and_then(|v| v.as_str())
                        .map(|cid| {
                            pending_uses.contains_key(cid) && !produced_agent_results.contains(cid)
                        })
                        .unwrap_or(false)
            })
            .cloned()
            .collect();

        let mut saw_ambiguous = false;
        if arrived.is_empty() {
            return Ok(false);
        }
        // Coalesce all arrived external results into ONE atomic runner commit!
        let t_res = self.now_ms();
        let mut agent_res_evs: Vec<NewEventInput> = Vec::with_capacity(arrived.len());
        for res_ev in arrived {
            let call_id = res_ev
                .payload
                .get("call_id")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let (server_name, tool_name, is_mcp) = pending_uses
                .get(&call_id)
                .cloned()
                .unwrap_or_else(|| (String::new(), "tool".to_string(), true));
            *consumed_input_seq = (*consumed_input_seq).max(res_ev.thread_seq);

            let obs = external_result_to_observation(&call_id, &res_ev.payload);
            if matches!(obs, Observation::Ambiguous { .. }) {
                saw_ambiguous = true;
            }
            let obs_json = serde_json::to_value(&obs).unwrap_or(serde_json::Value::Null);
            if is_mcp {
                agent_res_evs.push(NewEventInput {
                    event_id: self.next_ev_id("mcp_res"),
                    event_type: "agent.mcp_tool_result".to_string(),
                    dedupe_key: Some(format!("agent_mcp_res:{call_id}")),
                    payload: serde_json::json!({
                        "call_id": call_id,
                        "server_name": server_name,
                        "tool_name": tool_name,
                        "observation": obs_json
                    }),
                    is_user_input: false,
                    created_at_ms: t_res,
                });
            } else {
                agent_res_evs.push(NewEventInput {
                    event_id: self.next_ev_id("tr"),
                    event_type: "agent.tool_result".to_string(),
                    dedupe_key: Some(format!("res:{call_id}")),
                    payload: serde_json::json!({
                        "call_id": call_id,
                        "name": tool_name,
                        "observation": obs_json
                    }),
                    is_user_input: false,
                    created_at_ms: t_res,
                });
            }
        }
        let batch_len = agent_res_evs.len() as u64;
        self.commit_with_steering_refresh(
            key,
            epoch,
            applied_seq,
            cached_events,
            &agent_res_evs,
            |seq| ThreadHeadPatch {
                expected_applied_seq: seq,
                next_settled_seq: None,
                next_calls_settled_seq: Some(seq + batch_len),
                next_consumed_input_seq: Some(*consumed_input_seq),
                next_phase: "running".to_string(),
                next_ready_kind: "none".to_string(),
                next_wake_at_ms: None,
                next_open_calls_count: 0,
                next_active_turn_id: Some(turn_id.to_string()),
                now_ms: t_res,
            },
        )
        .await?;
        Ok(saw_ambiguous)
    }

    /// Fail-closed crash recovery for Write-Ahead Logged `Pragmatic` / `ExternalMutating`
    /// `agent.tool_use` events that never received an `agent.tool_result` because the prior
    /// controller crashed or lost its lease mid-execution (Issue #775 / `INV-S2`).
    /// Emits `Observation::Ambiguous` so `DeterministicShield` forbids blind side-effect replay
    /// while permitting `Epistemic` inspection to disambiguate state.
    #[allow(clippy::too_many_arguments)]
    pub(super) async fn reconcile_orphaned_pragmatic_tool_uses(
        &self,
        key: &ThreadKey,
        epoch: u64,
        turn_id: &str,
        applied_seq: &mut u64,
        consumed_input_seq: &mut u64,
        cached_events: &mut Vec<SessionEventRecord>,
    ) -> Result<bool, StorageError> {
        let mut closed_call_ids = BTreeSet::new();
        let mut pragmatic_uses: Vec<(String, String)> = Vec::new();
        for ev in cached_events.iter() {
            if ev.event_type == "agent.tool_result" || is_external_result_event(&ev.event_type) {
                if let Some(cid) = ev.payload.get("call_id").and_then(|v| v.as_str()) {
                    closed_call_ids.insert(cid.to_string());
                }
            } else if ev.event_type == "agent.tool_use" {
                let cls = ev
                    .payload
                    .get("effect_class")
                    .and_then(|v| serde_json::from_value::<ActionEffectClass>(v.clone()).ok())
                    .unwrap_or(ActionEffectClass::Pragmatic);
                if cls != ActionEffectClass::Epistemic
                    && let Some(cid) = ev.payload.get("call_id").and_then(|v| v.as_str())
                {
                    let name = ev
                        .payload
                        .get("name")
                        .and_then(|v| v.as_str())
                        .unwrap_or("tool")
                        .to_string();
                    pragmatic_uses.push((cid.to_string(), name));
                }
            }
        }

        let orphaned: Vec<(String, String)> = pragmatic_uses
            .into_iter()
            .filter(|(cid, _)| !closed_call_ids.contains(cid))
            .collect();
        if orphaned.is_empty() {
            return Ok(false);
        }

        let t_now = self.now_ms();
        let mut res_evs = Vec::with_capacity(orphaned.len());
        for (call_id, name) in orphaned {
            let obs = Observation::Ambiguous {
                action_id: call_id.clone(),
                reason: format!(
                    "controller failover while pragmatic tool `{name}` was in-flight (INV-S2 fail-closed; do not blindly replay)"
                ),
            };
            let obs_json = serde_json::to_value(&obs).unwrap_or(serde_json::Value::Null);
            res_evs.push(NewEventInput {
                event_id: self.next_ev_id("tr"),
                event_type: "agent.tool_result".to_string(),
                dedupe_key: Some(format!("res:{call_id}")),
                payload: serde_json::json!({
                    "call_id": call_id,
                    "name": name,
                    "observation": obs_json,
                    "recovered_from_wal": true,
                }),
                is_user_input: false,
                created_at_ms: t_now,
            });
        }
        let res_len = res_evs.len() as u64;
        self.commit_with_steering_refresh(
            key,
            epoch,
            applied_seq,
            cached_events,
            &res_evs,
            |seq| ThreadHeadPatch {
                expected_applied_seq: seq,
                next_settled_seq: None,
                next_calls_settled_seq: Some(seq + res_len),
                next_consumed_input_seq: Some(*consumed_input_seq),
                next_phase: "running".to_string(),
                next_ready_kind: "none".to_string(),
                next_wake_at_ms: None,
                next_open_calls_count: 0,
                next_active_turn_id: Some(turn_id.to_string()),
                now_ms: t_now,
            },
        )
        .await?;
        Ok(true)
    }


    pub(super) async fn execute_memory_tool_action(
        &self,
        key: &ThreadKey,
        memory_store_id: Option<&str>,
        action: &Action,
    ) -> Observation {
        let Some(store_id) = memory_store_id else {
            return Observation::Deterministic {
                action_id: action.id.clone(),
                payload: serde_json::json!({
                    "ok": false,
                    "error": "no memory_store_id configured on this session"
                }),
                cost_picodollars: 0,
            };
        };
        let payload = match action.kind.as_str() {
            "memory_list" => match self.storage.list_memories(&key.workspace_id, store_id).await {
                Ok(items) => serde_json::json!({ "ok": true, "store_id": store_id, "memories": items }),
                Err(e) => serde_json::json!({ "ok": false, "error": e.to_string() }),
            },
            "memory_read" => {
                let raw_path = action.params.get("path").and_then(|v| v.as_str()).unwrap_or("");
                match normalize_memory_path(raw_path) {
                    Err(e) => serde_json::json!({ "ok": false, "error": e }),
                    Ok(path) => match self
                        .storage
                        .get_memory_by_path(&key.workspace_id, store_id, &path)
                        .await
                    {
                        Ok(Some((mem, head_ver))) => serde_json::json!({
                            "ok": true,
                            "memory": mem,
                            "content": head_ver.as_ref().and_then(|v| v.inline_content.clone()),
                            "redacted_at_ms": head_ver.as_ref().and_then(|v| v.redacted_at_ms),
                            "version_id": head_ver.as_ref().map(|v| v.version_id.clone()),
                        }),
                        Ok(None) => serde_json::json!({ "ok": false, "error": "not_found", "path": path }),
                        Err(e) => serde_json::json!({ "ok": false, "error": e.to_string() }),
                    },
                }
            }
            "memory_write" => {
                let raw_path = action.params.get("path").and_then(|v| v.as_str()).unwrap_or("");
                let content = action
                    .params
                    .get("content")
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                let expected_version = action
                    .params
                    .get("expected_version")
                    .and_then(|v| v.as_u64());
                match normalize_memory_path(raw_path) {
                    Err(e) => serde_json::json!({ "ok": false, "error": e }),
                    Ok(path) => {
                        let _ = verify_memory_audit_rv(MemoryAuditOp::WriteVersion);
                        let mut h = Sha256::new();
                        h.update(content.as_bytes());
                        let sha = hex::encode(h.finalize());
                        let mem_id = self.next_ev_id("mem");
                        let ver_id = self.next_ev_id("mver");
                        match self
                            .storage
                            .write_memory_cas(
                                &key.workspace_id,
                                store_id,
                                &mem_id,
                                &path,
                                expected_version,
                                &ver_id,
                                content,
                                &sha,
                                self.now_ms(),
                            )
                            .await
                        {
                            Ok((mem, ver)) => serde_json::json!({
                                "ok": true,
                                "memory": mem,
                                "version_id": ver.version_id
                            }),
                            Err(StorageError::CasConflict { detail, .. }) => serde_json::json!({
                                "ok": false,
                                "error": "cas_conflict",
                                "detail": detail
                            }),
                            Err(e) => serde_json::json!({ "ok": false, "error": e.to_string() }),
                        }
                    }
                }
            }
            _ => serde_json::json!({ "ok": false, "error": "unsupported memory action" }),
        };
        Observation::Deterministic {
            action_id: action.id.clone(),
            payload,
            cost_picodollars: 0,
        }
    }

    pub(super) async fn execute_server_tool_action(
        &self,
        key: &ThreadKey,
        action: &Action,
    ) -> Observation {
        let Some(port) = &self.server_tool_port else {
            return Observation::Deterministic {
                action_id: action.id.clone(),
                payload: serde_json::json!({
                    "ok": false,
                    "code": "server_tool_bond_unavailable",
                    "error": format!("server tool '{}' requires ServerToolBondPort", action.kind),
                }),
                cost_picodollars: 0,
            };
        };
        let allowed_hosts = action
            .params
            .get("allowed_hosts")
            .and_then(|v| v.as_array())
            .map(|arr| {
                arr.iter()
                    .filter_map(|v| v.as_str().map(str::to_string))
                    .collect()
            })
            .unwrap_or_default();
        let req = ServerToolRequest {
            call_id: action.id.clone(),
            tool_name: action.kind.clone(),
            workspace_id: key.workspace_id.clone(),
            session_id: key.session_id.clone(),
            allowed_hosts,
            input: action.params.clone(),
        };
        match port.invoke(req).await {
            ServerToolResponse::Ok { output, metadata } => Observation::Deterministic {
                action_id: action.id.clone(),
                payload: serde_json::json!({ "ok": true, "output": output, "metadata": metadata }),
                cost_picodollars: 0,
            },
            ServerToolResponse::Denied { reason } => Observation::Deterministic {
                action_id: action.id.clone(),
                payload: serde_json::json!({ "ok": false, "code": "denied", "error": reason }),
                cost_picodollars: 0,
            },
            ServerToolResponse::Failed { message, retryable } => Observation::Deterministic {
                action_id: action.id.clone(),
                payload: serde_json::json!({ "ok": false, "code": "failed", "retryable": retryable, "error": message }),
                cost_picodollars: 0,
            },
            ServerToolResponse::Ambiguous { reason } => Observation::Ambiguous {
                action_id: action.id.clone(),
                reason,
            },
        }
    }

    pub(super) async fn execute_code_mode_action(
        &self,
        key: &ThreadKey,
        epoch: u64,
        action: &Action,
    ) -> Observation {
        let Some(port) = &self.code_mode_port else {
            return Observation::Deterministic {
                action_id: action.id.clone(),
                payload: serde_json::json!({
                    "ok": false,
                    "code": "code_mode_bond_unavailable",
                    "error": "code_mode requires CodeModeBondPort",
                }),
                cost_picodollars: 0,
            };
        };
        let run_id = action
            .params
            .get("run_id")
            .and_then(|v| v.as_str())
            .unwrap_or(&action.id);
        let script_source = action
            .params
            .get("script")
            .or_else(|| action.params.get("code"))
            .or_else(|| action.params.get("source"))
            .and_then(|v| v.as_str())
            .unwrap_or("");
        match port
            .run_script_step(
                key,
                run_id,
                script_source,
                &self.config.owner_id,
                epoch,
                self.now_ms(),
            )
            .await
        {
            Ok(val) => Observation::Deterministic {
                action_id: action.id.clone(),
                payload: serde_json::json!({ "ok": true, "result": val }),
                cost_picodollars: 0,
            },
            Err(err) => Observation::Deterministic {
                action_id: action.id.clone(),
                payload: serde_json::json!({ "ok": false, "error": err }),
                cost_picodollars: 0,
            },
        }
    }

    pub(super) async fn execute_env_action_with_prefetch(
        &self,
        key: &ThreadKey,
        env_bond: &Arc<dyn EnvironmentSession>,
        action: &Action,
    ) -> Observation {
        execute_env_action_with_prefetch_shared(
            key,
            env_bond,
            &self.prefetch,
            action,
            self.config.command_timeout,
            self.config.enable_speculative_prefetch,
        )
        .await
    }

    pub(super) async fn execute_local_scoreboard_bundle(
        &self,
        key: &ThreadKey,
        env_bond: &Arc<dyn EnvironmentSession>,
        mcp_ctx: &mut McpCatalogSnapshot,
        actions: &[Action],
        dag: &ScoreboardDag,
    ) -> Vec<(usize, Observation)> {
        // Optional Ring 4 (`hS`) opt-in fast path for opaque serialized multi-bash batches:
        // zero overhead when disabled (returns `None` immediately).
        let all_serialized_bash = actions.len() > 1
            && actions.iter().all(|a| a.kind == "bash")
            && dag.nodes.iter().skip(1).all(|n| n.depends_on_mask != 0);
        if all_serialized_bash
            && let Some(spec_obs) = env_bond
                .try_execute_speculative_bash_batch(actions, self.config.command_timeout)
                .await
        {
            self.prefetch
                .bump_write_epoch(&key.workspace_id, &key.session_id)
                .await;
            return spec_obs.into_iter().enumerate().collect();
        }

        let max_conc = self.config.max_tool_concurrency.max(1);
        let mut results: BTreeMap<usize, Observation> = BTreeMap::new();

        for chunk in 0..dag.chunk_count {
            let mut completed_mask = 0u64;
            let mut in_flight_mask = 0u64;
            let mut aborted_mask = 0u64;
            let mut join_set: JoinSet<(usize, u8, Observation)> = JoinSet::new();

            loop {
                // 1. Launch every newly ready action up to `max_conc` (true critical-path Scoreboard!).
                let ready =
                    dag.ready_indices_in_chunk(chunk, completed_mask, in_flight_mask, aborted_mask);
                for idx in ready {
                    let action = &actions[idx];
                    let local_bit = dag.nodes[idx].local_bit;
                    if action.kind == "tool_search" {
                        // `tool_search` is `ExclusiveEpoch`, so `join_set` is empty when it becomes ready.
                        let query = action
                            .params
                            .get("query")
                            .and_then(|v| v.as_str())
                            .unwrap_or("");
                        let limit = action
                            .params
                            .get("limit")
                            .and_then(|v| v.as_u64())
                            .unwrap_or(5) as usize;
                        let unlocked = self
                            .mcp_port
                            .as_ref()
                            .map(|p| p.search_tools(mcp_ctx, query, limit))
                            .unwrap_or_default();
                        let obs = Observation::Deterministic {
                            action_id: action.id.clone(),
                            payload: serde_json::json!({
                                "query": query,
                                "matches": unlocked,
                                "activated_tools": mcp_ctx.activated_tools
                            }),
                            cost_picodollars: 0,
                        };
                        results.insert(idx, obs);
                        completed_mask |= 1u64 << local_bit;
                        continue;
                    }
                    if matches!(action.kind.as_str(), "web_fetch" | "web_search") {
                        if join_set.len() >= max_conc {
                            break;
                        }
                        in_flight_mask |= 1u64 << local_bit;
                        let key_c = key.clone();
                        let st_port = self.server_tool_port.clone();
                        let act_c = action.clone();
                        join_set.spawn(async move {
                            let obs = if let Some(port) = st_port {
                                let req = ServerToolRequest {
                                    call_id: act_c.id.clone(),
                                    tool_name: act_c.kind.clone(),
                                    workspace_id: key_c.workspace_id.clone(),
                                    session_id: key_c.session_id.clone(),
                                    allowed_hosts: Vec::new(),
                                    input: act_c.params.clone(),
                                };
                                match port.invoke(req).await {
                                    ServerToolResponse::Ok { output, metadata } => {
                                        Observation::Deterministic {
                                            action_id: act_c.id.clone(),
                                            payload: serde_json::json!({ "ok": true, "output": output, "metadata": metadata }),
                                            cost_picodollars: 0,
                                        }
                                    }
                                    ServerToolResponse::Denied { reason } => {
                                        Observation::Deterministic {
                                            action_id: act_c.id.clone(),
                                            payload: serde_json::json!({ "ok": false, "code": "denied", "error": reason }),
                                            cost_picodollars: 0,
                                        }
                                    }
                                    ServerToolResponse::Failed { message, retryable } => {
                                        Observation::Deterministic {
                                            action_id: act_c.id.clone(),
                                            payload: serde_json::json!({ "ok": false, "code": "failed", "retryable": retryable, "error": message }),
                                            cost_picodollars: 0,
                                        }
                                    }
                                    ServerToolResponse::Ambiguous { reason } => {
                                        Observation::Ambiguous {
                                            action_id: act_c.id.clone(),
                                            reason,
                                        }
                                    }
                                }
                            } else {
                                Observation::Deterministic {
                                    action_id: act_c.id.clone(),
                                    payload: serde_json::json!({
                                        "ok": false,
                                        "code": "server_tool_bond_unavailable",
                                        "error": format!("server tool '{}' requires ServerToolBondPort", act_c.kind),
                                    }),
                                    cost_picodollars: 0,
                                }
                            };
                            (idx, local_bit, obs)
                        });
                        continue;
                    }
                    if join_set.len() >= max_conc {
                        break;
                    }
                    in_flight_mask |= 1u64 << local_bit;
                    let key_c = key.clone();
                    let env_c = Arc::clone(env_bond);
                    let pf_c = Arc::clone(&self.prefetch);
                    let act_c = action.clone();
                    let timeout = self.config.command_timeout;
                    let enable_pf = self.config.enable_speculative_prefetch;
                    join_set.spawn(async move {
                        let obs = execute_env_action_with_prefetch_shared(
                            &key_c, &env_c, &pf_c, &act_c, timeout, enable_pf,
                        )
                        .await;
                        (idx, local_bit, obs)
                    });
                }

                // 2. Await first completion and immediately drain any co-finished siblings so newly
                //    unblocked critical-path dependents launch with zero extra turn delay!
                let Some(first) = join_set.join_next().await else {
                    if dag
                        .ready_indices_in_chunk(chunk, completed_mask, in_flight_mask, aborted_mask)
                        .is_empty()
                    {
                        break;
                    }
                    continue;
                };
                let mut done_batch = Vec::new();
                if let Ok(item) = first {
                    done_batch.push(item);
                }
                while let Some(next) = join_set.try_join_next() {
                    if let Ok(item) = next {
                        done_batch.push(item);
                    }
                }
                for (idx, local_bit, obs) in done_batch {
                    let bit = 1u64 << local_bit;
                    in_flight_mask &= !bit;
                    completed_mask |= bit;
                    if matches!(obs, Observation::Ambiguous { .. }) {
                        aborted_mask |= dag.post_ambiguous_abort_mask(chunk, local_bit);
                    }
                    results.insert(idx, obs);
                }
            }
        }

        // Canonical `call_id` order (`BTreeMap` ordered by original action index).
        results.into_iter().collect()
    }

}

pub(super) async fn execute_env_action_with_prefetch_shared(
    key: &ThreadKey,
    env_bond: &Arc<dyn EnvironmentSession>,
    prefetch: &Arc<dyn PrefetchStagingPort>,
    action: &Action,
    timeout: Duration,
    enable_prefetch: bool,
) -> Observation {
    let scope = infer_action_scope(action);
    let is_pure_epistemic = action.effect_class == ActionEffectClass::Epistemic
        && !scope.is_mutating()
        && matches!(
            action.kind.as_str(),
            "read_file" | "list_dir" | "grep_search" | "glob_files" | "bash"
        );

    if enable_prefetch && is_pure_epistemic {
        let epoch = prefetch
            .current_write_epoch(&key.workspace_id, &key.session_id)
            .await;
        let pf_key = SpeculativePrefetchKey::new(
            &key.workspace_id,
            &key.session_id,
            epoch,
            "env",
            &action.kind,
            &action.params,
        );
        if let Some(cached) = prefetch
            .wait_for_ready(&pf_key, now_ms_raw(), Duration::from_millis(250))
            .await
            && let Ok(mut obs) = serde_json::from_value::<Observation>(cached)
        {
            // Rebind `action_id` cleanly in case a retried turn hit the exact same epoch-valid read.
            match &mut obs {
                Observation::Deterministic { action_id, .. }
                | Observation::Noisy { action_id, .. }
                | Observation::Ambiguous { action_id, .. } => {
                    *action_id = action.id.clone();
                }
                _ => {}
            }
            return obs;
        }
    }

    let obs = env_bond.step_async(action, timeout).await;
    if !is_pure_epistemic {
        prefetch
            .bump_write_epoch(&key.workspace_id, &key.session_id)
            .await;
    }
    obs
}

