//! Thin Host HTTP Client (`reqwest`) driving the pure Ring 1 Sans-I/O LLM Protocol Codec
//! (`openma_core::llm`, governed by `spec/protocols/kernel/model_stream_protocol.ilvm`).
//!
//! Zero duplicated provider JSON/SSE formatting or parsing: Anthropic Messages, OpenAI Chat &
//! Compat, OpenAI Responses API, and Gemini all execute through the exact same Ring 1 Rust codec
//! that is compiled into `openma_wasm.wasm` for Vercel Serverless and Cloudflare Workers.

use async_trait::async_trait;
use futures_util::StreamExt;
use openma_core::bonds::ModelDescriptor;
pub use openma_core::llm::{LlmDelta as ModelDelta, make_mcp_wire_tool_name};
use openma_core::llm::{
    LlmRequestConfig, LlmStreamSession, LlmWireProvider, build_llm_http_request,
    compile_time_llm_preset,
};
use openma_core::pomdp::{Action, ActionEffectClass, Belief, Proposal};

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

/// Effective default LLM configuration resolved in priority order:
/// 1. Runtime env (`OPENMA_DEFAULT_PROVIDER` / `OPENMA_DEFAULT_MODEL` / `OPENMA_DEFAULT_BASE_URL`)
/// 2. Compile-time preset (`OPENMA_PRESET_PROVIDER` / `OPENMA_PRESET_MODEL` / `OPENMA_PRESET_BASE_URL`)
/// 3. Single compiled-in `llm-*` feature (for minimal single-provider builds)
/// 4. Safe zero-config fallback (`local-demo` / `local-demo-v2`)
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
pub struct DefaultLlmPreset {
    pub provider: String,
    pub model: String,
    pub base_url: Option<String>,
}

pub fn resolve_default_llm_preset() -> DefaultLlmPreset {
    let ct = compile_time_llm_preset();
    let provider = std::env::var("OPENMA_DEFAULT_PROVIDER")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .or_else(|| ct.provider.map(str::to_string))
        .unwrap_or_else(|| "local-demo".to_string());
    let model = std::env::var("OPENMA_DEFAULT_MODEL")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .or_else(|| ct.model.map(str::to_string))
        .unwrap_or_else(|| match provider.to_ascii_lowercase().as_str() {
            "anthropic" => "claude-sonnet-4-6".to_string(),
            "openai" | "openai-compat" => "gpt-4o".to_string(),
            "openai-responses" => "gpt-5".to_string(),
            "gemini" | "google" => "gemini-2.5-pro".to_string(),
            _ => "local-demo-v2".to_string(),
        });
    let base_url = std::env::var("OPENMA_DEFAULT_BASE_URL")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .or_else(|| ct.base_url.map(str::to_string));
    DefaultLlmPreset {
        provider,
        model,
        base_url,
    }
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
    fn build_pooled_http_client() -> reqwest::Client {
        reqwest::Client::builder()
            .pool_max_idle_per_host(16)
            .pool_idle_timeout(std::time::Duration::from_secs(90))
            .tcp_keepalive(std::time::Duration::from_secs(30))
            .connect_timeout(std::time::Duration::from_secs(10))
            .build()
            .unwrap_or_else(|_| reqwest::Client::new())
    }

    pub fn new() -> Self {
        Self {
            http: Self::build_pooled_http_client(),
            overrides: ProviderOverrides::default(),
        }
    }

    pub fn with_overrides(overrides: ProviderOverrides) -> Self {
        Self {
            http: Self::build_pooled_http_client(),
            overrides,
        }
    }

    fn resolve_wire_config(
        &self,
        provider: LlmWireProvider,
        model: &str,
    ) -> Result<LlmRequestConfig, String> {
        let default_base = resolve_default_llm_preset().base_url;
        let (api_key, base_url) = match provider {
            LlmWireProvider::Anthropic => {
                let key = match &self.overrides.anthropic_api_key {
                    Some(k) => k.clone(),
                    None => std::env::var("ANTHROPIC_API_KEY").map_err(|_| {
                        "ANTHROPIC_API_KEY environment variable is required for provider=anthropic"
                            .to_string()
                    })?,
                };
                let base = self
                    .overrides
                    .anthropic_base_url
                    .clone()
                    .or_else(|| std::env::var("ANTHROPIC_BASE_URL").ok())
                    .or(default_base);
                (key, base)
            }
            LlmWireProvider::OpenAi
            | LlmWireProvider::OpenAiCompat
            | LlmWireProvider::OpenAiResponses => {
                let key = match &self.overrides.openai_api_key {
                    Some(k) => k.clone(),
                    None => std::env::var("OPENAI_API_KEY").map_err(|_| {
                        "OPENAI_API_KEY environment variable is required for provider=openai"
                            .to_string()
                    })?,
                };
                let base = self
                    .overrides
                    .openai_base_url
                    .clone()
                    .or_else(|| std::env::var("OPENAI_BASE_URL").ok())
                    .or(default_base);
                (key, base)
            }
            LlmWireProvider::Gemini => {
                let key = match &self.overrides.gemini_api_key {
                    Some(k) => k.clone(),
                    None => std::env::var("GEMINI_API_KEY").map_err(|_| {
                        "GEMINI_API_KEY environment variable is required for provider=gemini"
                            .to_string()
                    })?,
                };
                let base = self
                    .overrides
                    .gemini_base_url
                    .clone()
                    .or_else(|| std::env::var("GEMINI_BASE_URL").ok())
                    .or(default_base);
                (key, base)
            }
        };

        Ok(LlmRequestConfig {
            provider: provider.canonical_name().to_string(),
            model: model.to_string(),
            api_key,
            base_url,
            stream: true,
            max_tokens: Some(1024),
            thinking_budget_tokens: None,
        })
    }

    async fn stream_sse_lines<F>(resp: reqwest::Response, mut on_line: F) -> Result<(), String>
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
                if line.starts_with("data:") && !on_line(&line) {
                    stopped = true;
                    break;
                }
            }
            if stopped {
                break;
            }
        }
        if !stopped {
            let tail = buffer.trim();
            if tail.starts_with("data:") {
                let _ = on_line(tail);
            }
        }
        Ok(())
    }

    /// Thin host HTTP executor whose retry, stream-drop reset, and terminal dispatch
    /// decisions are driven directly online by the ILVM-compiled `model_stream_protocol_v1::Machine`
    /// embedded in Ring 1 `LlmStreamSession`.
    async fn execute_wire_provider(
        &self,
        provider: LlmWireProvider,
        model: &str,
        belief: &Belief,
        step_index: usize,
        on_delta: &mut (dyn FnMut(ModelDelta) + Send),
    ) -> Result<ModelTurnOutput, String> {
        let cfg = self.resolve_wire_config(provider, model)?;
        let (http_spec, registry) = build_llm_http_request(&cfg, belief)?;
        let mut session = LlmStreamSession::new(provider, model, step_index, registry);

        loop {
            session.begin_http_attempt()?;
            let mut req_builder = self.http.post(&http_spec.url).json(&http_spec.body);
            for (k, v) in &http_spec.headers {
                if !k.eq_ignore_ascii_case("content-type") {
                    req_builder = req_builder.header(k.as_str(), v.as_str());
                }
            }

            let resp = match req_builder.send().await {
                Ok(r) => r,
                Err(e) => {
                    let msg = format!("{} request failed: {e}", provider.canonical_name());
                    if session.on_http_transient_failure()? {
                        tokio::time::sleep(std::time::Duration::from_millis(
                            150 * session.attempts(),
                        ))
                        .await;
                        continue;
                    }
                    return Err(msg);
                }
            };

            let status = resp.status();
            if !status.is_success() {
                let body_text = resp.text().await.unwrap_or_default();
                let msg = format!("{} HTTP {status}: {body_text}", provider.canonical_name());
                if status.as_u16() == 429 || status.is_server_error() {
                    if session.on_http_transient_failure()? {
                        tokio::time::sleep(std::time::Duration::from_millis(
                            200 * session.attempts(),
                        ))
                        .await;
                        continue;
                    }
                    return Err(msg);
                }
                session.on_http_terminal_failure()?;
                return Err(msg);
            }

            session.on_http_opened()?;
            let is_sse = resp
                .headers()
                .get(reqwest::header::CONTENT_TYPE)
                .and_then(|v| v.to_str().ok())
                .is_some_and(|ct| ct.contains("text/event-stream"));

            if !is_sse {
                let json: serde_json::Value = resp
                    .json()
                    .await
                    .map_err(|e| format!("{} invalid JSON: {e}", provider.canonical_name()))?;
                let (turn, deltas) = session.parse_complete_json(&json)?;
                for d in deltas {
                    on_delta(d);
                }
                return Ok(ModelTurnOutput {
                    proposal: turn.proposal,
                    input_tokens: turn.input_tokens,
                    output_tokens: turn.output_tokens,
                    cache_read_input_tokens: turn.cache_read_input_tokens,
                    cache_creation_input_tokens: turn.cache_creation_input_tokens,
                });
            }

            let stream_res = Self::stream_sse_lines(resp, |line| {
                let (deltas, keep_going) = session.feed_sse_data(line);
                for d in deltas {
                    on_delta(d);
                }
                keep_going
            })
            .await;

            if let Err(stream_err) = stream_res {
                if session.on_stream_drop()? {
                    tokio::time::sleep(std::time::Duration::from_millis(
                        150 * session.attempts(),
                    ))
                    .await;
                    continue;
                }
                return Err(stream_err);
            }

            let out = session.finish()?;
            return Ok(ModelTurnOutput {
                proposal: out.proposal,
                input_tokens: out.input_tokens,
                output_tokens: out.output_tokens,
                cache_read_input_tokens: out.cache_read_input_tokens,
                cache_creation_input_tokens: out.cache_creation_input_tokens,
            });
        }
    }

    fn run_local_demo(&self, belief: &Belief, step_index: usize) -> ModelTurnOutput {
        let user_prompt = belief
            .projected_context
            .get("last_user_prompt")
            .and_then(|v| v.as_str())
            .unwrap_or("Inspect workspace and verify OpenMA v2 local harness");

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
            other => {
                let wire = LlmWireProvider::parse(other)?;
                self.execute_wire_provider(wire, &descriptor.model, belief, step_index, on_delta)
                    .await
            }
        }
    }
}
