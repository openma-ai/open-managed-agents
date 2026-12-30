//! Prompt-cache-preserving dynamic tool registry and MCP wire-name binding (Ring 1 Sans-I/O).

use std::collections::BTreeMap;

use crate::pomdp::{
    Action, Belief, ToolHintProfile, classify_action_effect_and_scope, classify_mcp_hints,
};

#[derive(Debug, Clone)]
pub struct DynamicToolSpec {
    pub wire_name: String,
    pub description: String,
    pub parameters: serde_json::Value,
}

#[derive(Debug, Clone)]
struct McpWireBinding {
    server_name: String,
    tool_name: String,
    annotations: Option<ToolHintProfile>,
}

#[derive(Debug, Clone)]
pub struct DynamicToolRegistry {
    #[allow(dead_code)]
    specs: Vec<DynamicToolSpec>,
    mcp_wire_map: BTreeMap<String, McpWireBinding>,
    pub(super) reverse_mcp_wire: BTreeMap<(String, String), String>,
}

impl DynamicToolRegistry {
    pub fn from_belief(belief: &Belief) -> Self {
        let is_outcome_grader = belief
            .projected_context
            .get("outcome_grader_mode")
            .and_then(|v| v.as_bool())
            .unwrap_or(false);

        let mut specs = vec![
            DynamicToolSpec {
                wire_name: "list_dir".to_string(),
                description: "List files and directories inside a sandbox directory (epistemic read)".to_string(),
                parameters: serde_json::json!({
                    "type": "object",
                    "properties": { "path": { "type": "string", "description": "Directory path (defaults to workspace root)" } }
                }),
            },
            DynamicToolSpec {
                wire_name: "read_file".to_string(),
                description: "Read a UTF-8 text file inside the sandbox (epistemic read). Supports optional 1-indexed inclusive start_line/end_line windowing for large files and offloaded tool outputs.".to_string(),
                parameters: serde_json::json!({
                    "type": "object",
                    "properties": {
                        "path": { "type": "string", "description": "File path to read" },
                        "start_line": { "type": "integer", "description": "Optional 1-indexed inclusive start line" },
                        "end_line": { "type": "integer", "description": "Optional 1-indexed inclusive end line" }
                    },
                    "required": ["path"]
                }),
            },
            DynamicToolSpec {
                wire_name: "grep_search".to_string(),
                description: "Search file contents in the sandbox using regex or literal pattern matching (epistemic read; skips .git/node_modules/target).".to_string(),
                parameters: serde_json::json!({
                    "type": "object",
                    "properties": {
                        "pattern": { "type": "string", "description": "Search regex or literal pattern" },
                        "path": { "type": "string", "description": "Optional file or directory to search (defaults to workspace root)" },
                        "glob": { "type": "string", "description": "Optional filename glob filter (e.g. '*.rs', '*.py')" },
                        "case_insensitive": { "type": "boolean", "description": "Case-insensitive match (default false)" },
                        "context_lines": { "type": "integer", "description": "Optional surrounding context lines per match (0-5)" },
                        "max_results": { "type": "integer", "description": "Maximum matching lines to return (default 100)" }
                    },
                    "required": ["pattern"]
                }),
            },
            DynamicToolSpec {
                wire_name: "glob_files".to_string(),
                description: "Find files matching a glob pattern inside the sandbox (epistemic read; e.g. '**/*.py', 'src/*.rs').".to_string(),
                parameters: serde_json::json!({
                    "type": "object",
                    "properties": {
                        "pattern": { "type": "string", "description": "Glob pattern such as '**/*.rs' or '*.json'" },
                        "path": { "type": "string", "description": "Optional base directory (defaults to workspace root)" },
                        "max_results": { "type": "integer", "description": "Maximum matching file paths (default 200)" }
                    },
                    "required": ["pattern"]
                }),
            },
        ];

        if !is_outcome_grader {
            specs.push(DynamicToolSpec {
                wire_name: "edit_file".to_string(),
                description: "Surgically replace exact text inside an existing UTF-8 file. Fails with line numbers if old_string is ambiguous unless replace_all=true.".to_string(),
                parameters: serde_json::json!({
                    "type": "object",
                    "properties": {
                        "path": { "type": "string", "description": "Target file path" },
                        "old_string": { "type": "string", "description": "Exact text to replace (include surrounding lines if needed for uniqueness)" },
                        "new_string": { "type": "string", "description": "Replacement text" },
                        "replace_all": { "type": "boolean", "description": "Replace every occurrence instead of requiring a unique match (default false)" }
                    },
                    "required": ["path", "old_string", "new_string"]
                }),
            });
            specs.push(DynamicToolSpec {
                wire_name: "apply_patch".to_string(),
                description: "Atomically apply a multi-file patch (supports Codex '*** Begin Patch' or standard Unified Diff '---'/'+++'/'@@'). Validates all hunks before writing.".to_string(),
                parameters: serde_json::json!({
                    "type": "object",
                    "properties": {
                        "patch": { "type": "string", "description": "Patch text in '*** Begin Patch' or standard unified diff format" }
                    },
                    "required": ["patch"]
                }),
            });
            specs.push(DynamicToolSpec {
                wire_name: "write_file".to_string(),
                description: "Create or overwrite a UTF-8 text file inside the sandbox (pragmatic mutation)".to_string(),
                parameters: serde_json::json!({
                    "type": "object",
                    "properties": {
                        "path": { "type": "string" },
                        "content": { "type": "string" }
                    },
                    "required": ["path", "content"]
                }),
            });
            specs.push(DynamicToolSpec {
                wire_name: "bash".to_string(),
                description: "Run a shell command inside the sandbox workspace. Oversized outputs are losslessly offloaded to a file whose path is returned for targeted read_file/grep_search inspection.".to_string(),
                parameters: serde_json::json!({
                    "type": "object",
                    "properties": {
                        "command": { "type": "string", "description": "Shell command executed via /bin/sh -lc" },
                        "timeout_ms": { "type": "integer", "description": "Optional timeout in milliseconds" },
                        "cwd": { "type": "string", "description": "Optional working directory inside the sandbox" }
                    },
                    "required": ["command"]
                }),
            });
            if belief
                .projected_context
                .get("enable_ask_user")
                .and_then(|v| v.as_bool())
                .unwrap_or(false)
            {
                specs.push(DynamicToolSpec {
                    wire_name: "ask_user".to_string(),
                    description: "Pause execution and ask the human user a clarifying question (opt-in interactive tool; parks the session until the user replies).".to_string(),
                    parameters: serde_json::json!({
                        "type": "object",
                        "properties": {
                            "question": { "type": "string", "description": "Concise question for the user" },
                            "options": {
                                "type": "array",
                                "items": { "type": "string" },
                                "description": "Optional suggested answer choices"
                            },
                            "allow_freeform": {
                                "type": "boolean",
                                "description": "Whether free-form text replies are allowed (default true)"
                            }
                        },
                        "required": ["question"]
                    }),
                });
            }
        }

        if let Some(grader_tools) = belief
            .projected_context
            .get("grader_tools")
            .and_then(|v| v.as_array())
        {
            for tool in grader_tools {
                let Some(wire_name) = tool
                    .get("name")
                    .and_then(|v| v.as_str())
                    .filter(|s| !s.is_empty())
                else {
                    continue;
                };
                let description = tool
                    .get("description")
                    .and_then(|v| v.as_str())
                    .unwrap_or("Read-only outcome evaluation tool")
                    .to_string();
                let parameters = tool
                    .get("input_schema")
                    .cloned()
                    .unwrap_or_else(|| serde_json::json!({ "type": "object", "properties": {} }));
                specs.push(DynamicToolSpec {
                    wire_name: wire_name.to_string(),
                    description,
                    parameters,
                });
            }
        }

        let mut mcp_wire_map: BTreeMap<String, McpWireBinding> = BTreeMap::new();
        let mut reverse_mcp_wire: BTreeMap<(String, String), String> = BTreeMap::new();

        if belief
            .projected_context
            .get("memory_store_id")
            .and_then(|v| v.as_str())
            .is_some_and(|s| !s.is_empty())
        {
            specs.push(DynamicToolSpec {
                wire_name: "memory_list".to_string(),
                description: "List persistent memory paths and versions in the session's strong-consistent memory store (epistemic read).".to_string(),
                parameters: serde_json::json!({ "type": "object", "properties": {} }),
            });
            specs.push(DynamicToolSpec {
                wire_name: "memory_read".to_string(),
                description: "Read the latest versioned content of a path from the session's memory store (epistemic read).".to_string(),
                parameters: serde_json::json!({
                    "type": "object",
                    "properties": { "path": { "type": "string" } },
                    "required": ["path"]
                }),
            });
            specs.push(DynamicToolSpec {
                wire_name: "memory_write".to_string(),
                description: "Write a new audited version to the session's memory store using optimistic CAS `expected_version`.".to_string(),
                parameters: serde_json::json!({
                    "type": "object",
                    "properties": {
                        "path": { "type": "string" },
                        "content": { "type": "string" },
                        "expected_version": { "type": "integer" }
                    },
                    "required": ["path", "content"]
                }),
            });
        }

        if let Some(delegation_tools) = belief
            .projected_context
            .get("delegation_tools")
            .and_then(|v| v.as_array())
        {
            for tool in delegation_tools {
                let Some(wire_name) = tool
                    .get("name")
                    .and_then(|v| v.as_str())
                    .filter(|s| !s.is_empty())
                else {
                    continue;
                };
                let description = tool
                    .get("description")
                    .and_then(|v| v.as_str())
                    .unwrap_or("Delegate a focused sub-task to a child sub-agent thread.")
                    .to_string();
                let parameters = tool
                    .get("input_schema")
                    .cloned()
                    .unwrap_or_else(|| serde_json::json!({ "type": "object", "properties": { "task": { "type": "string" } }, "required": ["task"] }));
                specs.push(DynamicToolSpec {
                    wire_name: wire_name.to_string(),
                    description,
                    parameters,
                });
            }
        }

        if let Some(catalog) = belief.projected_context.get("mcp_catalog") {
            specs.push(DynamicToolSpec {
                wire_name: "tool_search".to_string(),
                description: "Search the session's compact MCP tool directory and progressively unlock full tool schemas on demand (append-only for Prompt Cache stability).".to_string(),
                parameters: serde_json::json!({
                    "type": "object",
                    "properties": {
                        "query": { "type": "string", "description": "Keyword, server name, or tool name to search" },
                        "limit": { "type": "integer", "description": "Maximum number of tools to unlock (default 5)" }
                    },
                    "required": ["query"]
                }),
            });
            specs.push(DynamicToolSpec {
                wire_name: "mcp_call".to_string(),
                description: "Invoke an external MCP server tool asynchronously via the durable EventLog.".to_string(),
                parameters: serde_json::json!({
                    "type": "object",
                    "properties": {
                        "server_name": { "type": "string" },
                        "tool_name": { "type": "string" },
                        "arguments": { "type": "object" }
                    },
                    "required": ["server_name", "tool_name"]
                }),
            });

            if let Some(unlocked) = catalog.get("unlocked_tools").and_then(|v| v.as_array()) {
                for entry in unlocked {
                    let Some(server_name) = entry.get("server_name").and_then(|v| v.as_str())
                    else {
                        continue;
                    };
                    let Some(tool_obj) = entry.get("tool") else {
                        continue;
                    };
                    let Some(tool_name) = tool_obj.get("name").and_then(|v| v.as_str()) else {
                        continue;
                    };
                    let wire_name = make_mcp_wire_tool_name(server_name, tool_name);
                    if mcp_wire_map.contains_key(&wire_name) {
                        continue;
                    }
                    let description = tool_obj
                        .get("description")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .to_string();
                    let input_schema = tool_obj
                        .get("input_schema")
                        .or_else(|| tool_obj.get("inputSchema"))
                        .cloned()
                        .unwrap_or_else(|| {
                            serde_json::json!({ "type": "object", "properties": {} })
                        });
                    let mut annotations = tool_obj
                        .get("annotations")
                        .and_then(|v| serde_json::from_value::<ToolHintProfile>(v.clone()).ok());
                    if annotations.is_none()
                        && tool_obj
                            .get("read_only")
                            .and_then(|v| v.as_bool())
                            .unwrap_or(false)
                    {
                        annotations = Some(ToolHintProfile {
                            read_only_hint: Some(true),
                            ..ToolHintProfile::default()
                        });
                    }
                    mcp_wire_map.insert(
                        wire_name.clone(),
                        McpWireBinding {
                            server_name: server_name.to_string(),
                            tool_name: tool_name.to_string(),
                            annotations,
                        },
                    );
                    reverse_mcp_wire.insert(
                        (server_name.to_string(), tool_name.to_string()),
                        wire_name.clone(),
                    );
                    specs.push(DynamicToolSpec {
                        wire_name,
                        description: format!("[MCP {server_name}::{tool_name}] {description}"),
                        parameters: input_schema,
                    });
                }
            }
        }

        Self {
            specs,
            mcp_wire_map,
            reverse_mcp_wire,
        }
    }

    pub fn resolve_wire_action(
        &self,
        id: String,
        wire_name: &str,
        params: serde_json::Value,
    ) -> Action {
        if let Some(binding) = self.mcp_wire_map.get(wire_name) {
            let (effect_class, _scope) =
                classify_mcp_hints(&binding.server_name, binding.annotations.as_ref(), true);
            let mut mcp_params = serde_json::json!({
                "server_name": binding.server_name,
                "tool_name": binding.tool_name,
                "arguments": params,
            });
            if let Some(ann) = &binding.annotations
                && let Ok(ann_v) = serde_json::to_value(ann)
            {
                mcp_params["annotations"] = ann_v;
            }
            return Action {
                id,
                kind: "mcp_call".to_string(),
                effect_class,
                estimated_cost_picodollars: 500,
                params: mcp_params,
            };
        }
        Action {
            id,
            effect_class: classify_action_effect_and_scope(wire_name, &params, true).0,
            kind: wire_name.to_string(),
            estimated_cost_picodollars: 500,
            params,
        }
    }

    #[cfg(feature = "llm-openai")]
    pub fn to_openai_tools(&self) -> serde_json::Value {
        serde_json::Value::Array(
            self.specs
                .iter()
                .map(|s| {
                    serde_json::json!({
                        "type": "function",
                        "function": {
                            "name": s.wire_name,
                            "description": s.description,
                            "parameters": s.parameters
                        }
                    })
                })
                .collect(),
        )
    }

    #[cfg(feature = "llm-openai")]
    pub fn to_openai_responses_tools(&self) -> serde_json::Value {
        serde_json::Value::Array(
            self.specs
                .iter()
                .map(|s| {
                    serde_json::json!({
                        "type": "function",
                        "name": s.wire_name,
                        "description": s.description,
                        "parameters": s.parameters
                    })
                })
                .collect(),
        )
    }

    /// Emits Anthropic tool definitions with `cache_control: {"type": "ephemeral"}` pinned
    /// to the final tool declaration so the entire static + unlocked tool prefix caches cleanly.
    #[cfg(feature = "llm-anthropic")]
    pub fn to_anthropic_tools(&self) -> serde_json::Value {
        let len = self.specs.len();
        serde_json::Value::Array(
            self.specs
                .iter()
                .enumerate()
                .map(|(idx, s)| {
                    let mut obj = serde_json::json!({
                        "name": s.wire_name,
                        "description": s.description,
                        "input_schema": s.parameters
                    });
                    if idx + 1 == len {
                        obj["cache_control"] = serde_json::json!({ "type": "ephemeral" });
                    }
                    obj
                })
                .collect(),
        )
    }

    #[cfg(feature = "llm-gemini")]
    pub fn to_gemini_tools(&self) -> serde_json::Value {
        let decls: Vec<serde_json::Value> = self
            .specs
            .iter()
            .map(|s| {
                serde_json::json!({
                    "name": s.wire_name,
                    "description": s.description,
                    "parameters": normalize_schema_for_gemini(&s.parameters)
                })
            })
            .collect();
        serde_json::json!([{ "function_declarations": decls }])
    }
}


fn sanitize_tool_ident(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    for ch in raw.chars() {
        if ch.is_ascii_alphanumeric() || ch == '_' || ch == '-' {
            out.push(ch);
        } else {
            out.push('_');
        }
    }
    if out.is_empty() {
        "tool".to_string()
    } else {
        out
    }
}

/// Deterministically maps `(server_name, tool_name)` to a provider-safe wire name
/// matching `[a-zA-Z0-9_-]{1,64}` (`mcp__{server}__{tool}`).
pub fn make_mcp_wire_tool_name(server_name: &str, tool_name: &str) -> String {
    let candidate = format!(
        "mcp__{}__{}",
        sanitize_tool_ident(server_name),
        sanitize_tool_ident(tool_name)
    );
    if candidate.len() <= 64 {
        return candidate;
    }
    let mut h: u32 = 0x811c_9dc5;
    for b in format!("{server_name}::{tool_name}").bytes() {
        h ^= b as u32;
        h = h.wrapping_mul(0x0100_0193);
    }
    let prefix: String = candidate.chars().take(55).collect();
    format!("{prefix}_{h:08x}")
}

#[cfg(feature = "llm-gemini")]
pub(super) fn normalize_schema_for_gemini(val: &serde_json::Value) -> serde_json::Value {
    match val {
        serde_json::Value::Object(map) => {
            let mut out = serde_json::Map::new();
            for (k, v) in map {
                if k == "type"
                    && let Some(ts) = v.as_str()
                {
                    out.insert(k.clone(), serde_json::Value::String(ts.to_ascii_uppercase()));
                } else {
                    out.insert(k.clone(), normalize_schema_for_gemini(v));
                }
            }
            serde_json::Value::Object(out)
        }
        serde_json::Value::Array(arr) => {
            serde_json::Value::Array(arr.iter().map(normalize_schema_for_gemini).collect())
        }
        other => other.clone(),
    }
}

