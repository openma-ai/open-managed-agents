//! Deterministic, runtime-agnostic safe `code_mode` script DSL.
//!
//! Runs identically on native Rust hosts, Cloudflare Workers (`wasm32`), and Vercel
//! Functions with zero embedded JS/V8 engine, zero subprocesses, and zero wall-clock or
//! RNG nondeterminism so EventLog replay is bit-for-bit reproducible across runtimes.
//!
//! Syntax:
//! ```text
//! // Comments start with // or #
//! let repo = call("mcp::github::get_repo", {"name": "open-managed-agents"})
//! let summary = call("custom::summarize", {"title": "$repo.full_name", "stars": "$repo.stars"})
//! return {"repo": "$repo.full_name", "summary": "$summary.text"}
//! ```

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use thiserror::Error;

#[derive(Debug, Clone, PartialEq, Eq, Error)]
pub enum ScriptError {
    #[error("parse error on line {line}: {message}")]
    Parse { line: usize, message: String },
    #[error("unresolved reference `${path}`")]
    UnresolvedRef { path: String },
    #[error("empty script: must contain at least one `return` expression")]
    MissingReturn,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub enum StepCallChannel {
    Mcp { server: String, tool: String },
    Custom { tool: String },
    CodeStep { target: String },
}

impl StepCallChannel {
    pub fn parse(target: &str) -> Self {
        if let Some(rest) = target.strip_prefix("mcp::") {
            if let Some((server, tool)) = rest.split_once("::") {
                return Self::Mcp {
                    server: server.to_string(),
                    tool: tool.to_string(),
                };
            }
        }
        if let Some(tool) = target.strip_prefix("custom::") {
            return Self::Custom {
                tool: tool.to_string(),
            };
        }
        Self::CodeStep {
            target: target.to_string(),
        }
    }

    pub fn dispatch_event_type(&self) -> &'static str {
        match self {
            Self::Mcp { .. } => "agent.mcp_tool_use",
            Self::Custom { .. } => "agent.custom_tool_use",
            Self::CodeStep { .. } => "agent.code_step_use",
        }
    }

    pub fn result_event_type(&self) -> &'static str {
        match self {
            Self::Mcp { .. } => "user.mcp_tool_result",
            Self::Custom { .. } => "user.custom_tool_result",
            Self::CodeStep { .. } => "user.code_step_result",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CallStep {
    pub step_index: usize,
    pub bind_var: String,
    pub target: String,
    pub channel: StepCallChannel,
    pub args_template: serde_json::Value,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CodeModeScript {
    pub steps: Vec<CallStep>,
    pub return_template: serde_json::Value,
}

impl CodeModeScript {
    pub fn deterministic_call_id(run_id: &str, step_index: usize) -> String {
        format!("code:{run_id}:step:{step_index}")
    }
}

/// Parses a deterministic `code_mode` script into a pure AST.
pub fn parse_code_mode_script(source: &str) -> Result<CodeModeScript, ScriptError> {
    let mut steps = Vec::new();
    let mut return_template: Option<serde_json::Value> = None;

    for (idx, raw_line) in source.lines().enumerate() {
        let line_no = idx + 1;
        let line = raw_line.trim();
        if line.is_empty() || line.starts_with("//") || line.starts_with('#') {
            continue;
        }
        if let Some(rest) = line.strip_prefix("let ") {
            if return_template.is_some() {
                return Err(ScriptError::Parse {
                    line: line_no,
                    message: "statements after `return` are not allowed".to_string(),
                });
            }
            let (var_part, rhs_part) = rest.split_once('=').ok_or_else(|| ScriptError::Parse {
                line: line_no,
                message: "expected `let <ident> = call(\"target\", {...})`".to_string(),
            })?;
            let bind_var = var_part.trim().to_string();
            if bind_var.is_empty()
                || !bind_var
                    .chars()
                    .all(|c| c.is_ascii_alphanumeric() || c == '_')
            {
                return Err(ScriptError::Parse {
                    line: line_no,
                    message: format!("invalid identifier `{bind_var}`"),
                });
            }
            let rhs = rhs_part.trim();
            let inner = rhs
                .strip_prefix("call(")
                .and_then(|s| s.strip_suffix(')'))
                .ok_or_else(|| ScriptError::Parse {
                    line: line_no,
                    message: "RHS must be `call(\"target\", <json>)`".to_string(),
                })?;

            let (target, args_template) = parse_call_args(inner, line_no)?;
            let step_index = steps.len() + 1;
            let channel = StepCallChannel::parse(&target);
            steps.push(CallStep {
                step_index,
                bind_var,
                target,
                channel,
                args_template,
            });
        } else if let Some(rest) = line.strip_prefix("return ") {
            let val: serde_json::Value =
                serde_json::from_str(rest.trim()).map_err(|e| ScriptError::Parse {
                    line: line_no,
                    message: format!("invalid JSON in return expression: {e}"),
                })?;
            return_template = Some(val);
        } else {
            return Err(ScriptError::Parse {
                line: line_no,
                message: format!("unexpected statement `{line}`"),
            });
        }
    }

    let return_template = return_template.ok_or(ScriptError::MissingReturn)?;
    Ok(CodeModeScript {
        steps,
        return_template,
    })
}

fn parse_call_args(inner: &str, line: usize) -> Result<(String, serde_json::Value), ScriptError> {
    let trimmed = inner.trim();
    if !trimmed.starts_with('"') {
        return Err(ScriptError::Parse {
            line,
            message: "first argument to call() must be a quoted target string".to_string(),
        });
    }
    let bytes = trimmed.as_bytes();
    let mut end_quote = None;
    let mut i = 1;
    while i < bytes.len() {
        if bytes[i] == b'\\' {
            i += 2;
            continue;
        }
        if bytes[i] == b'"' {
            end_quote = Some(i);
            break;
        }
        i += 1;
    }
    let end_quote = end_quote.ok_or_else(|| ScriptError::Parse {
        line,
        message: "unterminated target string".to_string(),
    })?;
    let target: String = serde_json::from_str(&trimmed[..=end_quote]).map_err(|e| {
        ScriptError::Parse {
            line,
            message: format!("invalid target string: {e}"),
        }
    })?;
    let after = trimmed[end_quote + 1..].trim();
    let args_json = if after.is_empty() {
        serde_json::json!({})
    } else {
        let rest = after.strip_prefix(',').ok_or_else(|| ScriptError::Parse {
            line,
            message: "expected `,` after target string".to_string(),
        })?;
        serde_json::from_str(rest.trim()).map_err(|e| ScriptError::Parse {
            line,
            message: format!("invalid JSON args: {e}"),
        })?
    };
    Ok((target, args_json))
}

/// Deterministically resolves `$var` and `$var.field.nested` references inside a JSON template.
pub fn resolve_template(
    template: &serde_json::Value,
    env: &BTreeMap<String, serde_json::Value>,
) -> Result<serde_json::Value, ScriptError> {
    match template {
        serde_json::Value::String(s) => {
            if let Some(path) = s.strip_prefix('$') {
                resolve_path(path, env)
            } else {
                Ok(serde_json::Value::String(s.clone()))
            }
        }
        serde_json::Value::Array(items) => {
            let mut out = Vec::with_capacity(items.len());
            for item in items {
                out.push(resolve_template(item, env)?);
            }
            Ok(serde_json::Value::Array(out))
        }
        serde_json::Value::Object(map) => {
            let mut out = serde_json::Map::new();
            for (k, v) in map {
                out.insert(k.clone(), resolve_template(v, env)?);
            }
            Ok(serde_json::Value::Object(out))
        }
        primitive => Ok(primitive.clone()),
    }
}

fn resolve_path(
    path: &str,
    env: &BTreeMap<String, serde_json::Value>,
) -> Result<serde_json::Value, ScriptError> {
    let mut parts = path.split('.');
    let root = parts.next().ok_or_else(|| ScriptError::UnresolvedRef {
        path: path.to_string(),
    })?;
    let mut current = env.get(root).ok_or_else(|| ScriptError::UnresolvedRef {
        path: path.to_string(),
    })?;
    for seg in parts {
        current = current.get(seg).ok_or_else(|| ScriptError::UnresolvedRef {
            path: path.to_string(),
        })?;
    }
    Ok(current.clone())
}
