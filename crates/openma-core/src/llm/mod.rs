//! Pure Sans-I/O LLM Provider Protocol Codec (Ring 1, `#![forbid(unsafe_code)]`, `wasm32`-clean).
//!
//! Single source of truth shared identically by:
//! - Native Rust `openma-host` (paired with a thin async host HTTP client)
//! - Vercel Serverless & Cloudflare Workers via `openma_wasm.wasm` (paired with thin `fetch()`)
//!
//! Supported wire protocols:
//! - `anthropic`: Anthropic Messages API (`/v1/messages`) with Prompt Cache `cache_control: ephemeral`
//! - `openai` / `openai-compat`: OpenAI Chat Completions (`/chat/completions`, covers OpenAI, DeepSeek,
//!   Kimi, MiniMax, Qwen, OpenRouter, LiteLLM, Vercel AI Gateway)
//! - `openai-responses`: OpenAI Responses API (`/responses`)
//! - `gemini` / `google`: Google Gemini `generateContent` / `streamGenerateContent?alt=sse`
//!
//! State safety is checked online against Ring 0 ILVM-compiled `model_stream_protocol_v1`
//! (`INV-S13` / `INV-L11`, Z3 `PROVED_UNBOUNDED`, 7/7 mutants killed): truncated streams
//! (`length` / `max_tokens` / `MAX_TOKENS` / `incomplete`) NEVER dispatch partial tool calls.
//!
//! Modularized cleanly across focused Ring 1 sub-modules:
//! - `registry`: prompt-cache-preserving `DynamicToolRegistry` & MCP wire-name binding
//! - `messages`: provider-agnostic turn projection & HTTP request builders (`build_llm_http_request`)
//! - `stream`: ILVM `model_stream_protocol_v1`-driven incremental SSE/JSON decoder (`LlmStreamSession`)

mod messages;
mod models;
mod registry;
mod stream;

#[cfg(all(
    test,
    feature = "llm-anthropic",
    feature = "llm-openai",
    feature = "llm-gemini"
))]
mod tests;

pub use messages::{build_llm_http_request, build_system_prompt};
pub use models::{
    ModelCardRecord, ModelListPage, get_compiled_model, list_compiled_models,
    query_compiled_models,
};
pub use registry::{DynamicToolRegistry, DynamicToolSpec, make_mcp_wire_tool_name};
pub use stream::{LlmStreamSession, parse_llm_http_response, verify_model_stream_rv};

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

use crate::pomdp::{Action, Proposal};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum LlmWireProvider {
    Anthropic,
    OpenAi,
    OpenAiCompat,
    OpenAiResponses,
    Gemini,
}

impl LlmWireProvider {
    pub const fn is_compiled(self) -> bool {
        match self {
            Self::Anthropic => cfg!(feature = "llm-anthropic"),
            Self::OpenAi | Self::OpenAiCompat | Self::OpenAiResponses => {
                cfg!(feature = "llm-openai")
            }
            Self::Gemini => cfg!(feature = "llm-gemini"),
        }
    }

    pub const fn required_feature(self) -> &'static str {
        match self {
            Self::Anthropic => "llm-anthropic",
            Self::OpenAi | Self::OpenAiCompat | Self::OpenAiResponses => "llm-openai",
            Self::Gemini => "llm-gemini",
        }
    }

    pub fn enabled_providers() -> Vec<&'static str> {
        #[allow(unused_mut)]
        let mut out = Vec::new();
        #[cfg(feature = "llm-anthropic")]
        out.push("anthropic");
        #[cfg(feature = "llm-openai")]
        out.extend(["openai", "openai-compat", "openai-responses"]);
        #[cfg(feature = "llm-gemini")]
        out.push("gemini");
        out
    }

    pub fn parse(raw: &str) -> Result<Self, String> {
        let wire = match raw.trim().to_ascii_lowercase().as_str() {
            "anthropic" => Self::Anthropic,
            "openai" => Self::OpenAi,
            "openai-compat" => Self::OpenAiCompat,
            "openai-responses" => Self::OpenAiResponses,
            "gemini" | "google" => Self::Gemini,
            other => {
                return Err(format!(
                    "unsupported wire provider `{other}`; expected anthropic, openai, openai-compat, openai-responses, or gemini"
                ));
            }
        };
        if !wire.is_compiled() {
            return Err(format!(
                "wire provider `{}` is disabled in this minimal build (compile with feature `{}`)",
                wire.canonical_name(),
                wire.required_feature()
            ));
        }
        Ok(wire)
    }

    pub fn canonical_name(self) -> &'static str {
        match self {
            Self::Anthropic => "anthropic",
            Self::OpenAi => "openai",
            Self::OpenAiCompat => "openai-compat",
            Self::OpenAiResponses => "openai-responses",
            Self::Gemini => "gemini",
        }
    }
}

/// Optional compile-time preset LLM defaults (`OPENMA_PRESET_PROVIDER`, `OPENMA_PRESET_MODEL`,
/// `OPENMA_PRESET_BASE_URL`) baked cleanly at build time (100% pure Sans-I/O, `wasm32`-clean).
/// When omitted and exactly ONE `llm-*` feature family is compiled in, returns that provider family.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub struct CompileTimeLlmPreset {
    pub provider: Option<&'static str>,
    pub model: Option<&'static str>,
    pub base_url: Option<&'static str>,
}

pub const fn compile_time_llm_preset() -> CompileTimeLlmPreset {
    let preset_provider = option_env!("OPENMA_PRESET_PROVIDER");
    let inferred_provider = if preset_provider.is_some() {
        preset_provider
    } else if cfg!(feature = "llm-anthropic")
        && !cfg!(feature = "llm-openai")
        && !cfg!(feature = "llm-gemini")
    {
        Some("anthropic")
    } else if cfg!(feature = "llm-openai")
        && !cfg!(feature = "llm-anthropic")
        && !cfg!(feature = "llm-gemini")
    {
        Some("openai")
    } else if cfg!(feature = "llm-gemini")
        && !cfg!(feature = "llm-anthropic")
        && !cfg!(feature = "llm-openai")
    {
        Some("gemini")
    } else {
        None
    };
    CompileTimeLlmPreset {
        provider: inferred_provider,
        model: option_env!("OPENMA_PRESET_MODEL"),
        base_url: option_env!("OPENMA_PRESET_BASE_URL"),
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LlmRequestConfig {
    pub provider: String,
    pub model: String,
    pub api_key: String,
    #[serde(default)]
    pub base_url: Option<String>,
    #[serde(default = "default_stream_true")]
    pub stream: bool,
    #[serde(default)]
    pub max_tokens: Option<u32>,
    #[serde(default)]
    pub thinking_budget_tokens: Option<u32>,
}

fn default_stream_true() -> bool {
    true
}

/// Pure Sans-I/O HTTP request blueprint executed verbatim by any host HTTP client
/// (native async HTTP client in Rust `openma-host`, `fetch()` in Vercel / Cloudflare).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct HttpRequestSpec {
    pub url: String,
    pub method: String,
    pub headers: BTreeMap<String, String>,
    pub body: serde_json::Value,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub enum LlmDelta {
    /// Start-only reasoning/thinking preview signal per CMA `BetaManagedAgentsAgentThinkingPreview`.
    ThinkingStart,
    TextDelta(String),
    ToolInputDelta {
        call_id: String,
        name: String,
        delta: String,
    },
    /// Emitted live during SSE streaming as soon as an individual tool call's arguments
    /// complete — enables zero-canonical-pollution `SpeculativePrefetch` (`INV-S9`).
    ToolCallReady(Action),
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct LlmTurnOutput {
    pub proposal: Proposal,
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub cache_read_input_tokens: u64,
    pub cache_creation_input_tokens: u64,
    pub cost_picodollars: u64,
    pub finish_reason: Option<String>,
    #[serde(default)]
    pub has_thinking: bool,
}

