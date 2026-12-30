//! ILVM-driven incremental SSE & JSON LLM response decoder (`model_stream_protocol_v1`, `INV-S13`).

use std::collections::BTreeMap;

use crate::generated::model_stream_protocol_v1 as msp;
use crate::metering::estimate_turn_cost_picodollars;
use crate::pomdp::{Action, ActionEffectClass, Belief, Proposal};

use super::registry::DynamicToolRegistry;
use super::{LlmDelta, LlmTurnOutput, LlmWireProvider};

fn proposal_from_actions(mut actions: Vec<Action>, fallback_text: String) -> Proposal {
    match actions.len() {
        0 => Proposal::Terminate {
            output: serde_json::json!({ "text": fallback_text }),
        },
        1 => Proposal::InvokeAction(actions.remove(0)),
        _ => Proposal::InvokeBundle(actions),
    }
}

fn is_truncated_finish(provider: LlmWireProvider, reason: Option<&str>) -> bool {
    let Some(r) = reason else {
        return false;
    };
    match provider {
        LlmWireProvider::Anthropic => r == "max_tokens",
        LlmWireProvider::OpenAi | LlmWireProvider::OpenAiCompat => r == "length",
        LlmWireProvider::OpenAiResponses => r == "incomplete" || r == "max_output_tokens",
        LlmWireProvider::Gemini => r == "MAX_TOKENS",
    }
}

/// Online RV verifier checking that the finalized LLM stream outcome satisfies every
/// Ring 0 `model_stream_protocol_v1` safety invariant (`INV-S13`).
pub fn verify_model_stream_rv(
    attempts: u64,
    truncated: bool,
    has_actions: bool,
    dispatched_actions: bool,
) -> Result<(), (&'static str, &'static str)> {
    let mut s = msp::ModelStreamProtocol::initial();
    s.attempts = attempts.clamp(1, 3);
    s.closed_rank = 1;
    if truncated {
        s.phase = msp::StreamPhase::FailedTerminal;
        s.finish = msp::FinishClass::TruncatedLength;
        s.tool_buf = if dispatched_actions {
            msp::ToolBufferState::CompleteValidated
        } else {
            msp::ToolBufferState::Discarded
        };
        s.dispatched_actions = dispatched_actions;
    } else {
        s.phase = msp::StreamPhase::Completed;
        s.finish = if has_actions {
            msp::FinishClass::ToolCalls
        } else {
            msp::FinishClass::NormalStop
        };
        s.tool_buf = if has_actions {
            msp::ToolBufferState::CompleteValidated
        } else {
            msp::ToolBufferState::Empty
        };
        s.dispatched_actions = dispatched_actions;
    }
    msp::check_state_invariants(&s)
}

/// Incremental pure Sans-I/O SSE / JSON response parser whose control plane is directly
/// driven online by the ILVM-compiled `model_stream_protocol_v1::Machine` (`OnViolation::FailFast`).
///
/// Separation of concerns:
/// - **Control plane (ILVM `msp::Machine`)**: bounded HTTP retries (`attempts <= 3`),
///   partial-buffer discard on transient error, unclosed tool JSON fail-closed at EOF,
///   truncated-stream rejection (`INV-S13`), and canonical action dispatch authorization.
/// - **Data plane (`llm.rs`)**: pure single-frame SSE / JSON field extraction and
///   prompt-cache-preserving tool binding.
pub struct LlmStreamSession {
    provider: LlmWireProvider,
    model: String,
    step_index: usize,
    registry: DynamicToolRegistry,
    text_acc: String,
    /// OpenAI Chat tool calls indexed by `tool_calls[].index`: `(id, name, args_json, ready_emitted)`
    openai_tools: BTreeMap<usize, (String, String, String, bool)>,
    /// Anthropic / OpenAI Responses active blocks: `(id, name, args_json, initial_inline_input)`
    active_blocks: BTreeMap<usize, (String, String, String, Option<serde_json::Value>)>,
    completed_actions: Vec<Action>,
    finish_reason: Option<String>,
    input_tokens: u64,
    output_tokens: u64,
    cache_read_input_tokens: u64,
    cache_creation_input_tokens: u64,
    has_thinking: bool,
    machine: msp::Machine,
}

impl LlmStreamSession {
    pub fn new(
        provider: LlmWireProvider,
        model: impl Into<String>,
        step_index: usize,
        registry: DynamicToolRegistry,
    ) -> Self {
        Self {
            provider,
            model: model.into(),
            step_index,
            registry,
            text_acc: String::new(),
            openai_tools: BTreeMap::new(),
            active_blocks: BTreeMap::new(),
            completed_actions: Vec::new(),
            finish_reason: None,
            input_tokens: 0,
            output_tokens: 0,
            cache_read_input_tokens: 0,
            cache_creation_input_tokens: 0,
            has_thinking: false,
            machine: msp::Machine::new(),
        }
    }

    pub fn rv_state(&self) -> &msp::ModelStreamProtocol {
        &self.machine.state
    }

    pub fn attempts(&self) -> u64 {
        self.machine.state.attempts
    }

    pub fn can_retry(&self) -> bool {
        self.machine.state.phase == msp::StreamPhase::FailedRetryable
    }

    fn clear_attempt_buffers(&mut self) {
        self.text_acc.clear();
        self.openai_tools.clear();
        self.active_blocks.clear();
        self.completed_actions.clear();
        self.finish_reason = None;
        self.input_tokens = 0;
        self.output_tokens = 0;
        self.cache_read_input_tokens = 0;
        self.cache_creation_input_tokens = 0;
        self.has_thinking = false;
    }

    #[allow(dead_code)]
    fn mark_thinking_started(&mut self, deltas: &mut Vec<LlmDelta>) {
        if !self.has_thinking {
            self.has_thinking = true;
            deltas.push(LlmDelta::ThinkingStart);
        }
    }

    fn drive_ilvm(
        &mut self,
        input: msp::Input,
    ) -> Result<Option<Result<(), &'static str>>, String> {
        self.machine
            .observe(input, msp::OnViolation::FailFast, |_| {}, |_| {})
            .map_err(|e| format!("ILVM model_stream_protocol violation: {e}"))
    }

    fn ensure_streaming(&mut self) -> Result<(), String> {
        if self.machine.state.phase == msp::StreamPhase::Idle {
            self.begin_http_attempt()?;
            self.on_http_opened()?;
        }
        if self.machine.state.phase != msp::StreamPhase::Streaming {
            return Err(format!(
                "ILVM stream not in Streaming phase (phase={:?})",
                self.machine.state.phase
            ));
        }
        Ok(())
    }

    /// Starts a new bounded HTTP attempt (`attempts <= 3`) in the ILVM `Machine`,
    /// clearing any stale data-plane buffers from prior failed attempts.
    pub fn begin_http_attempt(&mut self) -> Result<(), String> {
        self.clear_attempt_buffers();
        self.drive_ilvm(msp::Input::StartStartRequest)?;
        Ok(())
    }

    /// Reports HTTP 2xx stream open to the ILVM `Machine` (`Requesting -> Streaming`).
    pub fn on_http_opened(&mut self) -> Result<(), String> {
        self.drive_ilvm(msp::Input::Resume(msp::EffectOutcome::OpenHttpStreamOk(
            true,
        )))?;
        Ok(())
    }

    /// Reports transient HTTP 429/5xx/connect failure (`Ambiguous`) to the ILVM `Machine`.
    /// Returns `Ok(true)` iff the ILVM `Machine` entered `FailedRetryable` (`attempts < 3`).
    pub fn on_http_transient_failure(&mut self) -> Result<bool, String> {
        self.clear_attempt_buffers();
        self.drive_ilvm(msp::Input::Resume(msp::EffectOutcome::Ambiguous))?;
        Ok(self.can_retry())
    }

    /// Reports non-retryable HTTP 4xx failure (`Rejected`) to the ILVM `Machine` (`FailedTerminal`).
    pub fn on_http_terminal_failure(&mut self) -> Result<(), String> {
        self.clear_attempt_buffers();
        self.drive_ilvm(msp::Input::Resume(msp::EffectOutcome::Rejected))?;
        Ok(())
    }

    /// Reports a mid-stream SSE transport drop (`Ambiguous`) to the ILVM `Machine`.
    /// Enforces `INV_MSP_RETRY_CLEARS_PARTIAL`, wipes all partial buffers, and returns
    /// `Ok(true)` iff another bounded attempt is allowed (`FailedRetryable`).
    pub fn on_stream_drop(&mut self) -> Result<bool, String> {
        self.clear_attempt_buffers();
        if self.machine.state.phase == msp::StreamPhase::Streaming {
            self.drive_ilvm(msp::Input::StartPollSseFrame)?;
            self.drive_ilvm(msp::Input::Resume(msp::EffectOutcome::Ambiguous))?;
        }
        Ok(self.can_retry())
    }

    fn ilvm_mark_tool_partial(&mut self) {
        if self.machine.state.phase == msp::StreamPhase::Streaming
            && self.machine.state.tool_buf != msp::ToolBufferState::PartialArgs
        {
            let _ = self.drive_ilvm(msp::Input::StartBeginToolBlock);
        }
    }

    fn ilvm_mark_tool_closed(&mut self, effect_class: ActionEffectClass) {
        if self.machine.state.phase != msp::StreamPhase::Streaming {
            return;
        }
        if self.machine.state.tool_buf != msp::ToolBufferState::PartialArgs {
            let _ = self.drive_ilvm(msp::Input::StartBeginToolBlock);
        }
        let close_input = if effect_class == ActionEffectClass::Epistemic {
            msp::Input::StartCloseToolBlockEpistemic
        } else {
            msp::Input::StartCloseToolBlockMutating
        };
        let _ = self.drive_ilvm(close_input);
    }

    /// Feeds one raw `data:` payload line (with `data:` prefix already stripped or intact).
    /// Returns `(deltas, should_continue)` where `should_continue == false` signals `[DONE]`.
    pub fn feed_sse_data(&mut self, raw_line: &str) -> (Vec<LlmDelta>, bool) {
        if self.ensure_streaming().is_err() {
            return (Vec::new(), false);
        }
        let trimmed = raw_line
            .trim()
            .strip_prefix("data:")
            .map(str::trim)
            .unwrap_or_else(|| raw_line.trim());
        if trimmed.is_empty() {
            return (Vec::new(), true);
        }
        if trimmed == "[DONE]" {
            return (Vec::new(), false);
        }
        #[allow(unused_variables)]
        let Ok(v) = serde_json::from_str::<serde_json::Value>(trimmed) else {
            return (Vec::new(), true);
        };

        #[allow(unused_mut)]
        let mut deltas = Vec::new();
        #[allow(unused_variables)]
        match self.provider {
            #[cfg(feature = "llm-openai")]
            LlmWireProvider::OpenAi | LlmWireProvider::OpenAiCompat => {
                if let Some(usage) = v.get("usage").filter(|u| !u.is_null()) {
                    self.input_tokens = usage["prompt_tokens"].as_u64().unwrap_or(self.input_tokens);
                    self.output_tokens =
                        usage["completion_tokens"].as_u64().unwrap_or(self.output_tokens);
                    self.cache_read_input_tokens = usage["prompt_tokens_details"]["cached_tokens"]
                        .as_u64()
                        .unwrap_or(self.cache_read_input_tokens);
                }
                if let Some(fr) = v["choices"][0]["finish_reason"].as_str() {
                    self.finish_reason = Some(fr.to_string());
                }
                let delta = &v["choices"][0]["delta"];
                if delta["reasoning_content"]
                    .as_str()
                    .or_else(|| delta["reasoning"].as_str())
                    .is_some_and(|s| !s.is_empty())
                {
                    self.mark_thinking_started(&mut deltas);
                }
                if let Some(s) = delta["content"].as_str()
                    && !s.is_empty()
                {
                    self.text_acc.push_str(s);
                    deltas.push(LlmDelta::TextDelta(s.to_string()));
                }
                if let Some(arr) = delta["tool_calls"].as_array() {
                    for tc in arr {
                        let tc_idx = tc["index"].as_u64().unwrap_or(0) as usize;
                        let mut newly_ready = Vec::new();
                        for (prev_idx, (pid, pname, pargs, emitted)) in
                            self.openai_tools.iter_mut()
                        {
                            if *prev_idx < tc_idx
                                && !*emitted
                                && !pname.is_empty()
                                && let Ok(params) =
                                    serde_json::from_str::<serde_json::Value>(pargs)
                            {
                                *emitted = true;
                                let id = if pid.is_empty() {
                                    format!("call_oai_{}_{}", self.step_index + 1, prev_idx + 1)
                                } else {
                                    pid.clone()
                                };
                                let action =
                                    self.registry.resolve_wire_action(id, pname, params);
                                newly_ready.push(action);
                            }
                        }
                        for action in newly_ready {
                            self.ilvm_mark_tool_closed(action.effect_class);
                            deltas.push(LlmDelta::ToolCallReady(action));
                        }
                        let entry = self.openai_tools.entry(tc_idx).or_insert_with(|| {
                            (String::new(), String::new(), String::new(), false)
                        });
                        if let Some(id) = tc["id"].as_str()
                            && !id.is_empty()
                        {
                            entry.0 = id.to_string();
                        }
                        if let Some(name) = tc["function"]["name"].as_str()
                            && !name.is_empty()
                        {
                            entry.1 = name.to_string();
                        }
                        if let Some(args_delta) = tc["function"]["arguments"].as_str()
                            && !args_delta.is_empty()
                        {
                            entry.2.push_str(args_delta);
                            deltas.push(LlmDelta::ToolInputDelta {
                                call_id: if entry.0.is_empty() {
                                    format!("call_oai_{}_{}", self.step_index + 1, tc_idx + 1)
                                } else {
                                    entry.0.clone()
                                },
                                name: entry.1.clone(),
                                delta: args_delta.to_string(),
                            });
                        }
                        self.ilvm_mark_tool_partial();
                    }
                }
            }
            #[cfg(feature = "llm-openai")]
            LlmWireProvider::OpenAiResponses => {
                match v["type"].as_str().unwrap_or("") {
                    "response.reasoning_summary_text.delta"
                    | "response.reasoning_summary_part.added" => {
                        self.mark_thinking_started(&mut deltas);
                    }
                    "response.output_text.delta" => {
                        if let Some(s) = v["delta"].as_str()
                            && !s.is_empty()
                        {
                            self.text_acc.push_str(s);
                            deltas.push(LlmDelta::TextDelta(s.to_string()));
                        }
                    }
                    "response.output_item.added" => {
                        let item = &v["item"];
                        if item["type"].as_str() == Some("function_call") {
                            let idx = v["output_index"]
                                .as_u64()
                                .unwrap_or(self.active_blocks.len() as u64)
                                as usize;
                            let id = item["call_id"]
                                .as_str()
                                .or_else(|| item["id"].as_str())
                                .map(str::to_string)
                                .unwrap_or_else(|| {
                                    format!("call_resp_{}_{}", self.step_index + 1, idx + 1)
                                });
                            let name = item["name"].as_str().unwrap_or("list_dir").to_string();
                            let init_args = item["arguments"]
                                .as_str()
                                .unwrap_or("")
                                .to_string();
                            self.active_blocks.insert(idx, (id, name, init_args, None));
                            self.ilvm_mark_tool_partial();
                        }
                    }
                    "response.function_call_arguments.delta" => {
                        let idx = v["output_index"].as_u64().unwrap_or(0) as usize;
                        if let Some(partial) = v["delta"].as_str()
                            && !partial.is_empty()
                            && let Some((tid, tname, targs, _)) = self.active_blocks.get_mut(&idx)
                        {
                            targs.push_str(partial);
                            deltas.push(LlmDelta::ToolInputDelta {
                                call_id: tid.clone(),
                                name: tname.clone(),
                                delta: partial.to_string(),
                            });
                        }
                    }
                    "response.function_call_arguments.done" => {
                        let idx = v["output_index"].as_u64().unwrap_or(0) as usize;
                        if let Some((tid, tname, mut targs, init_input)) =
                            self.active_blocks.remove(&idx)
                        {
                            if let Some(full) = v["arguments"].as_str() {
                                targs = full.to_string();
                            }
                            let parsed_params = if targs.trim().is_empty() {
                                Ok(init_input.clone().unwrap_or_else(|| serde_json::json!({})))
                            } else {
                                serde_json::from_str::<serde_json::Value>(&targs)
                            };
                            if let Ok(params) = parsed_params {
                                let action =
                                    self.registry.resolve_wire_action(tid, &tname, params);
                                let eff = action.effect_class;
                                deltas.push(LlmDelta::ToolCallReady(action.clone()));
                                self.completed_actions.push(action);
                                if self.active_blocks.is_empty() {
                                    self.ilvm_mark_tool_closed(eff);
                                }
                            } else {
                                // Invalid JSON args: keep block open so ILVM fails closed at EOF
                                self.active_blocks.insert(idx, (tid, tname, targs, init_input));
                                self.ilvm_mark_tool_partial();
                            }
                        }
                    }
                    "response.output_item.done" => {
                        let item = &v["item"];
                        if item["type"].as_str() == Some("function_call") {
                            let idx = v["output_index"].as_u64().unwrap_or(0) as usize;
                            if let Some((tid, tname, mut targs, init_input)) =
                                self.active_blocks.remove(&idx)
                            {
                                if let Some(full) = item["arguments"].as_str()
                                    && !full.trim().is_empty()
                                {
                                    targs = full.to_string();
                                }
                                let parsed_params = if targs.trim().is_empty() {
                                    Ok(init_input.clone().unwrap_or_else(|| serde_json::json!({})))
                                } else {
                                    serde_json::from_str::<serde_json::Value>(&targs)
                                };
                                if let Ok(params) = parsed_params {
                                    let action =
                                        self.registry.resolve_wire_action(tid, &tname, params);
                                    let eff = action.effect_class;
                                    deltas.push(LlmDelta::ToolCallReady(action.clone()));
                                    self.completed_actions.push(action);
                                    if self.active_blocks.is_empty() {
                                        self.ilvm_mark_tool_closed(eff);
                                    }
                                } else {
                                    self.active_blocks.insert(idx, (tid, tname, targs, init_input));
                                    self.ilvm_mark_tool_partial();
                                }
                            }
                        }
                    }
                    "response.completed" | "response.incomplete" => {
                        let resp_obj = &v["response"];
                        if let Some(u) = resp_obj.get("usage") {
                            self.input_tokens = u["input_tokens"].as_u64().unwrap_or(self.input_tokens);
                            self.output_tokens =
                                u["output_tokens"].as_u64().unwrap_or(self.output_tokens);
                            self.cache_read_input_tokens = u["input_tokens_details"]
                                ["cached_tokens"]
                                .as_u64()
                                .unwrap_or(self.cache_read_input_tokens);
                        }
                        if v["type"].as_str() == Some("response.incomplete")
                            || resp_obj["status"].as_str() == Some("incomplete")
                        {
                            self.finish_reason = Some("incomplete".to_string());
                        } else {
                            self.finish_reason = Some("completed".to_string());
                        }
                    }
                    _ => {}
                }
            }
            #[cfg(feature = "llm-anthropic")]
            LlmWireProvider::Anthropic => match v["type"].as_str().unwrap_or("") {
                "message_start" => {
                    let u = &v["message"]["usage"];
                    self.input_tokens = u["input_tokens"].as_u64().unwrap_or(self.input_tokens);
                    self.cache_read_input_tokens = u["cache_read_input_tokens"]
                        .as_u64()
                        .unwrap_or(self.cache_read_input_tokens);
                    self.cache_creation_input_tokens = u["cache_creation_input_tokens"]
                        .as_u64()
                        .unwrap_or(self.cache_creation_input_tokens);
                }
                "content_block_start" => {
                    let cb = &v["content_block"];
                    if cb["type"].as_str() == Some("thinking")
                        || cb["type"].as_str() == Some("redacted_thinking")
                    {
                        self.mark_thinking_started(&mut deltas);
                    }
                    if cb["type"].as_str() == Some("tool_use") {
                        let b_idx = v["index"]
                            .as_u64()
                            .unwrap_or(self.active_blocks.len() as u64)
                            as usize;
                        let id = cb["id"]
                            .as_str()
                            .map(str::to_string)
                            .unwrap_or_else(|| {
                                format!("call_ant_{}_{}", self.step_index + 1, b_idx + 1)
                            });
                        let name = cb["name"].as_str().unwrap_or("list_dir").to_string();
                        let inline_input = cb
                            .get("input")
                            .filter(|v| v.as_object().is_some_and(|m| !m.is_empty()))
                            .cloned();
                        self.active_blocks
                            .insert(b_idx, (id, name, String::new(), inline_input));
                        self.ilvm_mark_tool_partial();
                    }
                }
                "content_block_delta" => {
                    let d = &v["delta"];
                    match d["type"].as_str().unwrap_or("") {
                        "text_delta" => {
                            if let Some(s) = d["text"].as_str()
                                && !s.is_empty()
                            {
                                self.text_acc.push_str(s);
                                deltas.push(LlmDelta::TextDelta(s.to_string()));
                            }
                        }
                        "input_json_delta" => {
                            let b_idx = v["index"].as_u64().unwrap_or(0) as usize;
                            if let Some(partial) = d["partial_json"].as_str()
                                && !partial.is_empty()
                                && let Some((tid, tname, targs, _)) =
                                    self.active_blocks.get_mut(&b_idx)
                            {
                                targs.push_str(partial);
                                deltas.push(LlmDelta::ToolInputDelta {
                                    call_id: tid.clone(),
                                    name: tname.clone(),
                                    delta: partial.to_string(),
                                });
                            }
                        }
                        _ => {}
                    }
                }
                "content_block_stop" => {
                    let b_idx = v["index"].as_u64().unwrap_or(0) as usize;
                    if let Some((tid, tname, targs, inline_input)) =
                        self.active_blocks.remove(&b_idx)
                    {
                        let parsed_params = if targs.trim().is_empty() {
                            Ok(inline_input.clone().unwrap_or_else(|| serde_json::json!({})))
                        } else {
                            serde_json::from_str::<serde_json::Value>(&targs)
                        };
                        if let Ok(params) = parsed_params {
                            let action = self.registry.resolve_wire_action(tid, &tname, params);
                            let eff = action.effect_class;
                            deltas.push(LlmDelta::ToolCallReady(action.clone()));
                            self.completed_actions.push(action);
                            if self.active_blocks.is_empty() {
                                self.ilvm_mark_tool_closed(eff);
                            }
                        } else {
                            self.active_blocks
                                .insert(b_idx, (tid, tname, targs, inline_input));
                            self.ilvm_mark_tool_partial();
                        }
                    }
                }
                "message_delta" => {
                    let u = &v["usage"];
                    if let Some(inp) = u["input_tokens"].as_u64()
                        && inp > 0
                    {
                        self.input_tokens = self.input_tokens.max(inp);
                    }
                    self.output_tokens = u["output_tokens"].as_u64().unwrap_or(self.output_tokens);
                    if let Some(cr) = u["cache_read_input_tokens"].as_u64()
                        && cr > 0
                    {
                        self.cache_read_input_tokens = self.cache_read_input_tokens.max(cr);
                    }
                    if let Some(cc) = u["cache_creation_input_tokens"].as_u64()
                        && cc > 0
                    {
                        self.cache_creation_input_tokens = self.cache_creation_input_tokens.max(cc);
                    }
                    if let Some(sr) = v["delta"]["stop_reason"].as_str() {
                        self.finish_reason = Some(sr.to_string());
                    }
                }
                _ => {}
            },
            #[cfg(feature = "llm-gemini")]
            LlmWireProvider::Gemini => {
                if let Some(u) = v.get("usageMetadata") {
                    self.input_tokens = u["promptTokenCount"].as_u64().unwrap_or(self.input_tokens);
                    self.output_tokens =
                        u["candidatesTokenCount"].as_u64().unwrap_or(self.output_tokens);
                    self.cache_read_input_tokens = u["cachedContentTokenCount"]
                        .as_u64()
                        .unwrap_or(self.cache_read_input_tokens);
                }
                if let Some(fr) = v["candidates"][0]["finishReason"].as_str() {
                    self.finish_reason = Some(fr.to_string());
                }
                if let Some(parts) = v["candidates"][0]["content"]["parts"].as_array() {
                    for p in parts {
                        if p.get("thought").and_then(|v| v.as_bool()) == Some(true) {
                            self.mark_thinking_started(&mut deltas);
                            continue;
                        }
                        if let Some(txt) = p["text"].as_str()
                            && !txt.is_empty()
                        {
                            self.text_acc.push_str(txt);
                            deltas.push(LlmDelta::TextDelta(txt.to_string()));
                        }
                        if let Some(fc) = p.get("functionCall") {
                            let name = fc["name"].as_str().unwrap_or("list_dir").to_string();
                            let args = fc.get("args").cloned().unwrap_or(serde_json::json!({}));
                            let args_str = args.to_string();
                            let call_id = format!(
                                "call_gem_{}_{}",
                                self.step_index + 1,
                                self.completed_actions.len() + 1
                            );
                            deltas.push(LlmDelta::ToolInputDelta {
                                call_id: call_id.clone(),
                                name: name.clone(),
                                delta: args_str,
                            });
                            let action =
                                self.registry.resolve_wire_action(call_id, &name, args);
                            let eff = action.effect_class;
                            deltas.push(LlmDelta::ToolCallReady(action.clone()));
                            self.completed_actions.push(action);
                            self.ilvm_mark_tool_closed(eff);
                        }
                    }
                }
            }
            #[allow(unreachable_patterns)]
            _ => {}
        }
        (deltas, true)
    }

    /// Parses a complete (non-streaming) JSON response body directly through the same
    /// ILVM `model_stream_protocol_v1::Machine` control plane.
    #[allow(unused_variables, unused_mut, unreachable_code)]
    pub fn parse_complete_json(
        mut self,
        json: &serde_json::Value,
    ) -> Result<(LlmTurnOutput, Vec<LlmDelta>), String> {
        self.ensure_streaming()?;
        let mut deltas = Vec::new();
        match self.provider {
            #[cfg(feature = "llm-openai")]
            LlmWireProvider::OpenAi | LlmWireProvider::OpenAiCompat => {
                let msg = &json["choices"][0]["message"];
                self.finish_reason = json["choices"][0]["finish_reason"]
                    .as_str()
                    .map(str::to_string);
                self.input_tokens = json["usage"]["prompt_tokens"].as_u64().unwrap_or(0);
                self.output_tokens = json["usage"]["completion_tokens"].as_u64().unwrap_or(0);
                self.cache_read_input_tokens = json["usage"]["prompt_tokens_details"]
                    ["cached_tokens"]
                    .as_u64()
                    .unwrap_or(0);
                if let Some(arr) = msg["tool_calls"].as_array() {
                    for (idx, tc) in arr.iter().enumerate() {
                        let id = tc["id"]
                            .as_str()
                            .map(str::to_string)
                            .unwrap_or_else(|| {
                                format!("call_oai_{}_{}", self.step_index + 1, idx + 1)
                            });
                        let name = tc["function"]["name"]
                            .as_str()
                            .unwrap_or("list_dir")
                            .to_string();
                        let raw_args = tc["function"]["arguments"].as_str().unwrap_or("{}");
                        let parsed = if raw_args.trim().is_empty() {
                            Ok(serde_json::json!({}))
                        } else {
                            serde_json::from_str::<serde_json::Value>(raw_args)
                        };
                        match parsed {
                            Ok(params) => {
                                let action =
                                    self.registry.resolve_wire_action(id, &name, params);
                                let eff = action.effect_class;
                                self.completed_actions.push(action);
                                self.ilvm_mark_tool_closed(eff);
                            }
                            Err(_) => {
                                self.active_blocks
                                    .insert(idx, (id, name, raw_args.to_string(), None));
                                self.ilvm_mark_tool_partial();
                            }
                        }
                    }
                }
                if self.completed_actions.is_empty()
                    && self.active_blocks.is_empty()
                    && let Some(t) = msg["content"].as_str()
                    && !t.is_empty()
                {
                    self.text_acc.push_str(t);
                    deltas.push(LlmDelta::TextDelta(t.to_string()));
                }
            }
            #[cfg(feature = "llm-openai")]
            LlmWireProvider::OpenAiResponses => {
                self.finish_reason = json["status"].as_str().map(str::to_string);
                self.input_tokens = json["usage"]["input_tokens"].as_u64().unwrap_or(0);
                self.output_tokens = json["usage"]["output_tokens"].as_u64().unwrap_or(0);
                self.cache_read_input_tokens = json["usage"]["input_tokens_details"]
                    ["cached_tokens"]
                    .as_u64()
                    .unwrap_or(0);
                if let Some(outputs) = json["output"].as_array() {
                    for (idx, item) in outputs.iter().enumerate() {
                        match item["type"].as_str().unwrap_or("") {
                            "function_call" => {
                                let id = item["call_id"]
                                    .as_str()
                                    .or_else(|| item["id"].as_str())
                                    .map(str::to_string)
                                    .unwrap_or_else(|| {
                                        format!("call_resp_{}_{}", self.step_index + 1, idx + 1)
                                    });
                                let name =
                                    item["name"].as_str().unwrap_or("list_dir").to_string();
                                let raw_args = item["arguments"].as_str().unwrap_or("{}");
                                let parsed = if raw_args.trim().is_empty() {
                                    Ok(serde_json::json!({}))
                                } else {
                                    serde_json::from_str::<serde_json::Value>(raw_args)
                                };
                                match parsed {
                                    Ok(params) => {
                                        let action =
                                            self.registry.resolve_wire_action(id, &name, params);
                                        let eff = action.effect_class;
                                        self.completed_actions.push(action);
                                        self.ilvm_mark_tool_closed(eff);
                                    }
                                    Err(_) => {
                                        self.active_blocks
                                            .insert(idx, (id, name, raw_args.to_string(), None));
                                        self.ilvm_mark_tool_partial();
                                    }
                                }
                            }
                            "message" => {
                                if let Some(content) = item["content"].as_array() {
                                    for part in content {
                                        if let Some(t) = part["text"].as_str()
                                            && !t.is_empty()
                                        {
                                            if !self.text_acc.is_empty() {
                                                self.text_acc.push('\n');
                                            }
                                            self.text_acc.push_str(t);
                                            deltas.push(LlmDelta::TextDelta(t.to_string()));
                                        }
                                    }
                                }
                            }
                            _ => {}
                        }
                    }
                }
            }
            #[cfg(feature = "llm-anthropic")]
            LlmWireProvider::Anthropic => {
                self.finish_reason = json["stop_reason"].as_str().map(str::to_string);
                self.input_tokens = json["usage"]["input_tokens"].as_u64().unwrap_or(0);
                self.output_tokens = json["usage"]["output_tokens"].as_u64().unwrap_or(0);
                self.cache_read_input_tokens =
                    json["usage"]["cache_read_input_tokens"].as_u64().unwrap_or(0);
                self.cache_creation_input_tokens = json["usage"]["cache_creation_input_tokens"]
                    .as_u64()
                    .unwrap_or(0);
                if let Some(blocks) = json["content"].as_array() {
                    for (idx, b) in blocks.iter().enumerate() {
                        match b["type"].as_str().unwrap_or("") {
                            "tool_use" => {
                                let id = b["id"]
                                    .as_str()
                                    .map(str::to_string)
                                    .unwrap_or_else(|| {
                                        format!("call_ant_{}_{}", self.step_index + 1, idx + 1)
                                    });
                                let name = b["name"].as_str().unwrap_or("list_dir").to_string();
                                let params = b["input"].clone();
                                let action =
                                    self.registry.resolve_wire_action(id, &name, params);
                                let eff = action.effect_class;
                                self.completed_actions.push(action);
                                self.ilvm_mark_tool_closed(eff);
                            }
                            "text" => {
                                if let Some(t) = b["text"].as_str()
                                    && !t.is_empty()
                                {
                                    if !self.text_acc.is_empty() {
                                        self.text_acc.push('\n');
                                    }
                                    self.text_acc.push_str(t);
                                    deltas.push(LlmDelta::TextDelta(t.to_string()));
                                }
                            }
                            _ => {}
                        }
                    }
                }
            }
            #[cfg(feature = "llm-gemini")]
            LlmWireProvider::Gemini => {
                let (d, _) = self.feed_sse_data(&json.to_string());
                deltas.extend(d);
            }
            #[allow(unreachable_patterns)]
            other => {
                return Err(format!(
                    "wire provider `{}` is disabled in this minimal build (compile with feature `{}`)",
                    other.canonical_name(),
                    other.required_feature()
                ));
            }
        }
        let out = self.finish()?;
        Ok((out, deltas))
    }

    /// Finalizes the stream by handing the terminal decision directly to the ILVM-compiled
    /// `model_stream_protocol_v1::Machine` (`StartFinishTruncatedLength` / `StartFinishStream`).
    ///
    /// - Token-limit truncation with buffered tool calls -> ILVM `FailedTerminal` (`INV-S13`).
    /// - Unclosed or malformed JSON tool arguments at EOF -> ILVM `FailedTerminal`
    ///   (`unclosed_tool_args_at_eof`, `dispatched_actions == false`).
    /// - Clean validated completion -> ILVM `Completed` authorizing `Proposal`.
    pub fn finish(mut self) -> Result<LlmTurnOutput, String> {
        self.ensure_streaming()?;

        let truncated = is_truncated_finish(self.provider, self.finish_reason.as_deref());
        let has_any_tool = !self.completed_actions.is_empty()
            || !self.openai_tools.is_empty()
            || !self.active_blocks.is_empty();

        if truncated && (has_any_tool || self.text_acc.trim().is_empty()) {
            self.drive_ilvm(msp::Input::StartFinishTruncatedLength)?;
            self.clear_attempt_buffers();
            return Err(format!(
                "{} output reached token limit (`finish_reason={}`) before emitting a complete response; rejected by ILVM Machine (INV-S13)",
                self.provider.canonical_name(),
                self.finish_reason.as_deref().unwrap_or("truncated")
            ));
        }

        // Validate and close OpenAI Chat tool accumulators + any unstopped Anthropic/Responses blocks
        // (strict JSON parse: valid complete JSON closes via ILVM Machine; broken/half JSON stays
        // `PartialArgs` so `StartFinishStream` fails closed with `unclosed_tool_args_at_eof`).
        let mut any_unclosed_invalid = false;
        let openai_tools = std::mem::take(&mut self.openai_tools);
        for (tc_idx, (tool_id, tool_name, tool_args, _)) in openai_tools {
            if tool_name.is_empty() {
                continue;
            }
            let id = if tool_id.is_empty() {
                format!("call_oai_{}_{}", self.step_index + 1, tc_idx + 1)
            } else {
                tool_id
            };
            let parsed = if tool_args.trim().is_empty() {
                Ok(serde_json::json!({}))
            } else {
                serde_json::from_str::<serde_json::Value>(&tool_args)
            };
            match parsed {
                Ok(params) => {
                    let action = self.registry.resolve_wire_action(id, &tool_name, params);
                    let eff = action.effect_class;
                    self.completed_actions.push(action);
                    if !any_unclosed_invalid {
                        self.ilvm_mark_tool_closed(eff);
                    }
                }
                Err(_) => {
                    any_unclosed_invalid = true;
                    self.ilvm_mark_tool_partial();
                }
            }
        }

        let active_blocks = std::mem::take(&mut self.active_blocks);
        for (_idx, (tid, tname, targs, inline_input)) in active_blocks {
            let parsed = if targs.trim().is_empty() {
                Ok(inline_input.unwrap_or_else(|| serde_json::json!({})))
            } else {
                serde_json::from_str::<serde_json::Value>(&targs)
            };
            match parsed {
                Ok(params) => {
                    let action = self.registry.resolve_wire_action(tid, &tname, params);
                    let eff = action.effect_class;
                    self.completed_actions.push(action);
                    if !any_unclosed_invalid {
                        self.ilvm_mark_tool_closed(eff);
                    }
                }
                Err(_) => {
                    any_unclosed_invalid = true;
                    self.ilvm_mark_tool_partial();
                }
            }
        }

        if any_unclosed_invalid {
            self.ilvm_mark_tool_partial();
        }

        // Authoritative terminal ruling by ILVM-generated Machine!
        let fin = self.drive_ilvm(msp::Input::StartFinishStream)?;
        if let Some(Err(code)) = fin {
            self.clear_attempt_buffers();
            return Err(format!(
                "{} stream rejected by ILVM Machine: {code} (INV-S13)",
                self.provider.canonical_name()
            ));
        }
        if self.machine.state.phase != msp::StreamPhase::Completed {
            return Err(format!(
                "{} stream did not settle to Completed (phase={:?})",
                self.provider.canonical_name(),
                self.machine.state.phase
            ));
        }

        let proposal = if self.machine.state.dispatched_actions {
            proposal_from_actions(self.completed_actions, self.text_acc)
        } else {
            Proposal::Terminate {
                output: serde_json::json!({ "text": self.text_acc }),
            }
        };

        let cost_picodollars = estimate_turn_cost_picodollars(
            self.provider.canonical_name(),
            &self.model,
            self.input_tokens,
            self.output_tokens,
            self.cache_read_input_tokens,
            self.cache_creation_input_tokens,
        );

        Ok(LlmTurnOutput {
            proposal,
            input_tokens: self.input_tokens,
            output_tokens: self.output_tokens,
            cache_read_input_tokens: self.cache_read_input_tokens,
            cache_creation_input_tokens: self.cache_creation_input_tokens,
            cost_picodollars,
            finish_reason: self.finish_reason,
            has_thinking: self.has_thinking,
        })
    }
}

/// Convenience one-shot parser for serverless hosts (`openma-wasm`) that buffer an entire
/// SSE or JSON HTTP response body and decode it through the exact same Ring 1 codec.
pub fn parse_llm_http_response(
    provider: &str,
    model: &str,
    step_index: usize,
    belief: &Belief,
    content_type: &str,
    body: &str,
) -> Result<LlmTurnOutput, String> {
    let wire = LlmWireProvider::parse(provider)?;
    let registry = DynamicToolRegistry::from_belief(belief);
    let mut session = LlmStreamSession::new(wire, model, step_index, registry);

    if content_type.to_ascii_lowercase().contains("text/event-stream") {
        for raw_line in body.lines() {
            let line = raw_line.trim_end_matches('\r');
            if line.starts_with("data:") {
                let (_deltas, keep_going) = session.feed_sse_data(line);
                if !keep_going {
                    break;
                }
            }
        }
        session.finish()
    } else {
        let json: serde_json::Value = serde_json::from_str(body)
            .map_err(|e| format!("{} invalid JSON response: {e}", wire.canonical_name()))?;
        let (out, _deltas) = session.parse_complete_json(&json)?;
        Ok(out)
    }
}
