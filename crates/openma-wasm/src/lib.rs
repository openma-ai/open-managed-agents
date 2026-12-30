//! Universal WebAssembly Core-MVP ABI wrapper over the pure Ring 1 `openma-core` kernel.
//!
//! Keeps `crates/openma-core` 100% `#![forbid(unsafe_code)]` and strictly free of outer Bond
//! private tables, while exposing a single JSON-over-linear-memory entrypoint
//! (`openma_alloc`, `openma_dealloc`, `openma_dispatch`) callable from TypeScript
//! (Node/Bun/Browser/Cloudflare Workers), Python (`wasmtime`), and Go (`wazero`).

use std::alloc::{Layout, alloc, dealloc};

use openma_core::env_layers::{
    EnvLayerPlanRequest, EnvironmentBuildRecord, EnvironmentBuildStatus,
    apply_environment_build_transition, plan_environment_layer_stack, render_buildkit_dockerfile,
};
use openma_core::generated::event_log_tiering_v1 as elt;
use openma_core::generated::model_stream_protocol_v1 as msp;
use openma_core::generated::speculative_prefetch_v1 as sp;
use openma_core::generated::thread_event_log_v1 as tel;
use openma_core::llm::{
    LlmRequestConfig, LlmWireProvider, build_llm_http_request, compile_time_llm_preset,
    get_compiled_model, parse_llm_http_response, query_compiled_models,
};
use openma_core::metering::{
    WhiteBoxPricingTable, WorkspaceQuotaPolicy, evaluate_workspace_quota,
};
use openma_core::pomdp::{
    Action, Belief, Budget, History, Priors, Proposal, ScoreboardDag, ShieldLevel,
    TrajectoryFormat, classify_action_effect_and_scope, cold_zstd_enabled,
    project_session_trajectory, reduce_stateless_step, zstd_compress_frame, zstd_decompress_all,
};
use openma_core::protocol::{
    AgentRecord, SessionEventRecord, SessionRecord, SessionWatermarkVector, UsageEventRecord,
};
use openma_core::schema::{SqlDialect, try_render_v2_kernel_ddl};
use openma_core::tools::{
    ToolOutputSpillPolicy, apply_exact_edit, apply_patch_to_files, evaluate_tool_output_spill,
    parse_patch, slice_file_lines,
};
use openma_core::workflows::{
    WorkflowRunRecord, WorkflowRunTransition, apply_workflow_run_transition,
};
use serde::Deserialize;

#[derive(Debug, Deserialize)]
#[serde(tag = "op", rename_all = "snake_case")]
enum WasmRequest {
    ReduceStatelessStep {
        episode_id: String,
        lease_epoch: u64,
        shield_level: ShieldLevel,
        budget: Budget,
        history: History,
        #[serde(default)]
        priors: Priors,
        proposal: Proposal,
    },
    RenderKernelDdl {
        dialect: String,
    },
    AdvanceWatermark {
        watermarks: SessionWatermarkVector,
        thread_id: String,
        seq: u64,
    },
    EncodeOpaquePage {
        watermarks: SessionWatermarkVector,
    },
    DecodeOpaquePage {
        page: String,
    },
    BuildLlmRequest {
        config: LlmRequestConfig,
        belief: Belief,
    },
    ParseLlmResponse {
        provider: String,
        model: String,
        #[serde(default)]
        step_index: usize,
        belief: Belief,
        content_type: String,
        body: String,
    },
    PlanScoreboardDag {
        actions: Vec<Action>,
    },
    ClassifyActionScope {
        kind: String,
        params: serde_json::Value,
        #[serde(default = "default_true")]
        trust_readonly_mcp_hint: bool,
    },
    ZstdCompressFrame {
        data_b64: String,
    },
    ZstdDecompressFrame {
        compressed_b64: String,
    },
    PlanEnvLayers {
        request: EnvLayerPlanRequest,
    },
    RenderEnvDockerfile {
        plan: openma_core::env_layers::EnvLayerStackPlan,
    },
    RenderSandboxNativeRecipe {
        plan: openma_core::env_layers::EnvLayerStackPlan,
    },
    EvaluateEgressPolicy {
        policy: openma_core::egress::EnvironmentNetworkPolicy,
        #[serde(default)]
        mcp_hosts: Vec<String>,
        #[serde(default)]
        forward_rules: Vec<openma_core::egress::VaultForwardRule>,
        target: String,
    },
    TransitionEnvBuild {
        build: EnvironmentBuildRecord,
        next_status: String,
        #[serde(default)]
        artifact_ref: Option<String>,
        #[serde(default)]
        secrets_scrubbed: Option<bool>,
        #[serde(default)]
        error_message: Option<String>,
        now_ms: i64,
    },
    EvaluateWorkspaceQuota {
        policy: WorkspaceQuotaPolicy,
        spent_cost_picodollars: u64,
        spent_total_tokens: u64,
        active_sessions: u64,
        #[serde(default)]
        projected_additional_cost_picodollars: u64,
    },
    EstimateTurnCost {
        #[serde(default)]
        pricing: WhiteBoxPricingTable,
        provider: String,
        model: String,
        input_tokens: u64,
        output_tokens: u64,
        #[serde(default)]
        cache_read_input_tokens: u64,
        #[serde(default)]
        cache_creation_input_tokens: u64,
    },
    TransitionWorkflowRun {
        run: WorkflowRunRecord,
        transition: WorkflowRunTransition,
        now_ms: i64,
    },
    ListModels {
        #[serde(default)]
        after_id: Option<String>,
        #[serde(default)]
        before_id: Option<String>,
        #[serde(default)]
        limit: Option<usize>,
        #[serde(default)]
        lifecycle: Option<Vec<String>>,
    },
    GetModel {
        model_id: String,
    },
    ProjectTrajectory {
        session: SessionRecord,
        #[serde(default)]
        agent: Option<AgentRecord>,
        #[serde(default)]
        events: Vec<SessionEventRecord>,
        #[serde(default)]
        usage_events: Vec<UsageEventRecord>,
        #[serde(default)]
        format: Option<String>,
    },
    EvaluateToolSpill {
        raw: String,
        call_id: String,
        spill_dir: String,
        #[serde(default)]
        policy: ToolOutputSpillPolicy,
    },
    SliceFileLines {
        content: String,
        path: String,
        #[serde(default)]
        start_line: Option<usize>,
        #[serde(default)]
        end_line: Option<usize>,
        #[serde(default)]
        policy: ToolOutputSpillPolicy,
    },
    ApplyExactEdit {
        content: String,
        old_string: String,
        new_string: String,
        #[serde(default)]
        replace_all: bool,
    },
    ParsePatch {
        patch: String,
    },
    ApplyPatchToFiles {
        patch: String,
        #[serde(default)]
        existing_files: std::collections::BTreeMap<String, String>,
    },
    BuildCapabilities,
    RunKernelIlvmParitySuite,
}

fn b64_encode(input: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(input.len().div_ceil(3) * 4);
    for chunk in input.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = if chunk.len() > 1 { chunk[1] as u32 } else { 0 };
        let b2 = if chunk.len() > 2 { chunk[2] as u32 } else { 0 };
        let n = (b0 << 16) | (b1 << 8) | b2;
        out.push(TABLE[((n >> 18) & 63) as usize] as char);
        out.push(TABLE[((n >> 12) & 63) as usize] as char);
        if chunk.len() > 1 {
            out.push(TABLE[((n >> 6) & 63) as usize] as char);
        } else {
            out.push('=');
        }
        if chunk.len() > 2 {
            out.push(TABLE[(n & 63) as usize] as char);
        } else {
            out.push('=');
        }
    }
    out
}

fn b64_decode(input: &str) -> Result<Vec<u8>, String> {
    let mut vals = Vec::with_capacity(input.len());
    let mut pad = 0usize;
    for b in input.bytes() {
        if b.is_ascii_whitespace() {
            continue;
        }
        if b == b'=' {
            pad += 1;
            vals.push(0u8);
            continue;
        }
        if pad > 0 {
            return Err("invalid base64 padding".to_string());
        }
        let v = match b {
            b'A'..=b'Z' => b - b'A',
            b'a'..=b'z' => b - b'a' + 26,
            b'0'..=b'9' => b - b'0' + 52,
            b'+' | b'-' => 62,
            b'/' | b'_' => 63,
            _ => return Err("invalid base64 character".to_string()),
        };
        vals.push(v);
    }
    if vals.len() % 4 != 0 || pad > 2 {
        return Err("invalid base64 length".to_string());
    }
    let mut out = Vec::with_capacity((vals.len() / 4) * 3);
    for (idx, chunk) in vals.as_chunks::<4>().0.iter().enumerate() {
        let is_last = (idx + 1) * 4 == vals.len();
        let n = ((chunk[0] as u32) << 18)
            | ((chunk[1] as u32) << 12)
            | ((chunk[2] as u32) << 6)
            | (chunk[3] as u32);
        out.push(((n >> 16) & 0xff) as u8);
        if !is_last || pad < 2 {
            out.push(((n >> 8) & 0xff) as u8);
        }
        if !is_last || pad == 0 {
            out.push((n & 0xff) as u8);
        }
    }
    Ok(out)
}

fn default_true() -> bool {
    true
}

fn parse_dialect(raw: &str) -> Result<SqlDialect, String> {
    match raw {
        "postgres" | "pg" => Ok(SqlDialect::Postgres),
        "mysql" => Ok(SqlDialect::Mysql),
        "sqlite" => Ok(SqlDialect::Sqlite),
        "d1" => Ok(SqlDialect::D1),
        other => Err(format!("unknown dialect `{other}`")),
    }
}

/// Canonical Ring 1 `thread_event_log` ILVM cross-language parity scenario executed
/// identically in Rust/WASM, TypeScript, Python 3, and Go 1.27.
fn run_kernel_ilvm_parity_suite() -> serde_json::Value {
    let mut t = tel::Machine::new();
    let mut t_port = tel::InMemoryPort::new();
    let _ = tel::drive_with_port(&mut t, tel::Input::StartAppendUserInput, &mut t_port, 8);
    let _ = tel::drive_with_port(&mut t, tel::Input::StartAcquireLease, &mut t_port, 8);
    let _ = tel::drive_with_port(&mut t, tel::Input::StartAppendUserInput, &mut t_port, 8);
    let _ = tel::drive_with_port(&mut t, tel::Input::StartSettleTurn, &mut t_port, 8);

    let mut broken_t = tel::ThreadEventLog::initial();
    broken_t.applied_seq = 2;
    broken_t.last_input_seq = 2;
    broken_t.consumed_input_seq = 1;
    broken_t.phase = tel::ThreadPhase::Idle;
    broken_t.lease = tel::LeaseState::Free;
    broken_t.ready_kind = tel::ReadyKind::NotReady;
    let tel_rejected = tel::check_state_invariants(&broken_t)
        .err()
        .map(|(id, _)| id)
        .unwrap_or("");

    let mut broken_sp = sp::SpeculativePrefetch::initial();
    broken_sp.stream_phase = sp::StreamPhase::Closed;
    broken_sp.streams_started = 1;
    broken_sp.streams_settled = 1;
    broken_sp.env_write_epoch = 2;
    broken_sp.draft_epoch = 1;
    broken_sp.canonical_commits = 1;
    broken_sp.slot_state = sp::SlotState::Promoted;
    let sp_rejected = sp::check_state_invariants(&broken_sp)
        .err()
        .map(|(id, _)| id)
        .unwrap_or("");

    let mut broken_msp = msp::ModelStreamProtocol::initial();
    broken_msp.attempts = 1;
    broken_msp.closed_rank = 1;
    broken_msp.phase = msp::StreamPhase::FailedTerminal;
    broken_msp.finish = msp::FinishClass::TruncatedLength;
    broken_msp.tool_buf = msp::ToolBufferState::CompleteValidated;
    broken_msp.dispatched_actions = true;
    let msp_rejected = msp::check_state_invariants(&broken_msp)
        .err()
        .map(|(id, _)| id)
        .unwrap_or("");

    let mut broken_elt = elt::EventLogTiering::initial();
    broken_elt.applied_seq = 2;
    broken_elt.settled_seq = 2;
    broken_elt.base_seq = 2;
    broken_elt.oss_uploaded_seq = 1;
    broken_elt.archived_seq = 1;
    broken_elt.hot_floor_seq = 2;
    broken_elt.gc_runs = 1;
    let elt_rejected = elt::check_state_invariants(&broken_elt)
        .err()
        .map(|(id, _)| id)
        .unwrap_or("");

    serde_json::json!({
        "phase": format!("{:?}", t.state.phase),
        "ready_kind": format!("{:?}", t.state.ready_kind),
        "applied_seq": t.state.applied_seq,
        "last_input_seq": t.state.last_input_seq,
        "consumed_input_seq": t.state.consumed_input_seq,
        "anti_vacuity_rejected": tel_rejected,
        "speculative_prefetch_anti_vacuity_rejected": sp_rejected,
        "model_stream_anti_vacuity_rejected": msp_rejected,
        "event_log_tiering_anti_vacuity_rejected": elt_rejected,
        "enabled_llm_providers": LlmWireProvider::enabled_providers(),
        "enabled_ddl_dialects": SqlDialect::enabled_dialects(),
        "cold_zstd": cold_zstd_enabled(),
        "preset_llm": compile_time_llm_preset(),
    })
}

pub fn handle_json_request(input: &str) -> String {
    let req: WasmRequest = match serde_json::from_str(input) {
        Ok(r) => r,
        Err(e) => {
            return serde_json::json!({ "ok": false, "error": format!("invalid request: {e}") })
                .to_string();
        }
    };
    let result = match req {
        WasmRequest::ReduceStatelessStep {
            episode_id,
            lease_epoch,
            shield_level,
            budget,
            history,
            priors,
            proposal,
        } => {
            let transition = reduce_stateless_step(
                episode_id,
                lease_epoch,
                shield_level,
                budget,
                &history,
                &priors,
                proposal,
            );
            serde_json::json!({ "ok": true, "result": transition })
        }
        WasmRequest::RenderKernelDdl { dialect } => match parse_dialect(&dialect) {
            Ok(d) => match try_render_v2_kernel_ddl(d) {
                Ok(stmts) => serde_json::json!({ "ok": true, "result": { "statements": stmts } }),
                Err(err) => serde_json::json!({ "ok": false, "error": err }),
            },
            Err(err) => serde_json::json!({ "ok": false, "error": err }),
        },
        WasmRequest::AdvanceWatermark {
            mut watermarks,
            thread_id,
            seq,
        } => match watermarks.advance(&thread_id, seq) {
            Ok(()) => serde_json::json!({ "ok": true, "result": watermarks }),
            Err(err) => serde_json::json!({ "ok": false, "error": err }),
        },
        WasmRequest::EncodeOpaquePage { watermarks } => {
            serde_json::json!({ "ok": true, "result": { "page": watermarks.encode_opaque_page() } })
        }
        WasmRequest::DecodeOpaquePage { page } => {
            match SessionWatermarkVector::decode_opaque_page(&page) {
                Ok(wm) => serde_json::json!({ "ok": true, "result": wm }),
                Err(err) => serde_json::json!({ "ok": false, "error": err }),
            }
        }
        WasmRequest::BuildLlmRequest { config, belief } => {
            match build_llm_http_request(&config, &belief) {
                Ok((http_request, _registry)) => {
                    serde_json::json!({ "ok": true, "result": { "http_request": http_request } })
                }
                Err(err) => serde_json::json!({ "ok": false, "error": err }),
            }
        }
        WasmRequest::ParseLlmResponse {
            provider,
            model,
            step_index,
            belief,
            content_type,
            body,
        } => match parse_llm_http_response(&provider, &model, step_index, &belief, &content_type, &body) {
            Ok(out) => serde_json::json!({ "ok": true, "result": out }),
            Err(err) => serde_json::json!({ "ok": false, "error": err }),
        },
        WasmRequest::PlanScoreboardDag { actions } => {
            let dag = ScoreboardDag::build(&actions);
            let waves = dag.topological_waves();
            let prefetch_prefix = dag.leading_epistemic_prefetch_indices();
            serde_json::json!({
                "ok": true,
                "result": {
                    "dag": dag,
                    "waves": waves,
                    "leading_epistemic_prefetch_indices": prefetch_prefix,
                }
            })
        }
        WasmRequest::ClassifyActionScope {
            kind,
            params,
            trust_readonly_mcp_hint,
        } => {
            let (effect_class, scope) =
                classify_action_effect_and_scope(&kind, &params, trust_readonly_mcp_hint);
            serde_json::json!({
                "ok": true,
                "result": {
                    "effect_class": effect_class,
                    "scope": scope,
                }
            })
        }
        WasmRequest::ZstdCompressFrame { data_b64 } => match b64_decode(&data_b64) {
            Ok(raw) => match zstd_compress_frame(&raw) {
                Ok(compressed) => serde_json::json!({
                    "ok": true,
                    "result": {
                        "compressed_b64": b64_encode(&compressed),
                        "compressed_bytes": compressed.len(),
                        "decompressed_bytes": raw.len(),
                    }
                }),
                Err(err) => serde_json::json!({ "ok": false, "error": err }),
            },
            Err(err) => serde_json::json!({ "ok": false, "error": err }),
        },
        WasmRequest::ZstdDecompressFrame { compressed_b64 } => match b64_decode(&compressed_b64) {
            Ok(compressed) => match zstd_decompress_all(&compressed) {
                Ok(raw) => serde_json::json!({
                    "ok": true,
                    "result": {
                        "data_b64": b64_encode(&raw),
                        "decompressed_bytes": raw.len(),
                    }
                }),
                Err(err) => serde_json::json!({ "ok": false, "error": err }),
            },
            Err(err) => serde_json::json!({ "ok": false, "error": err }),
        },
        WasmRequest::PlanEnvLayers { request } => match plan_environment_layer_stack(&request) {
            Ok(plan) => serde_json::json!({ "ok": true, "result": plan }),
            Err(err) => serde_json::json!({ "ok": false, "error": err }),
        },
        WasmRequest::RenderEnvDockerfile { plan } => {
            serde_json::json!({ "ok": true, "result": { "dockerfile": render_buildkit_dockerfile(&plan) } })
        }
        WasmRequest::RenderSandboxNativeRecipe { plan } => {
            serde_json::json!({
                "ok": true,
                "result": openma_core::env_layers::render_sandbox_native_recipe(&plan)
            })
        }
        WasmRequest::EvaluateEgressPolicy {
            policy,
            mcp_hosts,
            forward_rules,
            target,
        } => {
            let res = openma_core::egress::evaluate_egress_policy(
                &policy,
                &mcp_hosts,
                &forward_rules,
                &target,
                false,
            );
            serde_json::json!({ "ok": true, "result": res })
        }
        WasmRequest::TransitionEnvBuild {
            mut build,
            next_status,
            artifact_ref,
            secrets_scrubbed,
            error_message,
            now_ms,
        } => match EnvironmentBuildStatus::parse(&next_status) {
            Ok(parsed_status) => match apply_environment_build_transition(
                &mut build,
                parsed_status,
                artifact_ref,
                secrets_scrubbed,
                error_message,
                now_ms,
            ) {
                Ok(()) => serde_json::json!({ "ok": true, "result": build }),
                Err(err) => serde_json::json!({ "ok": false, "error": err }),
            },
            Err(err) => serde_json::json!({ "ok": false, "error": err }),
        },
        WasmRequest::EvaluateWorkspaceQuota {
            policy,
            spent_cost_picodollars,
            spent_total_tokens,
            active_sessions,
            projected_additional_cost_picodollars,
        } => {
            let decision = evaluate_workspace_quota(
                &policy,
                spent_cost_picodollars,
                spent_total_tokens,
                active_sessions,
                projected_additional_cost_picodollars,
            );
            serde_json::json!({ "ok": true, "result": decision })
        }
        WasmRequest::EstimateTurnCost {
            pricing,
            provider,
            model,
            input_tokens,
            output_tokens,
            cache_read_input_tokens,
            cache_creation_input_tokens,
        } => {
            let rate_card = pricing.resolve_rate_card(&provider, &model);
            let cost_picodollars = pricing.estimate_turn_cost_picodollars(
                &provider,
                &model,
                input_tokens,
                output_tokens,
                cache_read_input_tokens,
                cache_creation_input_tokens,
            );
            serde_json::json!({
                "ok": true,
                "result": {
                    "cost_picodollars": cost_picodollars,
                    "rate_card": rate_card,
                }
            })
        }
        WasmRequest::TransitionWorkflowRun {
            mut run,
            transition,
            now_ms,
        } => match apply_workflow_run_transition(&mut run, transition, now_ms) {
            Ok(()) => serde_json::json!({ "ok": true, "result": run }),
            Err(err) => serde_json::json!({ "ok": false, "error": err }),
        },
        WasmRequest::ListModels {
            after_id,
            before_id,
            limit,
            lifecycle,
        } => {
            let page = query_compiled_models(
                after_id.as_deref(),
                before_id.as_deref(),
                limit,
                lifecycle.as_deref(),
            );
            serde_json::json!({ "ok": true, "result": page })
        }
        WasmRequest::GetModel { model_id } => match get_compiled_model(&model_id) {
            Some(card) => serde_json::json!({ "ok": true, "result": card }),
            None => serde_json::json!({ "ok": false, "error": "model_not_found" }),
        },
        WasmRequest::ProjectTrajectory {
            session,
            agent,
            events,
            usage_events,
            format,
        } => match TrajectoryFormat::parse(format.as_deref()) {
            Ok(fmt) => {
                let projected = project_session_trajectory(
                    &session,
                    agent.as_ref(),
                    &events,
                    &usage_events,
                    fmt,
                );
                serde_json::json!({ "ok": true, "result": projected })
            }
            Err(err) => serde_json::json!({ "ok": false, "error": err }),
        },
        WasmRequest::EvaluateToolSpill {
            raw,
            call_id,
            spill_dir,
            policy,
        } => {
            let decision = evaluate_tool_output_spill(&raw, &call_id, &spill_dir, &policy);
            serde_json::json!({ "ok": true, "result": decision })
        }
        WasmRequest::SliceFileLines {
            content,
            path,
            start_line,
            end_line,
            policy,
        } => {
            let sliced = slice_file_lines(&content, &path, start_line, end_line, &policy);
            serde_json::json!({ "ok": true, "result": sliced })
        }
        WasmRequest::ApplyExactEdit {
            content,
            old_string,
            new_string,
            replace_all,
        } => match apply_exact_edit(&content, &old_string, &new_string, replace_all) {
            Ok(outcome) => serde_json::json!({ "ok": true, "result": outcome }),
            Err(err) => serde_json::json!({
                "ok": false,
                "error": err.to_string(),
                "detail": err,
            }),
        },
        WasmRequest::ParsePatch { patch } => match parse_patch(&patch) {
            Ok(ops) => serde_json::json!({ "ok": true, "result": { "ops": ops } }),
            Err(err) => serde_json::json!({ "ok": false, "error": err }),
        },
        WasmRequest::ApplyPatchToFiles {
            patch,
            existing_files,
        } => match apply_patch_to_files(&patch, &existing_files) {
            Ok(plan) => serde_json::json!({ "ok": true, "result": plan }),
            Err(err) => serde_json::json!({ "ok": false, "error": err }),
        },
        WasmRequest::BuildCapabilities => serde_json::json!({
            "ok": true,
            "result": {
                "enabled_llm_providers": LlmWireProvider::enabled_providers(),
                "enabled_ddl_dialects": SqlDialect::enabled_dialects(),
                "cold_zstd": cold_zstd_enabled(),
                "preset_llm": compile_time_llm_preset(),
            }
        }),
        WasmRequest::RunKernelIlvmParitySuite => {
            serde_json::json!({ "ok": true, "result": run_kernel_ilvm_parity_suite() })
        }
    };
    result.to_string()
}

/// Allocates `len` bytes in linear memory for host-to-WASM UTF-8 JSON writes.
#[unsafe(no_mangle)]
pub extern "C" fn openma_alloc(len: usize) -> *mut u8 {
    let layout = match Layout::from_size_align(len.max(1), 1) {
        Ok(l) => l,
        Err(_) => return std::ptr::null_mut(),
    };
    unsafe { alloc(layout) }
}

/// Frees a buffer previously allocated by `openma_alloc` or returned by `openma_dispatch`.
///
/// # Safety
/// `ptr` must be either null or a pointer previously allocated by `openma_alloc(len)` and not yet freed.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn openma_dealloc(ptr: *mut u8, len: usize) {
    if ptr.is_null() {
        return;
    }
    if let Ok(layout) = Layout::from_size_align(len.max(1), 1) {
        unsafe { dealloc(ptr, layout) };
    }
}

/// Dispatches a UTF-8 JSON request at `(ptr, len)` and returns a packed `u64`:
/// high 32 bits = response pointer, low 32 bits = response byte length.
///
/// # Safety
/// `(ptr, len)` must point to `len` valid initialized bytes in linear WASM memory.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn openma_dispatch(ptr: *const u8, len: usize) -> u64 {
    let slice = unsafe { std::slice::from_raw_parts(ptr, len) };
    let input = std::str::from_utf8(slice).unwrap_or("");
    let resp = handle_json_request(input);
    let bytes = resp.as_bytes();
    let out_ptr = openma_alloc(bytes.len());
    if out_ptr.is_null() {
        return 0;
    }
    unsafe {
        std::ptr::copy_nonoverlapping(bytes.as_ptr(), out_ptr, bytes.len());
    }
    ((out_ptr as u32 as u64) << 32) | (bytes.len() as u32 as u64)
}

#[cfg(test)]
mod tests {
    use super::handle_json_request;

    #[test]
    fn wasm_abi_plans_scoreboard_dag_classifies_scope_and_verifies_prefetch_ilvm() {
        // 1. ILVM parity suite includes both thread_event_log & speculative_prefetch anti-vacuity
        let parity_raw = handle_json_request(r#"{"op":"run_kernel_ilvm_parity_suite"}"#);
        let parity: serde_json::Value = serde_json::from_str(&parity_raw).unwrap();
        assert_eq!(parity["ok"], true);
        assert_eq!(
            parity["result"]["anti_vacuity_rejected"],
            "INV_TEL_NO_SLEEP_DEADLOCK"
        );
        assert_eq!(
            parity["result"]["speculative_prefetch_anti_vacuity_rejected"],
            "INV_SP_PROMOTION_REQUIRES_MATCHING_EPOCH"
        );
        assert_eq!(
            parity["result"]["model_stream_anti_vacuity_rejected"],
            "INV_MSP_NO_TRUNCATED_TOOL_DISPATCH"
        );
        assert_eq!(
            parity["result"]["event_log_tiering_anti_vacuity_rejected"],
            "INV_ELT_NEVER_DELETE_UNARCHIVED"
        );

        // 2. PlanScoreboardDag over JSON (bit-for-bit identical to native Rust!)
        let plan_req = serde_json::json!({
            "op": "plan_scoreboard_dag",
            "actions": [
                {
                    "id": "r1", "kind": "read_file", "effect_class": "Epistemic",
                    "estimated_cost_picodollars": 10, "params": {"path": "a.rs"}
                },
                {
                    "id": "r2", "kind": "read_file", "effect_class": "Epistemic",
                    "estimated_cost_picodollars": 10, "params": {"path": "b.rs"}
                },
                {
                    "id": "e1", "kind": "edit_file", "effect_class": "Pragmatic",
                    "estimated_cost_picodollars": 10, "params": {"path": "a.rs"}
                }
            ]
        });
        let plan_res: serde_json::Value =
            serde_json::from_str(&handle_json_request(&plan_req.to_string())).unwrap();
        assert_eq!(plan_res["ok"], true);
        assert_eq!(plan_res["result"]["dag"]["nodes"][2]["depends_on_mask"], 1);
        assert_eq!(
            plan_res["result"]["leading_epistemic_prefetch_indices"],
            serde_json::json!([0, 1])
        );

        // 3. ClassifyActionScope respects MCP readOnlyHint and polyglot bash build domains
        let mcp_req = serde_json::json!({
            "op": "classify_action_scope",
            "kind": "mcp_call",
            "params": {
                "server_name": "docs",
                "annotations": { "readOnlyHint": true }
            },
            "trust_readonly_mcp_hint": true
        });
        let mcp_res: serde_json::Value =
            serde_json::from_str(&handle_json_request(&mcp_req.to_string())).unwrap();
        assert_eq!(mcp_res["ok"], true);
        assert_eq!(mcp_res["result"]["effect_class"], "Epistemic");

        let bash_req = serde_json::json!({
            "op": "classify_action_scope",
            "kind": "bash",
            "params": { "command": "cargo test -p openma-core" }
        });
        let bash_res: serde_json::Value =
            serde_json::from_str(&handle_json_request(&bash_req.to_string())).unwrap();
        assert_eq!(bash_res["ok"], true);
        assert_eq!(bash_res["result"]["scope"]["build"]["domain"], "rust:target");

        // 4. CMA opaque page cursor encode/decode parity across Ring 1 WASM
        let enc_req = serde_json::json!({
            "op": "encode_opaque_page",
            "watermarks": { "threads": { "main": 5, "sub_1": 2 } }
        });
        let enc_res: serde_json::Value =
            serde_json::from_str(&handle_json_request(&enc_req.to_string())).unwrap();
        assert_eq!(enc_res["ok"], true);
        let page_tok = enc_res["result"]["page"].as_str().unwrap();
        assert!(page_tok.starts_with("oma_p1_"));

        let dec_req = serde_json::json!({
            "op": "decode_opaque_page",
            "page": page_tok
        });
        let dec_res: serde_json::Value =
            serde_json::from_str(&handle_json_request(&dec_req.to_string())).unwrap();
        assert_eq!(dec_res["ok"], true);
        assert_eq!(dec_res["result"]["threads"]["main"], 5);
        assert_eq!(dec_res["result"]["threads"]["sub_1"], 2);

        // 5. Ring 1 Sans-I/O LLM codec (build_llm_request + parse_llm_response + INV-S13)
        let belief = serde_json::json!({
            "thread_id": "main",
            "history_watermark": 1,
            "active_options": [],
            "ambiguous_unreconciled": false,
            "projected_context": {
                "last_user_prompt": "Inspect Cargo.toml",
                "events": [{ "type": "user.message", "payload": { "text": "Inspect Cargo.toml" } }]
            },
            "remaining_budget": {
                "max_steps": 8,
                "spent_steps": 0,
                "max_cost_picodollars": 1_000_000_000u64,
                "spent_cost_picodollars": 0
            }
        });
        let build_req = serde_json::json!({
            "op": "build_llm_request",
            "config": {
                "provider": "anthropic",
                "model": "claude-sonnet-4-6",
                "api_key": "sk-test",
                "stream": true,
                "max_tokens": 512
            },
            "belief": belief
        });
        let build_res: serde_json::Value =
            serde_json::from_str(&handle_json_request(&build_req.to_string())).unwrap();
        assert_eq!(build_res["ok"], true);
        assert_eq!(
            build_res["result"]["http_request"]["url"],
            "https://api.anthropic.com/v1/messages"
        );
        assert_eq!(
            build_res["result"]["http_request"]["headers"]["x-api-key"],
            "sk-test"
        );

        // Parse Anthropic SSE stream with tool call + usage + cache read tokens
        let sse = [
            r#"data: {"type":"message_start","message":{"usage":{"input_tokens":120,"cache_read_input_tokens":80}}}"#,
            r#"data: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"tu_1","name":"read_file"}}"#,
            r#"data: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{\"path\":\"Cargo.toml\"}"}}"#,
            r#"data: {"type":"content_block_stop","index":0}"#,
            r#"data: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":24}}"#,
            "",
        ]
        .join("\n");
        let parse_req = serde_json::json!({
            "op": "parse_llm_response",
            "provider": "anthropic",
            "model": "claude-sonnet-4-6",
            "step_index": 0,
            "belief": belief,
            "content_type": "text/event-stream",
            "body": sse
        });
        let parse_res: serde_json::Value =
            serde_json::from_str(&handle_json_request(&parse_req.to_string())).unwrap();
        assert_eq!(parse_res["ok"], true);
        assert_eq!(parse_res["result"]["proposal"]["InvokeAction"]["kind"], "read_file");
        assert_eq!(parse_res["result"]["cache_read_input_tokens"], 80);
        assert!(parse_res["result"]["cost_picodollars"].as_u64().unwrap() > 0);

        // Verify INV-S13 rejects truncated tool calls (`stop_reason=max_tokens`) over WASM ABI
        let trunc_sse = sse.replace(r#""stop_reason":"tool_use""#, r#""stop_reason":"max_tokens""#);
        let trunc_req = serde_json::json!({
            "op": "parse_llm_response",
            "provider": "anthropic",
            "model": "claude-sonnet-4-6",
            "step_index": 0,
            "belief": belief,
            "content_type": "text/event-stream",
            "body": trunc_sse
        });
        let trunc_res: serde_json::Value =
            serde_json::from_str(&handle_json_request(&trunc_req.to_string())).unwrap();
        assert_eq!(trunc_res["ok"], false);
        assert!(trunc_res["error"].as_str().unwrap().contains("INV-S13"));

        // 6. Pure Ring 1 Zstd frame compress/decompress over WASM ABI (RFC 8878)
        let sample = "seekable zstd cold eventlog frame payload ".repeat(16);
        let enc_b64 = super::b64_encode(sample.as_bytes());
        let z_comp: serde_json::Value = serde_json::from_str(&handle_json_request(
            &serde_json::json!({
                "op": "zstd_compress_frame",
                "data_b64": enc_b64
            })
            .to_string(),
        ))
        .unwrap();
        assert_eq!(z_comp["ok"], true);
        assert!(
            z_comp["result"]["compressed_bytes"].as_u64().unwrap() * 3
                < z_comp["result"]["decompressed_bytes"].as_u64().unwrap()
        );
        let z_decomp: serde_json::Value = serde_json::from_str(&handle_json_request(
            &serde_json::json!({
                "op": "zstd_decompress_frame",
                "compressed_b64": z_comp["result"]["compressed_b64"]
            })
            .to_string(),
        ))
        .unwrap();
        assert_eq!(z_decomp["ok"], true);
        let decoded_bytes = super::b64_decode(z_decomp["result"]["data_b64"].as_str().unwrap()).unwrap();
        assert_eq!(decoded_bytes, sample.as_bytes());

        // 7. Ring 1 SOTA tools + lossless spill-to-file over WASM ABI
        let spill_res: serde_json::Value = serde_json::from_str(&handle_json_request(
            &serde_json::json!({
                "op": "evaluate_tool_spill",
                "raw": "X".repeat(9000),
                "call_id": "call_big_1",
                "spill_dir": "/tmp/oma-tool-outputs"
            })
            .to_string(),
        ))
        .unwrap();
        assert_eq!(spill_res["ok"], true);
        assert_eq!(spill_res["result"]["kind"], "spill_to_file");
        assert_eq!(
            spill_res["result"]["output_file"],
            "/tmp/oma-tool-outputs/call_big_1.txt"
        );

        let edit_err: serde_json::Value = serde_json::from_str(&handle_json_request(
            &serde_json::json!({
                "op": "apply_exact_edit",
                "content": "foo\nbar\nfoo\n",
                "old_string": "foo",
                "new_string": "baz",
                "replace_all": false
            })
            .to_string(),
        ))
        .unwrap();
        assert_eq!(edit_err["ok"], false);
        assert_eq!(edit_err["detail"]["code"], "ambiguous");

        let patch_res: serde_json::Value = serde_json::from_str(&handle_json_request(
            &serde_json::json!({
                "op": "apply_patch_to_files",
                "patch": "*** Begin Patch\n*** Update File: app.py\n@@\n a = 1\n-b = 2\n+b = 3\n*** End Patch",
                "existing_files": { "app.py": "a = 1\nb = 2\n" }
            })
            .to_string(),
        ))
        .unwrap();
        assert_eq!(patch_res["ok"], true);
        assert_eq!(patch_res["result"]["writes"]["app.py"], "a = 1\nb = 3\n");
    }
}
