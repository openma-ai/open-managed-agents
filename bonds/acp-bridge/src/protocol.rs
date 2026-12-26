//! Pure Sans-I/O ACP v1 (`agent-client-protocol` 2.0) wire mapping & JSON-RPC 2.0 framing.
//!
//! Zero network/filesystem/process I/O: maps OpenMA v2 EventLog records and resources
//! deterministically to and from standard ACP JSON-RPC 2.0 messages understood by Martty,
//! Zed, T3 Code, JetBrains, and `@agentclientprotocol/sdk`.

use openma_core::protocol::{SessionEventRecord, SessionRecord};
use serde_json::{Value, json};

pub const ACP_PROTOCOL_VERSION: u64 = 1;

/// Standard JSON-RPC 2.0 error codes + ACP auth error code.
pub const ERR_PARSE: i64 = -32700;
pub const ERR_INVALID_REQUEST: i64 = -32600;
pub const ERR_METHOD_NOT_FOUND: i64 = -32601;
pub const ERR_INVALID_PARAMS: i64 = -32602;
pub const ERR_INTERNAL: i64 = -32603;
pub const ERR_AUTH_REQUIRED: i64 = -32000;

/// Negotiated ACP client capabilities captured during `initialize`.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ClientCapabilitiesState {
    pub fs_read_text_file: bool,
    pub fs_write_text_file: bool,
    pub terminal: bool,
}

impl ClientCapabilitiesState {
    pub fn from_initialize_params(params: &Value) -> Self {
        let caps = params
            .get("clientCapabilities")
            .or_else(|| params.get("client_capabilities"))
            .unwrap_or(&Value::Null);
        let fs = caps.get("fs").unwrap_or(&Value::Null);
        let read = fs
            .get("readTextFile")
            .or_else(|| fs.get("read_text_file"))
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let write = fs
            .get("writeTextFile")
            .or_else(|| fs.get("write_text_file"))
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let terminal = caps
            .get("terminal")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        Self {
            fs_read_text_file: read,
            fs_write_text_file: write,
            terminal,
        }
    }
}

/// Builds a JSON-RPC 2.0 success response frame.
pub fn jsonrpc_result(id: Value, result: Value) -> Value {
    json!({
        "jsonrpc": "2.0",
        "id": id,
        "result": result,
    })
}

/// Builds a JSON-RPC 2.0 error response frame.
pub fn jsonrpc_error(id: Value, code: i64, message: impl Into<String>, data: Option<Value>) -> Value {
    let mut err = serde_json::Map::new();
    err.insert("code".to_string(), json!(code));
    err.insert("message".to_string(), json!(message.into()));
    if let Some(d) = data {
        err.insert("data".to_string(), d);
    }
    json!({
        "jsonrpc": "2.0",
        "id": id,
        "error": Value::Object(err),
    })
}

/// Builds a JSON-RPC 2.0 notification frame (no `id`).
pub fn jsonrpc_notification(method: &str, params: Value) -> Value {
    json!({
        "jsonrpc": "2.0",
        "method": method,
        "params": params,
    })
}

/// Builds a JSON-RPC 2.0 outbound request frame (Agent -> Client).
pub fn jsonrpc_request(id: Value, method: &str, params: Value) -> Value {
    json!({
        "jsonrpc": "2.0",
        "id": id,
        "method": method,
        "params": params,
    })
}

/// Standard ACP `initialize` response declaring OpenMA v2 capabilities.
pub fn build_initialize_result(
    agent_name: &str,
    agent_title: &str,
    agent_version: &str,
    requested_version: Option<u64>,
) -> Value {
    // Negotiate protocol version 1 (ACP v1, used by agent-client-protocol 2.0 / Martty / Zed).
    let version = match requested_version {
        Some(v) if v >= ACP_PROTOCOL_VERSION => ACP_PROTOCOL_VERSION,
        Some(v) if v > 0 => v,
        _ => ACP_PROTOCOL_VERSION,
    };
    json!({
        "protocolVersion": version,
        "agentInfo": {
            "name": agent_name,
            "title": agent_title,
            "version": agent_version,
        },
        "agentCapabilities": {
            "loadSession": true,
            "promptCapabilities": {
                "image": false,
                "audio": false,
                "embeddedContext": true,
            },
            "mcpCapabilities": {
                "http": true,
                "sse": true,
            },
            "sessionCapabilities": {
                "list": {},
                "resume": {},
            }
        },
        "authMethods": [],
    })
}

/// Formats an epoch millisecond timestamp as RFC 3339 UTC (`YYYY-MM-DDTHH:MM:SSZ`)
/// without external date crates (Howard Hinnant civil-from-days algorithm).
pub fn format_rfc3339_utc(ms: i64) -> String {
    let total_secs = ms.div_euclid(1_000);
    let secs_of_day = total_secs.rem_euclid(86_400);
    let days = total_secs.div_euclid(86_400);

    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64; // [0, 146096]
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365; // [0, 399]
    let y = (yoe as i64) + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100); // [0, 365]
    let mp = (5 * doy + 2) / 153; // [0, 11]
    let d = doy - (153 * mp + 2) / 5 + 1; // [1, 31]
    let m = if mp < 10 { mp + 3 } else { mp - 9 }; // [1, 12]
    let year = if m <= 2 { y + 1 } else { y };

    let hour = secs_of_day / 3600;
    let min = (secs_of_day % 3600) / 60;
    let sec = secs_of_day % 60;
    format!("{year:04}-{m:02}-{d:02}T{hour:02}:{min:02}:{sec:02}Z")
}

/// Converts an OpenMA v2 `SessionRecord` into an ACP `SessionInfo` object.
pub fn session_record_to_acp_info(rec: &SessionRecord, fallback_cwd: &str) -> Value {
    let cwd = rec
        .config
        .get("cwd")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
        .unwrap_or(fallback_cwd);
    let title = rec
        .config
        .get("title")
        .and_then(Value::as_str)
        .map(str::to_string)
        .unwrap_or_else(|| format!("{} ({})", rec.session_id, rec.status));
    json!({
        "sessionId": rec.session_id,
        "cwd": cwd,
        "title": title,
        "updatedAt": format_rfc3339_utc(rec.updated_at_ms),
    })
}

/// Builds ACP `configOptions` advertising the active model and selectable provider/model choices.
pub fn build_model_config_options(
    current_provider: &str,
    current_model: &str,
    available_models: &[(String, String)],
) -> Value {
    let current_id = format!("{current_provider}/{current_model}");
    let mut options: Vec<Value> = Vec::new();
    let mut seen = std::collections::BTreeSet::new();

    if seen.insert(current_id.clone()) {
        options.push(json!({
            "value": current_id,
            "name": format!("{current_model} ({current_provider})"),
            "description": format!("OpenMA v2 provider={current_provider}, model={current_model}"),
        }));
    }
    for (prov, mdl) in available_models {
        let id = format!("{prov}/{mdl}");
        if seen.insert(id.clone()) {
            options.push(json!({
                "value": id,
                "name": format!("{mdl} ({prov})"),
                "description": format!("OpenMA v2 provider={prov}, model={mdl}"),
            }));
        }
    }

    json!([
        {
            "id": "model",
            "name": "Model",
            "description": "OpenMA v2 LLM provider and model",
            "category": "model",
            "type": "select",
            "currentValue": current_id,
            "options": options,
        }
    ])
}

/// Parses a `"provider/model"` config option value into `(provider, model)`.
pub fn parse_provider_model_value(raw: &str, default_provider: &str) -> (String, String) {
    let trimmed = raw.trim();
    if let Some((prov, mdl)) = trimmed.split_once('/')
        && !prov.trim().is_empty()
        && !mdl.trim().is_empty()
    {
        return (prov.trim().to_string(), mdl.trim().to_string());
    }
    (default_provider.to_string(), trimmed.to_string())
}

/// Extracts plain prompt text from an ACP `ContentBlock[]` array (`text`, `resource_link`, `resource`).
pub fn extract_acp_prompt_text(blocks: &[Value]) -> String {
    let mut parts: Vec<String> = Vec::new();
    for block in blocks {
        let kind = block.get("type").and_then(Value::as_str).unwrap_or("");
        match kind {
            "text" => {
                if let Some(text) = block.get("text").and_then(Value::as_str)
                    && !text.is_empty()
                {
                    parts.push(text.to_string());
                }
            }
            "resource_link" => {
                let name = block.get("name").and_then(Value::as_str).unwrap_or("resource");
                let uri = block.get("uri").and_then(Value::as_str).unwrap_or("");
                if !uri.is_empty() {
                    parts.push(format!("[Resource: {name} ({uri})]"));
                }
            }
            "resource" => {
                if let Some(res) = block.get("resource") {
                    let uri = res.get("uri").and_then(Value::as_str).unwrap_or("");
                    if let Some(text) = res.get("text").and_then(Value::as_str) {
                        if uri.is_empty() {
                            parts.push(text.to_string());
                        } else {
                            parts.push(format!("--- {uri} ---\n{text}"));
                        }
                    }
                }
            }
            _ => {
                if let Some(text) = block.get("text").and_then(Value::as_str)
                    && !text.is_empty()
                {
                    parts.push(text.to_string());
                }
            }
        }
    }
    parts.join("\n")
}

/// Converts ACP `mcpServers` entries into OpenMA v2 `session.config.mcp_servers` entries.
pub fn convert_acp_mcp_servers(servers: &[Value]) -> Vec<Value> {
    let mut out = Vec::new();
    for srv in servers {
        let Some(name) = srv.get("name").and_then(Value::as_str).filter(|s| !s.is_empty()) else {
            continue;
        };
        let kind = srv.get("type").and_then(Value::as_str).unwrap_or("");
        match kind {
            "http" => {
                if let Some(url) = srv.get("url").and_then(Value::as_str) {
                    out.push(json!({
                        "name": name,
                        "route": "cloud",
                        "transport": {
                            "type": "streamable_http",
                            "url": url,
                        }
                    }));
                }
            }
            "sse" => {
                if let Some(url) = srv.get("url").and_then(Value::as_str) {
                    out.push(json!({
                        "name": name,
                        "route": "cloud",
                        "transport": {
                            "type": "sse",
                            "url": url,
                        }
                    }));
                }
            }
            _ => {
                // Standard stdio McpServer `{ name, command, args, env }`
                if let Some(command) = srv.get("command").and_then(Value::as_str) {
                    let args = srv
                        .get("args")
                        .and_then(Value::as_array)
                        .cloned()
                        .unwrap_or_default();
                    out.push(json!({
                        "name": name,
                        "route": "cloud",
                        "transport": {
                            "type": "stdio",
                            "command": command,
                            "args": args,
                        }
                    }));
                }
            }
        }
    }
    out
}

/// Maps an OpenMA tool name to an ACP `ToolKind` string.
pub fn classify_tool_kind(tool_name: &str) -> &'static str {
    let lower = tool_name.to_ascii_lowercase();
    if lower.contains("read") || lower.contains("list_dir") || lower == "cat" || lower == "ls" {
        "read"
    } else if lower.contains("write") || lower.contains("edit") || lower.contains("patch") {
        "edit"
    } else if lower.contains("delete") || lower.contains("remove") || lower == "rm" {
        "delete"
    } else if lower.contains("search") || lower.contains("grep") || lower.contains("find") {
        "search"
    } else if lower.contains("bash")
        || lower.contains("exec")
        || lower.contains("shell")
        || lower.contains("command")
        || lower.contains("run")
    {
        "execute"
    } else if lower.contains("fetch") || lower.contains("http") || lower.contains("web") {
        "fetch"
    } else {
        "other"
    }
}

/// Extracts human-readable assistant text from an `agent.message` or `agent.thinking` payload.
pub fn extract_agent_text(payload: &Value) -> Option<String> {
    if let Some(t) = payload.get("text").and_then(Value::as_str)
        && !t.is_empty()
    {
        return Some(t.to_string());
    }
    if let Some(content) = payload.get("content") {
        if let Some(s) = content.as_str()
            && !s.is_empty()
        {
            return Some(s.to_string());
        }
        if let Some(t) = content.get("text").and_then(Value::as_str)
            && !t.is_empty()
        {
            return Some(t.to_string());
        }
        if let Some(arr) = content.as_array() {
            let joined: Vec<&str> = arr
                .iter()
                .filter_map(|b| b.get("text").and_then(Value::as_str))
                .filter(|s| !s.is_empty())
                .collect();
            if !joined.is_empty() {
                return Some(joined.join("\n"));
            }
        }
    }
    None
}

/// Extracts `(text, is_error, raw_output)` from an OpenMA v2 tool result payload.
pub fn extract_tool_result_summary(payload: &Value) -> (String, bool, Value) {
    if let Some(obs) = payload.get("observation") {
        if let Some(det) = obs.get("Deterministic") {
            let inner = det.get("payload").cloned().unwrap_or(Value::Null);
            let is_err = inner
                .get("exit_code")
                .and_then(Value::as_i64)
                .is_some_and(|c| c != 0)
                || inner.get("error").is_some_and(|v| !v.is_null());
            let text = render_tool_output_value(&inner);
            return (text, is_err, inner);
        }
        if let Some(noisy) = obs.get("Noisy") {
            let summary = noisy
                .get("summary")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            return (summary, false, noisy.clone());
        }
        if let Some(amb) = obs.get("Ambiguous") {
            let reason = amb
                .get("reason")
                .and_then(Value::as_str)
                .unwrap_or("ambiguous tool outcome")
                .to_string();
            return (reason, true, amb.clone());
        }
        return (render_tool_output_value(obs), false, obs.clone());
    }

    if let Some(output) = payload.get("output") {
        let is_err = output.get("error").is_some_and(|v| !v.is_null())
            || output
                .get("is_error")
                .and_then(Value::as_bool)
                .unwrap_or(false)
            || output
                .get("exit_code")
                .and_then(Value::as_i64)
                .is_some_and(|c| c != 0);
        return (render_tool_output_value(output), is_err, output.clone());
    }

    let is_err = payload.get("error").is_some_and(|v| !v.is_null())
        || payload
            .get("is_error")
            .and_then(Value::as_bool)
            .unwrap_or(false);
    (render_tool_output_value(payload), is_err, payload.clone())
}

fn render_tool_output_value(v: &Value) -> String {
    if let Some(s) = v.as_str() {
        return s.to_string();
    }
    if let Some(s) = v.get("content").and_then(Value::as_str) {
        return s.to_string();
    }
    if let Some(s) = v.get("stdout").and_then(Value::as_str) {
        let stderr = v.get("stderr").and_then(Value::as_str).unwrap_or("");
        if stderr.is_empty() {
            return s.to_string();
        }
        if s.is_empty() {
            return stderr.to_string();
        }
        return format!("{s}\n{stderr}");
    }
    if let Some(s) = v.get("output").and_then(Value::as_str) {
        return s.to_string();
    }
    if let Some(s) = v.get("error").and_then(Value::as_str) {
        return s.to_string();
    }
    serde_json::to_string_pretty(v).unwrap_or_else(|_| v.to_string())
}

/// Extracts `(call_id, tool_name, raw_input)` from an `agent.tool_use` or `agent.mcp_tool_use` event.
pub fn extract_tool_use_details(ev: &SessionEventRecord) -> Option<(String, String, Value)> {
    if ev.event_type != "agent.tool_use" && ev.event_type != "agent.mcp_tool_use" {
        return None;
    }
    let call_id = ev
        .payload
        .get("call_id")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| ev.event_id.clone());
    let name = if ev.event_type == "agent.mcp_tool_use" {
        let srv = ev
            .payload
            .get("server_name")
            .and_then(Value::as_str)
            .unwrap_or("mcp");
        let tool = ev
            .payload
            .get("tool_name")
            .or_else(|| ev.payload.get("name"))
            .and_then(Value::as_str)
            .unwrap_or("tool");
        format!("{srv}.{tool}")
    } else {
        ev.payload
            .get("tool_name")
            .or_else(|| ev.payload.get("name"))
            .and_then(Value::as_str)
            .unwrap_or("tool")
            .to_string()
    };
    let input = ev
        .payload
        .get("input")
        .or_else(|| ev.payload.get("params"))
        .cloned()
        .unwrap_or_else(|| json!({}));
    Some((call_id, name, input))
}

/// Translates an OpenMA v2 `SessionEventRecord` into zero or more ACP `session/update`
/// notification `params` objects (`{ sessionId, update }`).
///
/// When `include_user_messages` is `true` (used during `session/load` history replay),
/// `user.message` events are emitted as `user_message_chunk`; during live `session/prompt`
/// turns, `include_user_messages` is `false` because the client already rendered its own prompt.
pub fn openma_event_to_acp_updates(
    ev: &SessionEventRecord,
    include_user_messages: bool,
) -> Vec<Value> {
    let sid = &ev.session_id;
    match ev.event_type.as_str() {
        "user.message" if include_user_messages => {
            let text = ev
                .payload
                .get("text")
                .and_then(Value::as_str)
                .unwrap_or("");
            if text.is_empty() {
                return Vec::new();
            }
            vec![json!({
                "sessionId": sid,
                "update": {
                    "sessionUpdate": "user_message_chunk",
                    "content": { "type": "text", "text": text },
                }
            })]
        }
        "agent.thinking" => {
            let Some(text) = extract_agent_text(&ev.payload) else {
                return Vec::new();
            };
            vec![json!({
                "sessionId": sid,
                "update": {
                    "sessionUpdate": "agent_thought_chunk",
                    "content": { "type": "text", "text": text },
                }
            })]
        }
        "agent.message" => {
            let Some(text) = extract_agent_text(&ev.payload) else {
                return Vec::new();
            };
            vec![json!({
                "sessionId": sid,
                "update": {
                    "sessionUpdate": "agent_message_chunk",
                    "content": { "type": "text", "text": text },
                }
            })]
        }
        "agent.tool_use" | "agent.mcp_tool_use" => {
            let Some((call_id, name, input)) = extract_tool_use_details(ev) else {
                return Vec::new();
            };
            let kind = classify_tool_kind(&name);
            vec![json!({
                "sessionId": sid,
                "update": {
                    "sessionUpdate": "tool_call",
                    "toolCallId": call_id,
                    "title": name,
                    "name": name,
                    "kind": kind,
                    "status": "in_progress",
                    "rawInput": input,
                }
            })]
        }
        "agent.tool_result"
        | "agent.mcp_tool_result"
        | "user.custom_tool_result"
        | "user.mcp_tool_result" => {
            let call_id = ev
                .payload
                .get("call_id")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .unwrap_or(&ev.event_id);
            let (text, is_error, raw_output) = extract_tool_result_summary(&ev.payload);
            let status = if is_error { "failed" } else { "completed" };
            vec![json!({
                "sessionId": sid,
                "update": {
                    "sessionUpdate": "tool_call_update",
                    "toolCallId": call_id,
                    "status": status,
                    "rawOutput": raw_output,
                    "content": [
                        {
                            "type": "content",
                            "content": {
                                "type": "text",
                                "text": text,
                            }
                        }
                    ]
                }
            })]
        }
        "session.error" => {
            let msg = ev
                .payload
                .get("message")
                .or_else(|| ev.payload.get("error"))
                .and_then(Value::as_str)
                .unwrap_or("session error");
            vec![json!({
                "sessionId": sid,
                "update": {
                    "sessionUpdate": "agent_message_chunk",
                    "content": {
                        "type": "text",
                        "text": format!("[OpenMA Error] {msg}"),
                    }
                }
            })]
        }
        _ => Vec::new(),
    }
}

/// Builds a standard ACP `session/request_permission` request params object for an open tool call.
pub fn build_permission_request_params(
    session_id: &str,
    call_id: &str,
    tool_name: &str,
    raw_input: &Value,
) -> Value {
    let kind = classify_tool_kind(tool_name);
    json!({
        "sessionId": session_id,
        "toolCall": {
            "toolCallId": call_id,
            "title": tool_name,
            "name": tool_name,
            "kind": kind,
            "status": "pending",
            "rawInput": raw_input,
        },
        "options": [
            {
                "optionId": "allow_once",
                "name": "Allow once",
                "kind": "allow_once",
            },
            {
                "optionId": "allow_always",
                "name": "Always allow in session",
                "kind": "allow_always",
            },
            {
                "optionId": "reject_once",
                "name": "Reject",
                "kind": "reject_once",
            },
            {
                "optionId": "reject_always",
                "name": "Always reject in session",
                "kind": "reject_always",
            }
        ]
    })
}

/// Decision parsed from an ACP `session/request_permission` response.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PermissionDecision {
    AllowOnce,
    AllowAlways,
    RejectOnce,
    RejectAlways,
    Cancelled,
}

impl PermissionDecision {
    pub fn from_response(resp: &Value) -> Self {
        let outcome = resp.get("outcome").unwrap_or(&Value::Null);
        let kind = outcome.get("outcome").and_then(Value::as_str).unwrap_or("");
        if kind != "selected" {
            return Self::Cancelled;
        }
        let option_id = outcome
            .get("optionId")
            .or_else(|| outcome.get("option_id"))
            .and_then(Value::as_str)
            .unwrap_or("");
        match option_id {
            "allow_once" => Self::AllowOnce,
            "allow_always" => Self::AllowAlways,
            "reject_once" => Self::RejectOnce,
            "reject_always" => Self::RejectAlways,
            _ => Self::Cancelled,
        }
    }

    pub fn is_allowed(self) -> bool {
        matches!(self, Self::AllowOnce | Self::AllowAlways)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn mk_event(event_type: &str, payload: Value) -> SessionEventRecord {
        SessionEventRecord {
            workspace_id: "default".into(),
            session_id: "sess_1".into(),
            thread_id: "main".into(),
            thread_seq: 1,
            event_id: "sevt_1".into(),
            event_type: event_type.into(),
            dedupe_key: None,
            payload,
            created_at_ms: 1_700_000_000_000,
        }
    }

    #[test]
    fn initialize_result_matches_acp_v1_schema() {
        let init = build_initialize_result("openma-v2", "Open Managed Agents v2", "2.0.0", Some(1));
        assert_eq!(init["protocolVersion"], 1);
        assert_eq!(init["agentInfo"]["name"], "openma-v2");
        assert_eq!(init["agentCapabilities"]["loadSession"], true);
        assert!(init["agentCapabilities"]["sessionCapabilities"]["list"].is_object());
        assert!(init["agentCapabilities"]["sessionCapabilities"]["resume"].is_object());
    }

    #[test]
    fn extracts_prompt_text_from_mixed_content_blocks() {
        let blocks = vec![
            json!({ "type": "text", "text": "Inspect Cargo.toml" }),
            json!({ "type": "resource_link", "name": "Cargo.toml", "uri": "file:///repo/Cargo.toml" }),
            json!({ "type": "resource", "resource": { "uri": "file:///repo/a.txt", "text": "hello" } }),
        ];
        let text = extract_acp_prompt_text(&blocks);
        assert!(text.contains("Inspect Cargo.toml"));
        assert!(text.contains("[Resource: Cargo.toml (file:///repo/Cargo.toml)]"));
        assert!(text.contains("--- file:///repo/a.txt ---\nhello"));
    }

    #[test]
    fn converts_openma_events_to_acp_session_updates() {
        let msg = mk_event(
            "agent.message",
            json!({ "content": { "text": "Hello from OpenMA!" } }),
        );
        let updates = openma_event_to_acp_updates(&msg, false);
        assert_eq!(updates.len(), 1);
        assert_eq!(updates[0]["sessionId"], "sess_1");
        assert_eq!(updates[0]["update"]["sessionUpdate"], "agent_message_chunk");
        assert_eq!(updates[0]["update"]["content"]["text"], "Hello from OpenMA!");

        let tu = mk_event(
            "agent.tool_use",
            json!({ "call_id": "call_1", "name": "read_file", "input": { "path": "Cargo.toml" } }),
        );
        let tu_updates = openma_event_to_acp_updates(&tu, false);
        assert_eq!(tu_updates[0]["update"]["sessionUpdate"], "tool_call");
        assert_eq!(tu_updates[0]["update"]["toolCallId"], "call_1");
        assert_eq!(tu_updates[0]["update"]["kind"], "read");
        assert_eq!(tu_updates[0]["update"]["status"], "in_progress");

        let tr = mk_event(
            "agent.tool_result",
            json!({
                "call_id": "call_1",
                "name": "read_file",
                "observation": {
                    "Deterministic": {
                        "action_id": "call_1",
                        "payload": { "content": "[workspace]" },
                        "cost_picodollars": 0
                    }
                }
            }),
        );
        let tr_updates = openma_event_to_acp_updates(&tr, false);
        assert_eq!(tr_updates[0]["update"]["sessionUpdate"], "tool_call_update");
        assert_eq!(tr_updates[0]["update"]["status"], "completed");
        assert_eq!(
            tr_updates[0]["update"]["content"][0]["content"]["text"],
            "[workspace]"
        );

        let usr = mk_event("user.message", json!({ "text": "hi" }));
        assert!(openma_event_to_acp_updates(&usr, false).is_empty());
        let usr_replay = openma_event_to_acp_updates(&usr, true);
        assert_eq!(usr_replay.len(), 1);
        assert_eq!(
            usr_replay[0]["update"]["sessionUpdate"],
            "user_message_chunk"
        );
    }

    #[test]
    fn formats_rfc3339_timestamps_accurately() {
        assert_eq!(format_rfc3339_utc(0), "1970-01-01T00:00:00Z");
        assert_eq!(
            format_rfc3339_utc(1_700_000_000_000),
            "2023-11-14T22:13:20Z"
        );
    }

    #[test]
    fn parses_permission_decisions_and_client_capabilities() {
        let caps = ClientCapabilitiesState::from_initialize_params(&json!({
            "protocolVersion": 1,
            "clientCapabilities": {
                "fs": { "readTextFile": true, "writeTextFile": true },
                "terminal": true
            }
        }));
        assert!(caps.fs_read_text_file && caps.fs_write_text_file && caps.terminal);

        assert_eq!(
            PermissionDecision::from_response(&json!({
                "outcome": { "outcome": "selected", "optionId": "allow_once" }
            })),
            PermissionDecision::AllowOnce
        );
        assert_eq!(
            PermissionDecision::from_response(&json!({
                "outcome": { "outcome": "cancelled" }
            })),
            PermissionDecision::Cancelled
        );
    }

    #[test]
    fn converts_acp_mcp_servers_to_openma_configs() {
        let converted = convert_acp_mcp_servers(&[
            json!({ "name": "fs", "command": "npx", "args": ["-y", "mcp-fs"] }),
            json!({ "type": "http", "name": "docs", "url": "https://mcp.example.com/mcp" }),
            json!({ "type": "sse", "name": "legacy", "url": "https://mcp.example.com/sse" }),
        ]);
        assert_eq!(converted.len(), 3);
        assert_eq!(converted[0]["transport"]["type"], "stdio");
        assert_eq!(converted[1]["transport"]["type"], "streamable_http");
        assert_eq!(converted[2]["transport"]["type"], "sse");
    }
}
