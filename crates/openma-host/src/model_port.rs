//! `pi`-style `(provider, model)` ModelPort for OpenMA v2 Host.
//!
//! Supports:
//! - `local-demo` (zero API keys): deterministic multi-step POMDP ReAct policy exercising real
//!   `list_dir`, `write_file`, `bash`, and `read_file` inside the Local Environment Bond.
//! - `anthropic`: live Anthropic Messages API (`ANTHROPIC_API_KEY`, optional `ANTHROPIC_BASE_URL`).
//! - `openai`: live OpenAI-compatible Chat Completions API (`OPENAI_API_KEY`, optional `OPENAI_BASE_URL`).

use async_trait::async_trait;
use openma_core::bonds::ModelDescriptor;
use openma_core::pomdp::{Action, ActionEffectClass, Belief, Proposal};

#[derive(Debug, Clone)]
pub struct ModelTurnOutput {
    pub proposal: Proposal,
    pub input_tokens: u64,
    pub output_tokens: u64,
}

#[async_trait]
pub trait ModelPort: Send + Sync {
    async fn select_next(
        &self,
        descriptor: &ModelDescriptor,
        belief: &Belief,
        step_index: usize,
    ) -> Result<ModelTurnOutput, String>;
}

pub struct DefaultModelPort {
    http: reqwest::Client,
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
                }
            }
        ])
    }

    fn classify_tool(name: &str) -> ActionEffectClass {
        match name {
            "list_dir" | "read_file" | "tool_search" => ActionEffectClass::Epistemic,
            _ => ActionEffectClass::Pragmatic,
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
        }
    }

    async fn run_openai(
        &self,
        model: &str,
        belief: &Belief,
        step_index: usize,
    ) -> Result<ModelTurnOutput, String> {
        let api_key = std::env::var("OPENAI_API_KEY")
            .map_err(|_| "OPENAI_API_KEY environment variable is required for provider=openai".to_string())?;
        let base_url = std::env::var("OPENAI_BASE_URL")
            .unwrap_or_else(|_| "https://api.openai.com/v1".to_string());
        let endpoint = format!("{}/chat/completions", base_url.trim_end_matches('/'));

        let history_json = serde_json::to_string_pretty(&belief.projected_context)
            .unwrap_or_else(|_| "{}".to_string());
        let body = serde_json::json!({
            "model": model,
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
        let json: serde_json::Value = resp
            .json()
            .await
            .map_err(|e| format!("openai invalid JSON: {e}"))?;
        let msg = &json["choices"][0]["message"];
        let input_tokens = json["usage"]["prompt_tokens"].as_u64().unwrap_or(0);
        let output_tokens = json["usage"]["completion_tokens"].as_u64().unwrap_or(0);

        if let Some(tc) = msg["tool_calls"].as_array().and_then(|arr| arr.first()) {
            let id = tc["id"]
                .as_str()
                .map(str::to_string)
                .unwrap_or_else(|| format!("call_oai_{}", step_index + 1));
            let name = tc["function"]["name"]
                .as_str()
                .unwrap_or("list_dir")
                .to_string();
            let raw_args = tc["function"]["arguments"].as_str().unwrap_or("{}");
            let params = serde_json::from_str(raw_args).unwrap_or(serde_json::json!({}));
            return Ok(ModelTurnOutput {
                proposal: Proposal::InvokeAction(Action {
                    id,
                    effect_class: Self::classify_tool(&name),
                    kind: name,
                    estimated_cost_picodollars: 500,
                    params,
                }),
                input_tokens,
                output_tokens,
            });
        }

        let text = msg["content"].as_str().unwrap_or("").to_string();
        Ok(ModelTurnOutput {
            proposal: Proposal::Terminate {
                output: serde_json::json!({ "text": text }),
            },
            input_tokens,
            output_tokens,
        })
    }

    async fn run_anthropic(
        &self,
        model: &str,
        belief: &Belief,
        step_index: usize,
    ) -> Result<ModelTurnOutput, String> {
        let api_key = std::env::var("ANTHROPIC_API_KEY").map_err(|_| {
            "ANTHROPIC_API_KEY environment variable is required for provider=anthropic".to_string()
        })?;
        let base_url = std::env::var("ANTHROPIC_BASE_URL")
            .unwrap_or_else(|_| "https://api.anthropic.com".to_string());
        let endpoint = format!("{}/v1/messages", base_url.trim_end_matches('/'));

        let history_json = serde_json::to_string_pretty(&belief.projected_context)
            .unwrap_or_else(|_| "{}".to_string());
        let body = serde_json::json!({
            "model": model,
            "max_tokens": 1024,
            "system": "You are running inside the OpenMA v2 Shielded POMDP Harness. Use the provided sandbox tools to accomplish the user request, then reply concisely.",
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
        let json: serde_json::Value = resp
            .json()
            .await
            .map_err(|e| format!("anthropic invalid JSON: {e}"))?;
        let input_tokens = json["usage"]["input_tokens"].as_u64().unwrap_or(0);
        let output_tokens = json["usage"]["output_tokens"].as_u64().unwrap_or(0);

        if let Some(blocks) = json["content"].as_array() {
            for b in blocks {
                if b["type"].as_str() == Some("tool_use") {
                    let id = b["id"]
                        .as_str()
                        .map(str::to_string)
                        .unwrap_or_else(|| format!("call_ant_{}", step_index + 1));
                    let name = b["name"].as_str().unwrap_or("list_dir").to_string();
                    let params = b["input"].clone();
                    return Ok(ModelTurnOutput {
                        proposal: Proposal::InvokeAction(Action {
                            id,
                            effect_class: Self::classify_tool(&name),
                            kind: name,
                            estimated_cost_picodollars: 500,
                            params,
                        }),
                        input_tokens,
                        output_tokens,
                    });
                }
            }
            let text = blocks
                .iter()
                .filter_map(|b| b["text"].as_str())
                .collect::<Vec<_>>()
                .join("\n");
            return Ok(ModelTurnOutput {
                proposal: Proposal::Terminate {
                    output: serde_json::json!({ "text": text }),
                },
                input_tokens,
                output_tokens,
            });
        }

        Ok(ModelTurnOutput {
            proposal: Proposal::Terminate {
                output: serde_json::json!({ "text": "" }),
            },
            input_tokens,
            output_tokens,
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
        match descriptor.provider.as_str() {
            "local-demo" | "local-scripted" => Ok(self.run_local_demo(belief, step_index)),
            "openai" | "openai-compat" => self.run_openai(&descriptor.model, belief, step_index).await,
            "anthropic" => self.run_anthropic(&descriptor.model, belief, step_index).await,
            other => Err(format!(
                "unsupported provider `{other}`; expected local-demo, anthropic, or openai"
            )),
        }
    }
}
