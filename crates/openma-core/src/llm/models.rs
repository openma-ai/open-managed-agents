//! Pure Ring 1 CMA Model Catalog (`/v1/models` & `/v1/models/:model_id`).
//!
//! Strictly Sans-I/O and honors compile-time LLM provider feature gates (`llm-anthropic`,
//! `llm-openai`, `llm-gemini`) as well as `OPENMA_PRESET_MODEL` compile-time presets.

use serde::{Deserialize, Serialize};

use super::{LlmWireProvider, compile_time_llm_preset};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ModelCardRecord {
    pub id: String,
    #[serde(rename = "type")]
    pub object_type: String,
    pub display_name: String,
    pub provider: String,
    pub created_at: String,
    pub lifecycle: String,
    pub max_input_tokens: u64,
    pub max_tokens: u64,
    pub deprecated_at: Option<String>,
    pub retires_at: Option<String>,
    pub allowed_fallback_models: Option<Vec<String>>,
    pub capabilities: serde_json::Value,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ModelListPage {
    pub data: Vec<ModelCardRecord>,
    pub first_id: Option<String>,
    pub last_id: Option<String>,
    pub has_more: bool,
}

fn default_capabilities(supports_thinking: bool, supports_vision: bool) -> serde_json::Value {
    serde_json::json!({
        "batch": { "supported": true },
        "citations": { "supported": false },
        "code_execution": { "supported": true },
        "compaction": { "summarize": { "supported": true }, "supported": true },
        "context_management": {
            "clear_thinking_20251015": { "supported": supports_thinking },
            "clear_tool_uses_20250919": { "supported": true },
            "compact_20260112": { "supported": true },
            "supported": true
        },
        "effort": {
            "high": { "supported": supports_thinking },
            "low": { "supported": true },
            "max": { "supported": supports_thinking },
            "medium": { "supported": true },
            "supported": true,
            "xhigh": null
        },
        "image_input": { "supported": supports_vision },
        "pdf_input": { "supported": supports_vision },
        "server_tools": {
            "code_execution": { "supported": true },
            "supported": true,
            "web_search": { "supported": true }
        },
        "structured_outputs": { "supported": true },
        "thinking": {
            "supported": supports_thinking,
            "types": {
                "adaptive": { "supported": supports_thinking },
                "between_tools": { "supported": supports_thinking },
                "disabled": { "supported": true },
                "enabled": { "supported": supports_thinking }
            }
        }
    })
}

#[allow(clippy::too_many_arguments)]
fn make_card(
    id: &str,
    display_name: &str,
    provider: &str,
    created_at: &str,
    max_input_tokens: u64,
    max_tokens: u64,
    supports_thinking: bool,
    supports_vision: bool,
) -> ModelCardRecord {
    ModelCardRecord {
        id: id.to_string(),
        object_type: "model".to_string(),
        display_name: display_name.to_string(),
        provider: provider.to_string(),
        created_at: created_at.to_string(),
        lifecycle: "active".to_string(),
        max_input_tokens,
        max_tokens,
        deprecated_at: None,
        retires_at: None,
        allowed_fallback_models: None,
        capabilities: default_capabilities(supports_thinking, supports_vision),
    }
}

/// Returns all models supported by the compiled LLM provider feature set (`llm-*`).
pub fn list_compiled_models() -> Vec<ModelCardRecord> {
    #[allow(unused_mut)]
    let mut out = Vec::new();

    if LlmWireProvider::Anthropic.is_compiled() {
        out.push(make_card(
            "claude-opus-4-6",
            "Claude Opus 4.6",
            "anthropic",
            "2026-02-01T00:00:00Z",
            1_000_000,
            128_000,
            true,
            true,
        ));
        out.push(make_card(
            "claude-sonnet-4-6",
            "Claude Sonnet 4.6",
            "anthropic",
            "2026-02-01T00:00:00Z",
            1_000_000,
            64_000,
            true,
            true,
        ));
        out.push(make_card(
            "claude-haiku-4-5",
            "Claude Haiku 4.5",
            "anthropic",
            "2025-10-01T00:00:00Z",
            200_000,
            64_000,
            true,
            true,
        ));
    }

    if LlmWireProvider::OpenAi.is_compiled() {
        out.push(make_card(
            "gpt-5.4",
            "GPT-5.4",
            "openai",
            "2026-03-01T00:00:00Z",
            400_000,
            128_000,
            true,
            true,
        ));
        out.push(make_card(
            "gpt-5.4-mini",
            "GPT-5.4 Mini",
            "openai",
            "2026-03-01T00:00:00Z",
            400_000,
            64_000,
            true,
            true,
        ));
        out.push(make_card(
            "MiniMax-M4",
            "MiniMax M4",
            "openai-compat",
            "2026-03-15T00:00:00Z",
            256_000,
            64_000,
            true,
            false,
        ));
    }

    if LlmWireProvider::Gemini.is_compiled() {
        out.push(make_card(
            "gemini-2.5-pro",
            "Gemini 2.5 Pro",
            "gemini",
            "2025-06-01T00:00:00Z",
            1_000_000,
            65_536,
            true,
            true,
        ));
        out.push(make_card(
            "gemini-2.5-flash",
            "Gemini 2.5 Flash",
            "gemini",
            "2025-06-01T00:00:00Z",
            1_000_000,
            65_536,
            true,
            true,
        ));
    }

    let preset = compile_time_llm_preset();
    if let Some(preset_model) = preset.model
        && !out.iter().any(|m| m.id == preset_model)
    {
        out.insert(
            0,
            make_card(
                preset_model,
                preset_model,
                preset.provider.unwrap_or("custom"),
                "2026-01-01T00:00:00Z",
                200_000,
                64_000,
                true,
                true,
            ),
        );
    }

    out
}

/// Paginates and filters compiled models for `GET /v1/models`.
pub fn query_compiled_models(
    after_id: Option<&str>,
    before_id: Option<&str>,
    limit: Option<usize>,
    lifecycle_filter: Option<&[String]>,
) -> ModelListPage {
    let mut items: Vec<ModelCardRecord> = list_compiled_models()
        .into_iter()
        .filter(|m| match lifecycle_filter {
            Some(list) if !list.is_empty() => list.iter().any(|l| l == &m.lifecycle),
            _ => true,
        })
        .collect();

    if let Some(after) = after_id
        && let Some(pos) = items.iter().position(|m| m.id == after)
    {
        items = items.into_iter().skip(pos + 1).collect();
    }
    if let Some(before) = before_id
        && let Some(pos) = items.iter().position(|m| m.id == before)
    {
        items.truncate(pos);
    }

    let cap = limit.unwrap_or(100).clamp(1, 1000);
    let has_more = items.len() > cap;
    if has_more {
        items.truncate(cap);
    }
    let first_id = items.first().map(|m| m.id.clone());
    let last_id = items.last().map(|m| m.id.clone());
    ModelListPage {
        data: items,
        first_id,
        last_id,
        has_more,
    }
}

pub fn get_compiled_model(model_id: &str) -> Option<ModelCardRecord> {
    list_compiled_models()
        .into_iter()
        .find(|m| m.id == model_id)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn model_catalog_lists_filters_and_paginates() {
        let all = list_compiled_models();
        assert!(!all.is_empty());
        let first = &all[0];
        let found = get_compiled_model(&first.id).expect("must find first model");
        assert_eq!(found.object_type, "model");
        assert_eq!(found.lifecycle, "active");

        let page1 = query_compiled_models(None, None, Some(1), None);
        assert_eq!(page1.data.len(), 1);
        assert_eq!(page1.first_id.as_deref(), Some(first.id.as_str()));
        assert_eq!(page1.has_more, all.len() > 1);
        if all.len() > 1 {
            let page2 = query_compiled_models(page1.last_id.as_deref(), None, Some(10), None);
            assert_eq!(page2.data[0].id, all[1].id);
        }
    }
}
