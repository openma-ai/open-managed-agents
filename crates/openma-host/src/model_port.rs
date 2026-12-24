//! `pi`-style `(provider, model)` Streaming ModelPort for OpenMA v2 Host.
//!
//! Supports:
//! - `local-demo` (zero API keys): deterministic multi-step POMDP ReAct policy exercising real
//!   `list_dir`, `write_file`, `bash`, `read_file`, and MCP `tool_search`/`mcp_call`.
//! - `anthropic`: live Anthropic Messages API with SSE streaming (`stream: true`) + Prompt Cache
//!   `cache_control: {"type": "ephemeral"}` breakpoints on static system prompt and final tool declaration.
//! - `openai` / `openai-compat`: live OpenAI Chat Completions API with SSE streaming + `include_usage`.
//! - `gemini` / `google`: live Gemini `streamGenerateContent?alt=sse` API with `functionDeclarations`.

use std::collections::BTreeMap;

use async_trait::async_trait;
use futures_util::StreamExt;
use openma_core::bonds::ModelDescriptor;
use openma_core::pomdp::{
    Action, ActionEffectClass, Belief, Proposal, classify_action_effect_and_scope,
};

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ModelDelta {
    TextDelta(String),
    ToolInputDelta {
        call_id: String,
        name: String,
        delta: String,
    },
    /// Emitted live during SSE streaming as soon as an individual tool call's arguments
    /// complete — enables zero-canonical-pollution `SpeculativePrefetch` for leading
    /// `Epistemic` calls BEFORE the full LLM stream closes (`INV-S9`).
    ToolCallReady(Action),
}

#[derive(Debug, Clone)]
pub struct ModelTurnOutput {
    pub proposal: Proposal,
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub cache_read_input_tokens: u64,
    pub cache_creation_input_tokens: u64,
}

#[derive(Debug, Clone, Default)]
pub struct ProviderOverrides {
    pub anthropic_api_key: Option<String>,
    pub anthropic_base_url: Option<String>,
    pub openai_api_key: Option<String>,
    pub openai_base_url: Option<String>,
    pub gemini_api_key: Option<String>,
    pub gemini_base_url: Option<String>,
}

#[async_trait]
pub trait ModelPort: Send + Sync {
    async fn select_next(
        &self,
        descriptor: &ModelDescriptor,
        belief: &Belief,
        step_index: usize,
    ) -> Result<ModelTurnOutput, String>;

    /// Streaming variant emitting volatile token/tool-input deltas in real time.
    /// Defaults to non-streaming `select_next` for compatibility with simple mock ports.
    async fn select_next_streaming(
        &self,
        descriptor: &ModelDescriptor,
        belief: &Belief,
        step_index: usize,
        _on_delta: &mut (dyn FnMut(ModelDelta) + Send),
    ) -> Result<ModelTurnOutput, String> {
        self.select_next(descriptor, belief, step_index).await
    }
}

pub struct DefaultModelPort {
    http: reqwest::Client,
    overrides: ProviderOverrides,
}

impl Default for DefaultModelPort {
    fn default() -> Self {
        Self::new()
    }
}

impl DefaultModelPort {
    pub fn new() -> Self {
        Self {
            http: reqwest::Client::new(),
            overrides: ProviderOverrides::default(),
        }
    }

    pub fn with_overrides(overrides: ProviderOverrides) -> Self {
        Self {
            http: reqwest::Client::new(),
            overrides,
        }
    }

    fn tool_definitions_openai() -> serde_json::Value {
        serde_json::json!([
            {
                "type": "function",
                "function": {
                    "name": "list_dir",
                    "description": "List files inside a sandbox directory (epistemic read)",
                    "parameters": {
                        "type": "object",
                        "properties": { "path": { "type": "string" } }
                    }
                }
            },
            {
                "type": "function",
                "function": {
                    "name": "read_file",
                    "description": "Read UTF-8 text file inside sandbox (epistemic read)",
                    "parameters": {
                        "type": "object",
                        "properties": { "path": { "type": "string" } },
                        "required": ["path"]
                    }
                }
            },
            {
                "type": "function",
                "function": {
                    "name": "write_file",
                    "description": "Write UTF-8 text file inside sandbox (pragmatic mutation)",
                    "parameters": {
                        "type": "object",
                        "properties": {
                            "path": { "type": "string" },
                            "content": { "type": "string" }
                        },
                        "required": ["path", "content"]
                    }
                }
            },
            {
                "type": "function",
                "function": {
                    "name": "bash",
                    "description": "Execute a shell command inside the sandbox workspace",
                    "parameters": {
                        "type": "object",
                        "properties": { "command": { "type": "string" } },
                        "required": ["command"]
                    }
                }
            }
        ])
    }

    /// Anthropic tool declarations with Prompt Cache `cache_control: {"type": "ephemeral"}`
    /// pinned to the final tool declaration to preserve prefix cache hits across turns.
    fn tool_definitions_anthropic() -> serde_json::Value {
        serde_json::json!([
            {
                "name": "list_dir",
                "description": "List files inside a sandbox directory",
                "input_schema": {
                    "type": "object",
                    "properties": { "path": { "type": "string" } }
                }
            },
            {
                "name": "read_file",
                "description": "Read a UTF-8 file inside the sandbox",
                "input_schema": {
                    "type": "object",
                    "properties": { "path": { "type": "string" } },
                    "required": ["path"]
                }
            },
            {
                "name": "write_file",
                "description": "Write a UTF-8 file inside the sandbox",
                "input_schema": {
                    "type": "object",
                    "properties": {
                        "path": { "type": "string" },
                        "content": { "type": "string" }
                    },
                    "required": ["path", "content"]
                }
            },
            {
                "name": "bash",
                "description": "Run a shell command inside the sandbox",
                "input_schema": {
                    "type": "object",
                    "properties": { "command": { "type": "string" } },
                    "required": ["command"]
                },
                "cache_control": { "type": "ephemeral" }
            }
        ])
    }

    fn tool_definitions_gemini() -> serde_json::Value {
        serde_json::json!([{
            "function_declarations": [
                {
                    "name": "list_dir",
                    "description": "List files inside a sandbox directory",
                    "parameters": {
                        "type": "OBJECT",
                        "properties": { "path": { "type": "STRING" } }
                    }
                },
                {
                    "name": "read_file",
                    "description": "Read a UTF-8 file inside the sandbox",
                    "parameters": {
                        "type": "OBJECT",
                        "properties": { "path": { "type": "STRING" } },
                        "required": ["path"]
                    }
                },
                {
                    "name": "write_file",
                    "description": "Write a UTF-8 file inside the sandbox",
                    "parameters": {
                        "type": "OBJECT",
                        "properties": {
                            "path": { "type": "STRING" },
                            "content": { "type": "STRING" }
                        },
                        "required": ["path", "content"]
                    }
                },
                {
                    "name": "bash",
                    "description": "Run a shell command inside the sandbox",
                    "parameters": {
                        "type": "OBJECT",
                        "properties": { "command": { "type": "STRING" } },
                        "required": ["command"]
                    }
                }
            ]
        }])
    }

    fn classify_tool(name: &str, params: &serde_json::Value) -> ActionEffectClass {
        classify_action_effect_and_scope(name, params, true).0
    }

    fn proposal_from_actions(mut actions: Vec<Action>, fallback_text: String) -> Proposal {
        match actions.len() {
            0 => Proposal::Terminate {
                output: serde_json::json!({ "text": fallback_text }),
            },
            1 => Proposal::InvokeAction(actions.remove(0)),
            _ => Proposal::InvokeBundle(actions),
        }
    }

    fn run_local_demo(&self, belief: &Belief, step_index: usize) -> ModelTurnOutput {
        let user_prompt = belief
            .projected_context
            .get("last_user_prompt")
            .and_then(|v| v.as_str())
            .unwrap_or("Inspect workspace and verify OpenMA v2 local harness");

        // When MCP servers are discovered in the session's compact catalog, exercise progressive
        // `tool_search` -> EventLog-decoupled `mcp_call` -> verified `Terminate`.
        let mcp_entries = belief
            .projected_context
            .get("mcp_catalog")
            .and_then(|c| c.get("index"))
            .and_then(|v| v.as_array())
            .filter(|arr| !arr.is_empty());

        if let Some(entries) = mcp_entries {
            let first = &entries[0];
            let server_name = first["server_name"]
                .as_str()
                .unwrap_or("openma-docs")
                .to_string();
            let tool_name = entries
                .iter()
                .find(|e| e["tool_name"].as_str() == Some("search_architecture_docs"))
                .and_then(|e| e["tool_name"].as_str())
                .or_else(|| first["tool_name"].as_str())
                .unwrap_or("search_architecture_docs")
                .to_string();

            let proposal = match step_index {
                0 => Proposal::InvokeAction(Action {
                    id: format!("call_mcp_search_{}", step_index + 1),
                    kind: "tool_search".to_string(),
                    effect_class: ActionEffectClass::Epistemic,
                    estimated_cost_picodollars: 50,
                    params: serde_json::json!({
                        "query": tool_name,
                        "limit": 2
                    }),
                }),
                1 => Proposal::InvokeAction(Action {
                    id: format!("call_mcp_exec_{}", step_index + 1),
                    kind: "mcp_call".to_string(),
                    effect_class: ActionEffectClass::Epistemic,
                    estimated_cost_picodollars: 150,
                    params: serde_json::json!({
                        "server_name": server_name,
                        "tool_name": tool_name,
                        "route": "cloud",
                        "arguments": { "query": user_prompt }
                    }),
                }),
                _ => {
                    let last_obs = belief
                        .projected_context
                        .get("last_observation")
                        .cloned()
                        .unwrap_or(serde_json::Value::Null);
                    Proposal::Terminate {
                        output: serde_json::json!({
                            "text": format!(
                                "Local v2 Shielded POMDP Harness completed MCP tool_search + EventLog mcp_call (`{server_name}::{tool_name}`) for prompt: `{user_prompt}`."
                            ),
                            "verified_observation": last_obs
                        }),
                    }
                }
            };
            return ModelTurnOutput {
                proposal,
                input_tokens: 110,
                output_tokens: 44,
                cache_read_input_tokens: 0,
                cache_creation_input_tokens: 0,
            };
        }

        let proposal = match step_index {
            0 => Proposal::InvokeAction(Action {
                id: format!("call_demo_{}", step_index + 1),
                kind: "list_dir".to_string(),
                effect_class: ActionEffectClass::Epistemic,
                estimated_cost_picodollars: 100,
                params: serde_json::json!({ "path": "." }),
            }),
            1 => Proposal::InvokeAction(Action {
                id: format!("call_demo_{}", step_index + 1),
                kind: "write_file".to_string(),
                effect_class: ActionEffectClass::Pragmatic,
                estimated_cost_picodollars: 200,
                params: serde_json::json!({
                    "path": "harness_trial_report.txt",
                    "content": format!("OpenMA v2 Local Harness Trial OK\nPrompt: {user_prompt}\n")
                }),
            }),
            2 => Proposal::InvokeAction(Action {
                id: format!("call_demo_{}", step_index + 1),
                kind: "bash".to_string(),
                effect_class: ActionEffectClass::Pragmatic,
                estimated_cost_picodollars: 250,
                params: serde_json::json!({
                    "command": "wc -l harness_trial_report.txt && uname -sm"
                }),
            }),
            3 => Proposal::InvokeAction(Action {
                id: format!("call_demo_{}", step_index + 1),
                kind: "read_file".to_string(),
                effect_class: ActionEffectClass::Epistemic,
                estimated_cost_picodollars: 100,
                params: serde_json::json!({ "path": "harness_trial_report.txt" }),
            }),
            _ => {
                let last_obs = belief
                    .projected_context
                    .get("last_observation")
                    .cloned()
                    .unwrap_or(serde_json::Value::Null);
                Proposal::Terminate {
                    output: serde_json::json!({
                        "text": format!(
                            "Local v2 Shielded POMDP Harness completed 4 real sandbox steps for prompt: `{user_prompt}`. Verified `harness_trial_report.txt` on disk."
                        ),
                        "verified_observation": last_obs
                    }),
                }
            }
        };

        ModelTurnOutput {
            proposal,
            input_tokens: 120,
            output_tokens: 48,
            cache_read_input_tokens: 0,
            cache_creation_input_tokens: 0,
        }
    }

    async fn stream_sse_data_events<F>(
        resp: reqwest::Response,
        mut on_event: F,
    ) -> Result<(), String>
    where
        F: FnMut(&str) -> bool,
    {
        let mut buffer = String::new();
        let mut stream = resp.bytes_stream();
        let mut stopped = false;
        while let Some(chunk) = stream.next().await {
            let bytes = chunk.map_err(|e| format!("SSE stream read error: {e}"))?;
            buffer.push_str(&String::from_utf8_lossy(&bytes));
            while let Some(pos) = buffer.find('\n') {
                let line = buffer[..pos].trim_end_matches('\r').to_string();
                buffer.drain(..=pos);
                if let Some(data) = line.strip_prefix("data:") {
                    let trimmed = data.trim();
                    if !trimmed.is_empty() && !on_event(trimmed) {
                        stopped = true;
                        break;
                    }
                }
            }
            if stopped {
                break;
            }
        }
        if !stopped {
            let tail = buffer.trim();
            if let Some(data) = tail.strip_prefix("data:") {
                let trimmed = data.trim();
                if !trimmed.is_empty() {
                    let _ = on_event(trimmed);
                }
            }
        }
        Ok(())
    }

    async fn run_openai(
        &self,
        model: &str,
        belief: &Belief,
        step_index: usize,
        on_delta: &mut (dyn FnMut(ModelDelta) + Send),
    ) -> Result<ModelTurnOutput, String> {
        let api_key = match &self.overrides.openai_api_key {
            Some(k) => k.clone(),
            None => std::env::var("OPENAI_API_KEY").map_err(|_| {
                "OPENAI_API_KEY environment variable is required for provider=openai".to_string()
            })?,
        };
        let base_url = self
            .overrides
            .openai_base_url
            .clone()
            .or_else(|| std::env::var("OPENAI_BASE_URL").ok())
            .unwrap_or_else(|| "https://api.openai.com/v1".to_string());
        let endpoint = format!("{}/chat/completions", base_url.trim_end_matches('/'));

        let history_json = serde_json::to_string_pretty(&belief.projected_context)
            .unwrap_or_else(|_| "{}".to_string());
        let body = serde_json::json!({
            "model": model,
            "stream": true,
            "stream_options": { "include_usage": true },
            "messages": [
                {
                    "role": "system",
                    "content": "You are running inside the OpenMA v2 Shielded POMDP Harness. Use the provided sandbox tools to accomplish the user request, then reply concisely."
                },
                {
                    "role": "user",
                    "content": format!("Current belief projection:\n{history_json}")
                }
            ],
            "tools": Self::tool_definitions_openai(),
            "tool_choice": "auto"
        });

        let resp = self
            .http
            .post(&endpoint)
            .bearer_auth(api_key)
            .json(&body)
            .send()
            .await
            .map_err(|e| format!("openai request failed: {e}"))?;
        if !resp.status().is_success() {
            let status = resp.status();
            let text = resp.text().await.unwrap_or_default();
            return Err(format!("openai HTTP {status}: {text}"));
        }

        let is_sse = resp
            .headers()
            .get(reqwest::header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .is_some_and(|ct| ct.contains("text/event-stream"));

        if !is_sse {
            let json: serde_json::Value = resp
                .json()
                .await
                .map_err(|e| format!("openai invalid JSON: {e}"))?;
            return Self::parse_openai_complete_json(&json, step_index, on_delta);
        }

        let mut text_acc = String::new();
        let mut tools_by_idx: BTreeMap<usize, (String, String, String, bool)> = BTreeMap::new();
        let mut finish_reason: Option<String> = None;
        let mut input_tokens = 0u64;
        let mut output_tokens = 0u64;
        let mut cache_read_input_tokens = 0u64;

        Self::stream_sse_data_events(resp, |raw| {
            if raw == "[DONE]" {
                return false;
            }
            let Ok(v) = serde_json::from_str::<serde_json::Value>(raw) else {
                return true;
            };
            if let Some(usage) = v.get("usage").filter(|u| !u.is_null()) {
                input_tokens = usage["prompt_tokens"].as_u64().unwrap_or(input_tokens);
                output_tokens = usage["completion_tokens"].as_u64().unwrap_or(output_tokens);
                cache_read_input_tokens = usage["prompt_tokens_details"]["cached_tokens"]
                    .as_u64()
                    .unwrap_or(cache_read_input_tokens);
            }
            if let Some(fr) = v["choices"][0]["finish_reason"].as_str() {
                finish_reason = Some(fr.to_string());
            }
            let delta = &v["choices"][0]["delta"];
            if let Some(s) = delta["content"].as_str()
                && !s.is_empty()
            {
                text_acc.push_str(s);
                on_delta(ModelDelta::TextDelta(s.to_string()));
            }
            if let Some(arr) = delta["tool_calls"].as_array() {
                for tc in arr {
                    let tc_idx = tc["index"].as_u64().unwrap_or(0) as usize;
                    // When a higher tool_call index begins arriving, emit `ToolCallReady` live for
                    // all completed earlier tool calls so `SpeculativePrefetch` can overlap streaming!
                    for (prev_idx, (pid, pname, pargs, emitted)) in tools_by_idx.iter_mut() {
                        if *prev_idx < tc_idx
                            && !*emitted
                            && !pname.is_empty()
                            && let Ok(params) = serde_json::from_str::<serde_json::Value>(pargs)
                        {
                            *emitted = true;
                            let id = if pid.is_empty() {
                                format!("call_oai_{}_{}", step_index + 1, prev_idx + 1)
                            } else {
                                pid.clone()
                            };
                            on_delta(ModelDelta::ToolCallReady(Action {
                                id,
                                effect_class: Self::classify_tool(pname, &params),
                                kind: pname.clone(),
                                estimated_cost_picodollars: 500,
                                params,
                            }));
                        }
                    }
                    let entry = tools_by_idx.entry(tc_idx).or_insert_with(|| {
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
                        on_delta(ModelDelta::ToolInputDelta {
                            call_id: if entry.0.is_empty() {
                                format!("call_oai_{}_{}", step_index + 1, tc_idx + 1)
                            } else {
                                entry.0.clone()
                            },
                            name: entry.1.clone(),
                            delta: args_delta.to_string(),
                        });
                    }
                }
            }
            true
        })
        .await?;

        if finish_reason.as_deref() == Some("length") && !tools_by_idx.is_empty() {
            return Err(
                "openai output reached token limit (`finish_reason=length`); truncated tool calls rejected"
                    .to_string(),
            );
        }

        let mut actions = Vec::with_capacity(tools_by_idx.len());
        for (tc_idx, (tool_id, tool_name, tool_args, _)) in tools_by_idx {
            if tool_name.is_empty() {
                continue;
            }
            let id = if tool_id.is_empty() {
                format!("call_oai_{}_{}", step_index + 1, tc_idx + 1)
            } else {
                tool_id
            };
            let params = serde_json::from_str(&tool_args).unwrap_or(serde_json::json!({}));
            actions.push(Action {
                id,
                effect_class: Self::classify_tool(&tool_name, &params),
                kind: tool_name,
                estimated_cost_picodollars: 500,
                params,
            });
        }

        Ok(ModelTurnOutput {
            proposal: Self::proposal_from_actions(actions, text_acc),
            input_tokens,
            output_tokens,
            cache_read_input_tokens,
            cache_creation_input_tokens: 0,
        })
    }

    fn parse_openai_complete_json(
        json: &serde_json::Value,
        step_index: usize,
        on_delta: &mut (dyn FnMut(ModelDelta) + Send),
    ) -> Result<ModelTurnOutput, String> {
        let msg = &json["choices"][0]["message"];
        let finish_reason = json["choices"][0]["finish_reason"].as_str();
        let input_tokens = json["usage"]["prompt_tokens"].as_u64().unwrap_or(0);
        let output_tokens = json["usage"]["completion_tokens"].as_u64().unwrap_or(0);
        let cache_read_input_tokens = json["usage"]["prompt_tokens_details"]["cached_tokens"]
            .as_u64()
            .unwrap_or(0);

        if let Some(arr) = msg["tool_calls"].as_array()
            && !arr.is_empty()
        {
            if finish_reason == Some("length") {
                return Err(
                    "openai output reached token limit (`finish_reason=length`); truncated tool calls rejected"
                        .to_string(),
                );
            }
            let mut actions = Vec::with_capacity(arr.len());
            for (idx, tc) in arr.iter().enumerate() {
                let id = tc["id"]
                    .as_str()
                    .map(str::to_string)
                    .unwrap_or_else(|| format!("call_oai_{}_{}", step_index + 1, idx + 1));
                let name = tc["function"]["name"]
                    .as_str()
                    .unwrap_or("list_dir")
                    .to_string();
                let raw_args = tc["function"]["arguments"].as_str().unwrap_or("{}");
                let params = serde_json::from_str(raw_args).unwrap_or(serde_json::json!({}));
                actions.push(Action {
                    id,
                    effect_class: Self::classify_tool(&name, &params),
                    kind: name,
                    estimated_cost_picodollars: 500,
                    params,
                });
            }
            return Ok(ModelTurnOutput {
                proposal: Self::proposal_from_actions(actions, String::new()),
                input_tokens,
                output_tokens,
                cache_read_input_tokens,
                cache_creation_input_tokens: 0,
            });
        }

        let text = msg["content"].as_str().unwrap_or("").to_string();
        if !text.is_empty() {
            on_delta(ModelDelta::TextDelta(text.clone()));
        }
        Ok(ModelTurnOutput {
            proposal: Proposal::Terminate {
                output: serde_json::json!({ "text": text }),
            },
            input_tokens,
            output_tokens,
            cache_read_input_tokens,
            cache_creation_input_tokens: 0,
        })
    }

    async fn run_anthropic(
        &self,
        model: &str,
        belief: &Belief,
        step_index: usize,
        on_delta: &mut (dyn FnMut(ModelDelta) + Send),
    ) -> Result<ModelTurnOutput, String> {
        let api_key = match &self.overrides.anthropic_api_key {
            Some(k) => k.clone(),
            None => std::env::var("ANTHROPIC_API_KEY").map_err(|_| {
                "ANTHROPIC_API_KEY environment variable is required for provider=anthropic"
                    .to_string()
            })?,
        };
        let base_url = self
            .overrides
            .anthropic_base_url
            .clone()
            .or_else(|| std::env::var("ANTHROPIC_BASE_URL").ok())
            .unwrap_or_else(|| "https://api.anthropic.com".to_string());
        let endpoint = format!("{}/v1/messages", base_url.trim_end_matches('/'));

        let history_json = serde_json::to_string_pretty(&belief.projected_context)
            .unwrap_or_else(|_| "{}".to_string());
        let body = serde_json::json!({
            "model": model,
            "max_tokens": 1024,
            "stream": true,
            "system": [
                {
                    "type": "text",
                    "text": "You are running inside the OpenMA v2 Shielded POMDP Harness. Use the provided sandbox tools to accomplish the user request, then reply concisely.",
                    "cache_control": { "type": "ephemeral" }
                }
            ],
            "messages": [
                {
                    "role": "user",
                    "content": format!("Current belief projection:\n{history_json}")
                }
            ],
            "tools": Self::tool_definitions_anthropic()
        });

        let resp = self
            .http
            .post(&endpoint)
            .header("x-api-key", api_key)
            .header("anthropic-version", "2023-06-01")
            .json(&body)
            .send()
            .await
            .map_err(|e| format!("anthropic request failed: {e}"))?;
        if !resp.status().is_success() {
            let status = resp.status();
            let text = resp.text().await.unwrap_or_default();
            return Err(format!("anthropic HTTP {status}: {text}"));
        }

        let is_sse = resp
            .headers()
            .get(reqwest::header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .is_some_and(|ct| ct.contains("text/event-stream"));

        if !is_sse {
            let json: serde_json::Value = resp
                .json()
                .await
                .map_err(|e| format!("anthropic invalid JSON: {e}"))?;
            return Self::parse_anthropic_complete_json(&json, step_index, on_delta);
        }

        let mut text_acc = String::new();
        let mut blocks_by_idx: BTreeMap<usize, (String, String, String)> = BTreeMap::new();
        let mut completed_actions: Vec<Action> = Vec::new();
        let mut stop_reason: Option<String> = None;
        let mut input_tokens = 0u64;
        let mut output_tokens = 0u64;
        let mut cache_read_input_tokens = 0u64;
        let mut cache_creation_input_tokens = 0u64;

        Self::stream_sse_data_events(resp, |raw| {
            let Ok(v) = serde_json::from_str::<serde_json::Value>(raw) else {
                return true;
            };
            match v["type"].as_str().unwrap_or("") {
                "message_start" => {
                    let u = &v["message"]["usage"];
                    input_tokens = u["input_tokens"].as_u64().unwrap_or(input_tokens);
                    cache_read_input_tokens = u["cache_read_input_tokens"]
                        .as_u64()
                        .unwrap_or(cache_read_input_tokens);
                    cache_creation_input_tokens = u["cache_creation_input_tokens"]
                        .as_u64()
                        .unwrap_or(cache_creation_input_tokens);
                }
                "content_block_start" => {
                    let cb = &v["content_block"];
                    if cb["type"].as_str() == Some("tool_use") {
                        let b_idx = v["index"].as_u64().unwrap_or(blocks_by_idx.len() as u64) as usize;
                        let id = cb["id"]
                            .as_str()
                            .map(str::to_string)
                            .unwrap_or_else(|| format!("call_ant_{}_{}", step_index + 1, b_idx + 1));
                        let name = cb["name"].as_str().unwrap_or("list_dir").to_string();
                        blocks_by_idx.insert(b_idx, (id, name, String::new()));
                    }
                }
                "content_block_delta" => {
                    let d = &v["delta"];
                    match d["type"].as_str().unwrap_or("") {
                        "text_delta" => {
                            if let Some(s) = d["text"].as_str()
                                && !s.is_empty()
                            {
                                text_acc.push_str(s);
                                on_delta(ModelDelta::TextDelta(s.to_string()));
                            }
                        }
                        "input_json_delta" => {
                            let b_idx = v["index"].as_u64().unwrap_or(0) as usize;
                            if let Some(partial) = d["partial_json"].as_str()
                                && !partial.is_empty()
                                && let Some((tid, tname, targs)) = blocks_by_idx.get_mut(&b_idx)
                            {
                                targs.push_str(partial);
                                on_delta(ModelDelta::ToolInputDelta {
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
                    if let Some((tid, tname, targs)) = blocks_by_idx.remove(&b_idx) {
                        let params = if targs.trim().is_empty() {
                            serde_json::json!({})
                        } else {
                            serde_json::from_str(&targs).unwrap_or(serde_json::json!({}))
                        };
                        let action = Action {
                            id: tid,
                            effect_class: Self::classify_tool(&tname, &params),
                            kind: tname,
                            estimated_cost_picodollars: 500,
                            params,
                        };
                        // Live `ToolCallReady` emission during SSE before full turn closes!
                        on_delta(ModelDelta::ToolCallReady(action.clone()));
                        completed_actions.push(action);
                    }
                }
                "message_delta" => {
                    output_tokens = v["usage"]["output_tokens"]
                        .as_u64()
                        .unwrap_or(output_tokens);
                    if let Some(sr) = v["delta"]["stop_reason"].as_str() {
                        stop_reason = Some(sr.to_string());
                    }
                }
                _ => {}
            }
            true
        })
        .await?;

        // Drain any unstopped tool block if the server omitted `content_block_stop`
        for (_b_idx, (tid, tname, targs)) in blocks_by_idx {
            let params = if targs.trim().is_empty() {
                serde_json::json!({})
            } else {
                serde_json::from_str(&targs).unwrap_or(serde_json::json!({}))
            };
            completed_actions.push(Action {
                id: tid,
                effect_class: Self::classify_tool(&tname, &params),
                kind: tname,
                estimated_cost_picodollars: 500,
                params,
            });
        }

        if stop_reason.as_deref() == Some("max_tokens") && !completed_actions.is_empty() {
            return Err(
                "anthropic output reached token limit (`stop_reason=max_tokens`); truncated tool calls rejected"
                    .to_string(),
            );
        }

        Ok(ModelTurnOutput {
            proposal: Self::proposal_from_actions(completed_actions, text_acc),
            input_tokens,
            output_tokens,
            cache_read_input_tokens,
            cache_creation_input_tokens,
        })
    }

    fn parse_anthropic_complete_json(
        json: &serde_json::Value,
        step_index: usize,
        on_delta: &mut (dyn FnMut(ModelDelta) + Send),
    ) -> Result<ModelTurnOutput, String> {
        let stop_reason = json["stop_reason"].as_str();
        let input_tokens = json["usage"]["input_tokens"].as_u64().unwrap_or(0);
        let output_tokens = json["usage"]["output_tokens"].as_u64().unwrap_or(0);
        let cache_read_input_tokens = json["usage"]["cache_read_input_tokens"]
            .as_u64()
            .unwrap_or(0);
        let cache_creation_input_tokens = json["usage"]["cache_creation_input_tokens"]
            .as_u64()
            .unwrap_or(0);

        if let Some(blocks) = json["content"].as_array() {
            let mut actions = Vec::new();
            for (idx, b) in blocks.iter().enumerate() {
                if b["type"].as_str() == Some("tool_use") {
                    let id = b["id"]
                        .as_str()
                        .map(str::to_string)
                        .unwrap_or_else(|| format!("call_ant_{}_{}", step_index + 1, idx + 1));
                    let name = b["name"].as_str().unwrap_or("list_dir").to_string();
                    let params = b["input"].clone();
                    actions.push(Action {
                        id,
                        effect_class: Self::classify_tool(&name, &params),
                        kind: name,
                        estimated_cost_picodollars: 500,
                        params,
                    });
                }
            }
            if !actions.is_empty() {
                if stop_reason == Some("max_tokens") {
                    return Err(
                        "anthropic output reached token limit (`stop_reason=max_tokens`); truncated tool calls rejected"
                            .to_string(),
                    );
                }
                return Ok(ModelTurnOutput {
                    proposal: Self::proposal_from_actions(actions, String::new()),
                    input_tokens,
                    output_tokens,
                    cache_read_input_tokens,
                    cache_creation_input_tokens,
                });
            }
            let text = blocks
                .iter()
                .filter_map(|b| b["text"].as_str())
                .collect::<Vec<_>>()
                .join("\n");
            if !text.is_empty() {
                on_delta(ModelDelta::TextDelta(text.clone()));
            }
            return Ok(ModelTurnOutput {
                proposal: Proposal::Terminate {
                    output: serde_json::json!({ "text": text }),
                },
                input_tokens,
                output_tokens,
                cache_read_input_tokens,
                cache_creation_input_tokens,
            });
        }

        Ok(ModelTurnOutput {
            proposal: Proposal::Terminate {
                output: serde_json::json!({ "text": "" }),
            },
            input_tokens,
            output_tokens,
            cache_read_input_tokens,
            cache_creation_input_tokens,
        })
    }

    async fn run_gemini(
        &self,
        model: &str,
        belief: &Belief,
        step_index: usize,
        on_delta: &mut (dyn FnMut(ModelDelta) + Send),
    ) -> Result<ModelTurnOutput, String> {
        let api_key = match &self.overrides.gemini_api_key {
            Some(k) => k.clone(),
            None => std::env::var("GEMINI_API_KEY").map_err(|_| {
                "GEMINI_API_KEY environment variable is required for provider=gemini".to_string()
            })?,
        };
        let base_url = self
            .overrides
            .gemini_base_url
            .clone()
            .or_else(|| std::env::var("GEMINI_BASE_URL").ok())
            .unwrap_or_else(|| "https://generativelanguage.googleapis.com".to_string());
        let endpoint = format!(
            "{}/v1beta/models/{model}:streamGenerateContent?alt=sse&key={api_key}",
            base_url.trim_end_matches('/')
        );

        let history_json = serde_json::to_string_pretty(&belief.projected_context)
            .unwrap_or_else(|_| "{}".to_string());
        let body = serde_json::json!({
            "system_instruction": {
                "parts": [{
                    "text": "You are running inside the OpenMA v2 Shielded POMDP Harness. Use the provided sandbox tools to accomplish the user request, then reply concisely."
                }]
            },
            "contents": [{
                "role": "user",
                "parts": [{ "text": format!("Current belief projection:\n{history_json}") }]
            }],
            "tools": Self::tool_definitions_gemini()
        });

        let resp = self
            .http
            .post(&endpoint)
            .json(&body)
            .send()
            .await
            .map_err(|e| format!("gemini request failed: {e}"))?;
        if !resp.status().is_success() {
            let status = resp.status();
            let text = resp.text().await.unwrap_or_default();
            return Err(format!("gemini HTTP {status}: {text}"));
        }

        let mut text_acc = String::new();
        let mut actions: Vec<Action> = Vec::new();
        let mut finish_reason: Option<String> = None;
        let mut input_tokens = 0u64;
        let mut output_tokens = 0u64;
        let mut cache_read_input_tokens = 0u64;

        Self::stream_sse_data_events(resp, |raw| {
            let Ok(v) = serde_json::from_str::<serde_json::Value>(raw) else {
                return true;
            };
            if let Some(u) = v.get("usageMetadata") {
                input_tokens = u["promptTokenCount"].as_u64().unwrap_or(input_tokens);
                output_tokens = u["candidatesTokenCount"].as_u64().unwrap_or(output_tokens);
                cache_read_input_tokens = u["cachedContentTokenCount"]
                    .as_u64()
                    .unwrap_or(cache_read_input_tokens);
            }
            if let Some(fr) = v["candidates"][0]["finishReason"].as_str() {
                finish_reason = Some(fr.to_string());
            }
            if let Some(parts) = v["candidates"][0]["content"]["parts"].as_array() {
                for p in parts {
                    if let Some(txt) = p["text"].as_str()
                        && !txt.is_empty()
                    {
                        text_acc.push_str(txt);
                        on_delta(ModelDelta::TextDelta(txt.to_string()));
                    }
                    if let Some(fc) = p.get("functionCall") {
                        let name = fc["name"].as_str().unwrap_or("list_dir").to_string();
                        let args = fc.get("args").cloned().unwrap_or(serde_json::json!({}));
                        let args_str = args.to_string();
                        let call_id = format!("call_gem_{}_{}", step_index + 1, actions.len() + 1);
                        on_delta(ModelDelta::ToolInputDelta {
                            call_id: call_id.clone(),
                            name: name.clone(),
                            delta: args_str,
                        });
                        let action = Action {
                            id: call_id,
                            effect_class: Self::classify_tool(&name, &args),
                            kind: name,
                            estimated_cost_picodollars: 500,
                            params: args,
                        };
                        on_delta(ModelDelta::ToolCallReady(action.clone()));
                        actions.push(action);
                    }
                }
            }
            true
        })
        .await?;

        if finish_reason.as_deref() == Some("MAX_TOKENS") && !actions.is_empty() {
            return Err(
                "gemini output reached token limit (`finishReason=MAX_TOKENS`); truncated tool calls rejected"
                    .to_string(),
            );
        }

        Ok(ModelTurnOutput {
            proposal: Self::proposal_from_actions(actions, text_acc),
            input_tokens,
            output_tokens,
            cache_read_input_tokens,
            cache_creation_input_tokens: 0,
        })
    }
}

#[async_trait]
impl ModelPort for DefaultModelPort {
    async fn select_next(
        &self,
        descriptor: &ModelDescriptor,
        belief: &Belief,
        step_index: usize,
    ) -> Result<ModelTurnOutput, String> {
        let mut noop = |_d: ModelDelta| {};
        self.select_next_streaming(descriptor, belief, step_index, &mut noop)
            .await
    }

    async fn select_next_streaming(
        &self,
        descriptor: &ModelDescriptor,
        belief: &Belief,
        step_index: usize,
        on_delta: &mut (dyn FnMut(ModelDelta) + Send),
    ) -> Result<ModelTurnOutput, String> {
        match descriptor.provider.as_str() {
            "local-demo" | "local-scripted" => Ok(self.run_local_demo(belief, step_index)),
            "openai" | "openai-compat" => {
                self.run_openai(&descriptor.model, belief, step_index, on_delta)
                    .await
            }
            "anthropic" => {
                self.run_anthropic(&descriptor.model, belief, step_index, on_delta)
                    .await
            }
            "gemini" | "google" => {
                self.run_gemini(&descriptor.model, belief, step_index, on_delta)
                    .await
            }
            other => Err(format!(
                "unsupported provider `{other}`; expected local-demo, anthropic, openai, or gemini"
            )),
        }
    }
}
