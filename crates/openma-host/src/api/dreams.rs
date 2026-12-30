//! Official CMA Beta Dreams Memory Consolidation Routes (`INV-S32`, `INV-L32`).
//!
//! Backed cleanly outside the 16+2 Pure Kernel tables via `bonds` (`kind = "dream"`,
//! `endpoint = model.id`) and driven directly through the compiled ILVM Tokio adapter
//! (`dream_consolidation_v1_tokio::drive_tokio`):
//! - Strictly filters out redacted `memory_versions` (`INV-S12` -> zero PII resurrection!)
//! - Re-checks cancellation fence (`@check_cancel_fence`) immediately before writing output
//! - Enforces terminal-before-archive (`409` if `pending` or `running`)
//! - Supports both real Anthropic LLM curation (when `ANTHROPIC_API_KEY` set and non-local model)
//!   and deterministic offline deduplication/session-synthesis curation.

use std::sync::Mutex;

use axum::extract::{Path, Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use openma_core::dreams::{
    DREAM_BOND_KIND, DREAM_CURATOR_SYSTEM_PROMPT, DreamError, DreamInput, DreamMemoryDocument,
    DreamModel, DreamOutput, DreamOutputBehavior, DreamRecord, DreamSessionSummary, DreamStatus,
    DreamStringOpaques, DreamUsage, build_dream_curation_prompt, check_dream_invariants,
    deduplicate_and_merge_memories, parse_curated_memories_json, validate_dream_inputs,
};
use openma_core::env_layers::sha256_hex;
use openma_core::generated::dream_consolidation_v1 as drm;
use openma_core::pomdp::format_iso8601_ms;
use openma_core::protocol::{BondRecord, MemoryStoreRecord, UsageEventRecord};
use openma_storage::ThreadKey;
use serde::Deserialize;

use crate::generated::dream_consolidation_v1_tokio::{DreamConsolidationAsyncPort, drive_tokio};

use super::{AppState, json_error, map_storage_err, require_auth};

const DEFAULT_PAGE_SIZE: usize = 20;
const MAX_PAGE_SIZE: usize = 100;

fn bond_to_dream(b: &BondRecord) -> Option<DreamRecord> {
    if b.kind != DREAM_BOND_KIND {
        return None;
    }
    serde_json::from_value::<DreamRecord>(b.config.clone()).ok()
}

fn dream_to_bond(rec: &DreamRecord) -> BondRecord {
    BondRecord {
        workspace_id: rec.workspace_id.clone(),
        bond_id: rec.id.clone(),
        kind: DREAM_BOND_KIND.to_string(),
        endpoint: rec.model.id.clone(),
        config: serde_json::to_value(rec).unwrap_or_else(|_| serde_json::json!({})),
        status: if rec.archived_at_ms.is_some() {
            "archived".to_string()
        } else {
            rec.status.as_str().to_string()
        },
        created_at_ms: rec.created_at_ms,
        updated_at_ms: rec.updated_at_ms,
    }
}

fn dream_to_json(rec: &DreamRecord) -> serde_json::Value {
    serde_json::json!({
        "id": rec.id,
        "type": "dream",
        "workspace_id": rec.workspace_id,
        "status": rec.status.as_str(),
        "inputs": rec.inputs,
        "instructions": rec.instructions,
        "model": rec.model,
        "output_behavior": rec.output_behavior,
        "outputs": rec.outputs,
        "session_id": rec.session_id,
        "error": rec.error,
        "usage": rec.usage,
        "created_at": format_iso8601_ms(rec.created_at_ms),
        "ended_at": rec.ended_at_ms.map(format_iso8601_ms),
        "archived_at": rec.archived_at_ms.map(format_iso8601_ms),
    })
}

#[derive(Debug, Deserialize)]
#[serde(untagged)]
enum DreamModelInput {
    Id(String),
    Obj {
        id: String,
        #[serde(default)]
        speed: Option<String>,
    },
}

impl DreamModelInput {
    fn into_model(self) -> DreamModel {
        match self {
            Self::Id(id) => DreamModel { id, speed: None },
            Self::Obj { id, speed } => DreamModel { id, speed },
        }
    }
}

#[derive(Debug, Deserialize)]
pub(super) struct CreateDreamHttpReq {
    #[serde(default)]
    dream_id: Option<String>,
    inputs: Vec<DreamInput>,
    model: DreamModelInput,
    #[serde(default)]
    instructions: Option<String>,
    #[serde(default)]
    output_behavior: Option<DreamOutputBehavior>,
    /// Optional convenience flag: when `true`, executes consolidation synchronously inside `POST /v1/dreams`.
    #[serde(default)]
    auto_execute: bool,
}

#[derive(Debug, Default, Deserialize)]
pub(super) struct ListDreamsQuery {
    #[serde(default)]
    limit: Option<usize>,
    #[serde(default)]
    page: Option<String>,
    #[serde(default)]
    include_archived: Option<bool>,
    #[serde(default)]
    status: Option<String>,
}

async fn load_dream(
    state: &AppState,
    workspace_id: &str,
    dream_id: &str,
) -> Result<DreamRecord, Response> {
    match state.storage.get_bond(workspace_id, dream_id).await {
        Ok(Some(b)) => bond_to_dream(&b).ok_or_else(|| {
            json_error(
                StatusCode::NOT_FOUND,
                "not_found",
                format!("Dream `{dream_id}` was not found"),
            )
        }),
        Ok(None) => Err(json_error(
            StatusCode::NOT_FOUND,
            "not_found",
            format!("Dream `{dream_id}` was not found"),
        )),
        Err(e) => Err(map_storage_err(e)),
    }
}

/// Optional real Anthropic Messages curation when `ANTHROPIC_API_KEY` is configured and model is not local-demo/dedup.
async fn try_curate_with_anthropic(
    model_id: &str,
    memories: &[DreamMemoryDocument],
    sessions: &[DreamSessionSummary],
    instructions: Option<&str>,
) -> Result<Option<(Vec<DreamMemoryDocument>, DreamUsage)>, String> {
    let lower = model_id.to_ascii_lowercase();
    if lower.starts_with("local-demo") || lower == "dedup" || lower == "deterministic" {
        return Ok(None);
    }
    let Ok(api_key) = std::env::var("ANTHROPIC_API_KEY") else {
        return Ok(None);
    };
    if api_key.trim().is_empty() || !lower.contains("claude") {
        return Ok(None);
    }
    let base_url = std::env::var("ANTHROPIC_BASE_URL")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| "https://api.anthropic.com".to_string());
    let prompt = build_dream_curation_prompt(memories, sessions, instructions);
    let client = reqwest::Client::new();
    let resp = client
        .post(format!("{}/v1/messages", base_url.trim_end_matches('/')))
        .header("x-api-key", api_key)
        .header("anthropic-version", "2023-06-01")
        .json(&serde_json::json!({
            "model": model_id,
            "max_tokens": 8192,
            "system": DREAM_CURATOR_SYSTEM_PROMPT,
            "messages": [{ "role": "user", "content": prompt }],
        }))
        .send()
        .await
        .map_err(|e| format!("Anthropic Dream curator request failed: {e}"))?;
    if !resp.status().is_success() {
        let status = resp.status();
        let text = resp.text().await.unwrap_or_default();
        return Err(format!(
            "Anthropic Dream curator returned {status}: {}",
            &text[..text.len().min(300)]
        ));
    }
    let body: serde_json::Value = resp
        .json()
        .await
        .map_err(|e| format!("Anthropic Dream curator invalid JSON body: {e}"))?;
    let mut text = String::new();
    if let Some(arr) = body.get("content").and_then(|v| v.as_array()) {
        for blk in arr {
            if blk.get("type").and_then(|v| v.as_str()) == Some("text")
                && let Some(t) = blk.get("text").and_then(|v| v.as_str())
            {
                text.push_str(t);
            }
        }
    }
    let curated = parse_curated_memories_json(&text)?;
    let usage = DreamUsage {
        cache_creation_input_tokens: body["usage"]["cache_creation_input_tokens"]
            .as_u64()
            .unwrap_or(0),
        cache_read_input_tokens: body["usage"]["cache_read_input_tokens"]
            .as_u64()
            .unwrap_or(0),
        input_tokens: body["usage"]["input_tokens"].as_u64().unwrap_or(0),
        output_tokens: body["usage"]["output_tokens"].as_u64().unwrap_or(0),
    };
    Ok(Some((curated, usage)))
}

async fn execute_dream_record(
    state: &AppState,
    mut rec: DreamRecord,
) -> Result<DreamRecord, Response> {
    if rec.status != DreamStatus::Pending {
        return Ok(rec);
    }

    // Mark Running immediately so concurrent `/cancel` requests are visible to `@check_cancel_fence`.
    rec.status = DreamStatus::Running;
    rec.revision += 1;
    rec.updated_at_ms = state.now_ms();
    if let Err(e) = state.storage.upsert_bond(dream_to_bond(&rec)).await {
        return Err(map_storage_err(e));
    }

    struct DreamHostPort<'a> {
        state: &'a AppState,
        workspace_id: String,
        dream_id: String,
        inputs: Vec<DreamInput>,
        instructions: Option<String>,
        model_id: String,
        output_behavior: DreamOutputBehavior,
        loaded_memories: Mutex<Vec<DreamMemoryDocument>>,
        loaded_sessions: Mutex<Vec<DreamSessionSummary>>,
        usage: Mutex<DreamUsage>,
        output_store_id: Mutex<Option<String>>,
        error_msg: Mutex<Option<String>>,
    }

    impl DreamHostPort<'_> {
        fn set_err(&self, msg: String) {
            if let Ok(mut g) = self.error_msg.lock() {
                *g = Some(msg);
            }
        }
    }

    impl DreamConsolidationAsyncPort<DreamStringOpaques> for DreamHostPort<'_> {
        async fn execute(
            &self,
            effect: drm::Effect<DreamStringOpaques>,
            _fsm_state: &drm::DreamConsolidation<DreamStringOpaques>,
        ) -> drm::EffectOutcome<DreamStringOpaques> {
            match effect {
                drm::Effect::LoadNonRedactedInputs => {
                    let mut docs = Vec::new();
                    let mut summaries = Vec::new();
                    for inp in &self.inputs {
                        match inp {
                            DreamInput::MemoryStore { memory_store_id } => {
                                let store_opt = self
                                    .state
                                    .storage
                                    .get_memory_store(&self.workspace_id, memory_store_id)
                                    .await;
                                if !matches!(store_opt, Ok(Some(_))) {
                                    self.set_err(format!(
                                        "Input memory store `{memory_store_id}` was not found"
                                    ));
                                    return drm::EffectOutcome::LoadNonRedactedInputsOk(false);
                                }
                                let mems = match self
                                    .state
                                    .storage
                                    .list_memories(&self.workspace_id, memory_store_id)
                                    .await
                                {
                                    Ok(v) => v,
                                    Err(e) => {
                                        self.set_err(e.to_string());
                                        return drm::EffectOutcome::Rejected;
                                    }
                                };
                                for m in mems {
                                    if let Ok(Some((mem_rec, Some(head_ver)))) = self
                                        .state
                                        .storage
                                        .get_memory_by_id(
                                            &self.workspace_id,
                                            memory_store_id,
                                            &m.memory_id,
                                        )
                                        .await
                                    {
                                        // INV-S12 + INV-S32: Strictly exclude redacted tombstones!
                                        if head_ver.redacted_at_ms.is_some() {
                                            continue;
                                        }
                                        if let Some(content) = head_ver.inline_content
                                            && !content.is_empty()
                                        {
                                            docs.push(DreamMemoryDocument {
                                                path: mem_rec.path,
                                                content,
                                            });
                                        }
                                    }
                                }
                            }
                            DreamInput::Sessions { session_ids } => {
                                for sid in session_ids {
                                    let sess = match self
                                        .state
                                        .storage
                                        .get_session(&self.workspace_id, sid)
                                        .await
                                    {
                                        Ok(Some(s)) if s.status != "terminated" => s,
                                        _ => {
                                            self.set_err(format!(
                                                "Input session `{sid}` was not found"
                                            ));
                                            return drm::EffectOutcome::LoadNonRedactedInputsOk(
                                                false,
                                            );
                                        }
                                    };
                                    let title = sess
                                        .config
                                        .get("title")
                                        .and_then(|v| v.as_str())
                                        .map(str::to_string);
                                    let key = ThreadKey::new(&self.workspace_id, sid, "main");
                                    let evs = self
                                        .state
                                        .storage
                                        .list_thread_events(&key, 0)
                                        .await
                                        .unwrap_or_default();
                                    let mut excerpts = Vec::new();
                                    for ev in evs.into_iter().take(20) {
                                        if let Some(txt) =
                                            ev.payload.get("text").and_then(|v| v.as_str())
                                            && !txt.trim().is_empty()
                                        {
                                            excerpts.push(txt.trim().to_string());
                                        }
                                    }
                                    summaries.push(DreamSessionSummary {
                                        session_id: sid.clone(),
                                        title,
                                        excerpts,
                                    });
                                }
                            }
                        }
                    }
                    *self.loaded_memories.lock().expect("lock memories") = docs;
                    *self.loaded_sessions.lock().expect("lock sessions") = summaries;
                    drm::EffectOutcome::LoadNonRedactedInputsOk(true)
                }
                drm::Effect::CurateMemoryDocuments => {
                    let docs = self.loaded_memories.lock().expect("lock memories").clone();
                    let sess = self.loaded_sessions.lock().expect("lock sessions").clone();
                    match try_curate_with_anthropic(
                        &self.model_id,
                        &docs,
                        &sess,
                        self.instructions.as_deref(),
                    )
                    .await
                    {
                        Ok(Some((curated, u))) => {
                            *self.usage.lock().expect("lock usage") = u;
                            drm::EffectOutcome::CurateMemoryDocumentsOk(curated)
                        }
                        Ok(None) => {
                            let curated = deduplicate_and_merge_memories(
                                &docs,
                                &sess,
                                self.instructions.as_deref(),
                            );
                            drm::EffectOutcome::CurateMemoryDocumentsOk(curated)
                        }
                        Err(msg) => {
                            self.set_err(msg);
                            drm::EffectOutcome::Rejected
                        }
                    }
                }
                drm::Effect::CheckNotCanceled => {
                    // Authoritative storage re-read: canceled dream MUST NOT write output!
                    match self
                        .state
                        .storage
                        .get_bond(&self.workspace_id, &self.dream_id)
                        .await
                    {
                        Ok(Some(b)) => {
                            let still_running = bond_to_dream(&b)
                                .is_some_and(|d| d.status == DreamStatus::Running);
                            drm::EffectOutcome::CheckNotCanceledOk(still_running)
                        }
                        Ok(None) => drm::EffectOutcome::CheckNotCanceledOk(false),
                        Err(e) => {
                            self.set_err(e.to_string());
                            drm::EffectOutcome::Rejected
                        }
                    }
                }
                drm::Effect::WriteCuratedMemoryStore { batch } => {
                    let now = self.state.now_ms();
                    let target_store_id = match &self.output_behavior {
                        DreamOutputBehavior::UpdateExisting { memory_store_id } => {
                            match self
                                .state
                                .storage
                                .get_memory_store(&self.workspace_id, memory_store_id)
                                .await
                            {
                                Ok(Some(_)) => memory_store_id.clone(),
                                _ => {
                                    self.set_err(format!(
                                        "Output memory store `{memory_store_id}` was not found"
                                    ));
                                    return drm::EffectOutcome::Rejected;
                                }
                            }
                        }
                        DreamOutputBehavior::CreateNew => {
                            let new_id = self.state.next_id("ms");
                            let store = MemoryStoreRecord {
                                workspace_id: self.workspace_id.clone(),
                                store_id: new_id.clone(),
                                name: format!("Dream Output {}", self.dream_id),
                                description: Some(format!(
                                    "Curated memories generated by dream {}",
                                    self.dream_id
                                )),
                                created_at_ms: now,
                                updated_at_ms: now,
                            };
                            if let Err(e) = self.state.storage.create_memory_store(store).await {
                                self.set_err(e.to_string());
                                return drm::EffectOutcome::Rejected;
                            }
                            new_id
                        }
                    };

                    for doc in batch {
                        let existing_ver = self
                            .state
                            .storage
                            .get_memory_by_path(&self.workspace_id, &target_store_id, &doc.path)
                            .await
                            .ok()
                            .flatten()
                            .map(|(m, _)| m.version);
                        let mem_id = self.state.next_id("mem");
                        let ver_id = self.state.next_id("mver");
                        let sha = sha256_hex(doc.content.as_bytes());
                        if let Err(e) = self
                            .state
                            .storage
                            .write_memory_cas(
                                &self.workspace_id,
                                &target_store_id,
                                &mem_id,
                                &doc.path,
                                existing_ver,
                                &ver_id,
                                &doc.content,
                                &sha,
                                now,
                            )
                            .await
                        {
                            self.set_err(e.to_string());
                            return drm::EffectOutcome::Rejected;
                        }
                    }
                    *self.output_store_id.lock().expect("lock out_store") =
                        Some(target_store_id.clone());
                    drm::EffectOutcome::WriteCuratedMemoryStoreOk(target_store_id)
                }
                drm::Effect::PersistDreamCompleted { .. } => {
                    drm::EffectOutcome::PersistDreamCompletedOk(true)
                }
                drm::Effect::ProbeOutputCommitted => {
                    drm::EffectOutcome::ProbeOutputCommittedOk(false)
                }
                drm::Effect::PersistDreamArchived => drm::EffectOutcome::Rejected,
            }
        }
    }

    let port = DreamHostPort {
        state,
        workspace_id: rec.workspace_id.clone(),
        dream_id: rec.id.clone(),
        inputs: rec.inputs.clone(),
        instructions: rec.instructions.clone(),
        model_id: rec.model.id.clone(),
        output_behavior: rec.output_behavior.clone(),
        loaded_memories: Mutex::new(Vec::new()),
        loaded_sessions: Mutex::new(Vec::new()),
        usage: Mutex::new(DreamUsage::default()),
        output_store_id: Mutex::new(None),
        error_msg: Mutex::new(None),
    };

    let mut machine = drm::Machine::<DreamStringOpaques>::with_opaques();
    let _ = drive_tokio(
        &mut machine,
        drm::Input::StartExecuteDream,
        &port,
        16,
        drm::OnViolation::FailFast,
    )
    .await;

    let now = state.now_ms();
    match machine.state.status {
        drm::DreamStatus::Completed => {
            let out_id = port
                .output_store_id
                .lock()
                .expect("lock out")
                .clone()
                .unwrap_or_default();
            rec.status = DreamStatus::Completed;
            rec.outputs = vec![DreamOutput {
                kind: "memory_store".to_string(),
                memory_store_id: out_id,
            }];
            rec.usage = port.usage.lock().expect("lock usage").clone();
            rec.error = None;
            rec.ended_at_ms = Some(now);
            if rec.usage.input_tokens > 0 || rec.usage.output_tokens > 0 {
                let _ = state
                    .storage
                    .record_usage_event(UsageEventRecord {
                        workspace_id: rec.workspace_id.clone(),
                        usage_event_id: state.next_id("ue"),
                        session_id: rec.id.clone(),
                        thread_id: "dream".to_string(),
                        provider: "dream".to_string(),
                        model: rec.model.id.clone(),
                        input_tokens: rec.usage.input_tokens,
                        output_tokens: rec.usage.output_tokens,
                        cost_picodollars: 0,
                        created_at_ms: now,
                    })
                    .await;
            }
        }
        drm::DreamStatus::Canceled => {
            rec.status = DreamStatus::Canceled;
            rec.ended_at_ms = Some(now);
        }
        _ => {
            let msg = port
                .error_msg
                .lock()
                .ok()
                .and_then(|g| g.clone())
                .unwrap_or_else(|| "Dream consolidation failed".to_string());
            rec.status = DreamStatus::Failed;
            rec.error = Some(DreamError {
                error_type: "execution_error".to_string(),
                message: msg,
            });
            rec.ended_at_ms = Some(now);
        }
    }
    rec.revision += 1;
    rec.updated_at_ms = now;
    if let Err(msg) = check_dream_invariants(&rec) {
        return Err(json_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "dream_invariant_violation",
            msg,
        ));
    }
    if let Err(e) = state.storage.upsert_bond(dream_to_bond(&rec)).await {
        return Err(map_storage_err(e));
    }
    Ok(rec)
}

pub(super) async fn create_dream(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(req): Json<CreateDreamHttpReq>,
) -> Response {
    let principal = match require_auth(&state, &headers) {
        Ok(p) => p,
        Err(r) => return r,
    };
    let model = req.model.into_model();
    let output_behavior = req
        .output_behavior
        .unwrap_or(DreamOutputBehavior::CreateNew);
    if let Err(msg) = validate_dream_inputs(&req.inputs, &model, &output_behavior) {
        return json_error(StatusCode::BAD_REQUEST, "invalid_request", msg);
    }

    // Validate all referenced memory stores & sessions exist up front (404 if missing).
    for inp in &req.inputs {
        match inp {
            DreamInput::MemoryStore { memory_store_id } => {
                if !matches!(
                    state
                        .storage
                        .get_memory_store(&principal.workspace_id, memory_store_id)
                        .await,
                    Ok(Some(_))
                ) {
                    return json_error(
                        StatusCode::NOT_FOUND,
                        "not_found",
                        format!("Memory store `{memory_store_id}` was not found"),
                    );
                }
            }
            DreamInput::Sessions { session_ids } => {
                for sid in session_ids {
                    if !matches!(
                        state.storage.get_session(&principal.workspace_id, sid).await,
                        Ok(Some(s)) if s.status != "terminated"
                    ) {
                        return json_error(
                            StatusCode::NOT_FOUND,
                            "not_found",
                            format!("Session `{sid}` was not found"),
                        );
                    }
                }
            }
        }
    }
    if let DreamOutputBehavior::UpdateExisting {
        ref memory_store_id,
    } = output_behavior
        && !matches!(
            state
                .storage
                .get_memory_store(&principal.workspace_id, memory_store_id)
                .await,
            Ok(Some(_))
        )
    {
        return json_error(
            StatusCode::NOT_FOUND,
            "not_found",
            format!("Output memory store `{memory_store_id}` was not found"),
        );
    }

    let now = state.now_ms();
    let rec = DreamRecord {
        id: req
            .dream_id
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| state.next_id("drm")),
        workspace_id: principal.workspace_id,
        status: DreamStatus::Pending,
        inputs: req.inputs,
        instructions: req.instructions,
        model,
        output_behavior,
        outputs: Vec::new(),
        session_id: None,
        error: None,
        usage: DreamUsage::default(),
        revision: 1,
        created_at_ms: now,
        updated_at_ms: now,
        ended_at_ms: None,
        archived_at_ms: None,
    };
    if let Err(msg) = check_dream_invariants(&rec) {
        return json_error(StatusCode::BAD_REQUEST, "invalid_request", msg);
    }
    if let Err(e) = state.storage.upsert_bond(dream_to_bond(&rec)).await {
        return map_storage_err(e);
    }
    if req.auto_execute {
        match execute_dream_record(&state, rec).await {
            Ok(done) => (StatusCode::CREATED, Json(dream_to_json(&done))).into_response(),
            Err(r) => r,
        }
    } else {
        (StatusCode::CREATED, Json(dream_to_json(&rec))).into_response()
    }
}

pub(super) async fn list_dreams(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(query): Query<ListDreamsQuery>,
) -> Response {
    let principal = match require_auth(&state, &headers) {
        Ok(p) => p,
        Err(r) => return r,
    };
    let offset = match query.page.as_deref() {
        None => 0usize,
        Some(raw) => match raw.parse::<usize>() {
            Ok(v) => v,
            Err(_) => {
                return json_error(StatusCode::BAD_REQUEST, "invalid_request", "invalid page cursor");
            }
        },
    };
    let status_filter = match query.status.as_deref() {
        Some(s) if !s.trim().is_empty() => match DreamStatus::parse(s) {
            Ok(st) => Some(st),
            Err(msg) => return json_error(StatusCode::BAD_REQUEST, "invalid_request", msg),
        },
        _ => None,
    };
    let limit = query
        .limit
        .unwrap_or(DEFAULT_PAGE_SIZE)
        .clamp(1, MAX_PAGE_SIZE);
    let include_archived = query.include_archived.unwrap_or(false);

    let bonds = match state.storage.list_bonds(&principal.workspace_id).await {
        Ok(v) => v,
        Err(e) => return map_storage_err(e),
    };
    let mut dreams: Vec<DreamRecord> = bonds
        .iter()
        .filter_map(bond_to_dream)
        .filter(|d| include_archived || d.archived_at_ms.is_none())
        .filter(|d| status_filter.is_none_or(|st| d.status == st))
        .collect();
    dreams.sort_by(|a, b| {
        b.created_at_ms
            .cmp(&a.created_at_ms)
            .then_with(|| b.id.cmp(&a.id))
    });
    let total = dreams.len();
    let slice: Vec<serde_json::Value> = dreams
        .into_iter()
        .skip(offset)
        .take(limit)
        .map(|d| dream_to_json(&d))
        .collect();
    let next_page = if offset + slice.len() < total {
        Some((offset + slice.len()).to_string())
    } else {
        None
    };
    Json(serde_json::json!({ "data": slice, "next_page": next_page })).into_response()
}

pub(super) async fn get_dream(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(dream_id): Path<String>,
) -> Response {
    let principal = match require_auth(&state, &headers) {
        Ok(p) => p,
        Err(r) => return r,
    };
    match load_dream(&state, &principal.workspace_id, &dream_id).await {
        Ok(rec) => Json(dream_to_json(&rec)).into_response(),
        Err(r) => r,
    }
}

pub(super) async fn run_dream(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(dream_id): Path<String>,
) -> Response {
    let principal = match require_auth(&state, &headers) {
        Ok(p) => p,
        Err(r) => return r,
    };
    let rec = match load_dream(&state, &principal.workspace_id, &dream_id).await {
        Ok(r) => r,
        Err(r) => return r,
    };
    if rec.status != DreamStatus::Pending {
        return json_error(
            StatusCode::CONFLICT,
            "dream_not_pending",
            format!(
                "Dream `{dream_id}` cannot run from status `{}`",
                rec.status.as_str()
            ),
        );
    }
    match execute_dream_record(&state, rec).await {
        Ok(done) => Json(dream_to_json(&done)).into_response(),
        Err(r) => r,
    }
}

pub(super) async fn cancel_dream(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(dream_id): Path<String>,
) -> Response {
    let principal = match require_auth(&state, &headers) {
        Ok(p) => p,
        Err(r) => return r,
    };
    let mut rec = match load_dream(&state, &principal.workspace_id, &dream_id).await {
        Ok(r) => r,
        Err(r) => return r,
    };
    if rec.status == DreamStatus::Canceled {
        return Json(dream_to_json(&rec)).into_response();
    }
    if rec.status.is_terminal() {
        return json_error(
            StatusCode::CONFLICT,
            "dream_terminal",
            format!(
                "Dream `{dream_id}` cannot be canceled from status `{}`",
                rec.status.as_str()
            ),
        );
    }
    if rec.status == DreamStatus::Pending {
        let mut m = drm::Machine::<DreamStringOpaques>::with_opaques();
        let _ = m.step(drm::Input::StartCancelPending);
        if let Err((id, msg)) = m.check_invariants() {
            return json_error(StatusCode::CONFLICT, id, msg);
        }
    }
    let now = state.now_ms();
    rec.status = DreamStatus::Canceled;
    rec.ended_at_ms = Some(now);
    rec.revision += 1;
    rec.updated_at_ms = now;
    if let Err(msg) = check_dream_invariants(&rec) {
        return json_error(StatusCode::CONFLICT, "dream_invariant_violation", msg);
    }
    if let Err(e) = state.storage.upsert_bond(dream_to_bond(&rec)).await {
        return map_storage_err(e);
    }
    Json(dream_to_json(&rec)).into_response()
}

pub(super) async fn archive_dream(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(dream_id): Path<String>,
) -> Response {
    let principal = match require_auth(&state, &headers) {
        Ok(p) => p,
        Err(r) => return r,
    };
    let mut rec = match load_dream(&state, &principal.workspace_id, &dream_id).await {
        Ok(r) => r,
        Err(r) => return r,
    };
    if rec.archived_at_ms.is_some() {
        return Json(dream_to_json(&rec)).into_response();
    }
    if !rec.status.is_terminal() {
        return json_error(
            StatusCode::CONFLICT,
            "dream_not_terminal",
            format!("Dream `{dream_id}` must be terminal before it is archived"),
        );
    }

    // Drive `archive_dream` through compiled ILVM Tokio adapter (`INV-S32`).
    let out_ref = rec.outputs.first().map(|o| o.memory_store_id.clone());
    let output_written = rec.status == DreamStatus::Completed && out_ref.is_some();
    let init_state = drm::DreamConsolidation::<DreamStringOpaques> {
        status: match rec.status {
            DreamStatus::Completed => drm::DreamStatus::Completed,
            DreamStatus::Failed => drm::DreamStatus::Failed,
            DreamStatus::Canceled => drm::DreamStatus::Canceled,
            DreamStatus::Pending => drm::DreamStatus::Pending,
            DreamStatus::Running => drm::DreamStatus::Running,
        },
        exec_phase: drm::ExecPhase::Settled,
        archived: false,
        cancel_requested: rec.status == DreamStatus::Canceled,
        redacted_leaked: false,
        inputs_loaded: output_written,
        curation_ready: output_written,
        output_written,
        ambiguous_write: false,
        terminal_rank: 1,
        archived_rank: 0,
        output_writes: u64::from(output_written),
        curated_batch: if output_written { Some(Vec::new()) } else { None },
        output_store: if output_written { out_ref } else { None },
    };
    let mut machine = drm::Machine::from_state(init_state);

    let now = state.now_ms();
    rec.archived_at_ms = Some(now);
    rec.revision += 1;
    rec.updated_at_ms = now;

    struct ArchiveDreamPort<'a> {
        state: &'a AppState,
        rec: DreamRecord,
    }
    impl DreamConsolidationAsyncPort<DreamStringOpaques> for ArchiveDreamPort<'_> {
        async fn execute(
            &self,
            effect: drm::Effect<DreamStringOpaques>,
            _s: &drm::DreamConsolidation<DreamStringOpaques>,
        ) -> drm::EffectOutcome<DreamStringOpaques> {
            match effect {
                drm::Effect::PersistDreamArchived => {
                    if check_dream_invariants(&self.rec).is_err() {
                        return drm::EffectOutcome::Rejected;
                    }
                    match self.state.storage.upsert_bond(dream_to_bond(&self.rec)).await {
                        Ok(_) => drm::EffectOutcome::PersistDreamArchivedOk(true),
                        Err(_) => drm::EffectOutcome::Rejected,
                    }
                }
                _ => drm::EffectOutcome::Rejected,
            }
        }
    }

    let port = ArchiveDreamPort {
        state: &state,
        rec: rec.clone(),
    };
    match drive_tokio(
        &mut machine,
        drm::Input::StartArchiveDream,
        &port,
        8,
        drm::OnViolation::FailFast,
    )
    .await
    {
        Ok(out) if matches!(out.finished, Some(Ok(()))) => Json(dream_to_json(&rec)).into_response(),
        Ok(_) | Err(_) => json_error(
            StatusCode::CONFLICT,
            "dream_archive_failed",
            "failed to archive dream",
        ),
    }
}
