//! Pure Ring 1 Session Trajectory Projections (`oma` | `atif` (ATIF-v1.6) | `anthropic_messages`).
//!
//! 100% Sans-I/O, deterministic (`BTreeMap`), `#![forbid(unsafe_code)]`, `wasm32`-clean.
//! Shared identically across native Rust `openma-host`, Vercel Serverless, and Cloudflare Workers
//! via `openma-wasm`.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

use crate::protocol::{AgentRecord, SessionEventRecord, SessionRecord, UsageEventRecord};

pub const ATIF_SCHEMA_VERSION: &str = "ATIF-v1.6";
pub const OMA_TRAJECTORY_SCHEMA_VERSION: &str = "oma.trajectory.v1";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TrajectoryFormat {
    Oma,
    Atif,
    AnthropicMessages,
}

impl TrajectoryFormat {
    pub fn parse(raw: Option<&str>) -> Result<Self, String> {
        match raw.map(str::trim).filter(|s| !s.is_empty()) {
            None | Some("oma") => Ok(Self::Oma),
            Some("atif") => Ok(Self::Atif),
            Some("anthropic_messages") => Ok(Self::AnthropicMessages),
            Some(other) => Err(format!(
                "Invalid format '{other}'; expected one of oma|atif|anthropic_messages."
            )),
        }
    }
}

/// Formats Unix epoch milliseconds into an ISO-8601 UTC timestamp (`YYYY-MM-DDTHH:MM:SS.mmmZ`)
/// using pure calendar math (zero wall-clock or chrono dependency).
pub fn format_iso8601_ms(ms: i64) -> String {
    let secs = ms.div_euclid(1000);
    let millis = ms.rem_euclid(1000);
    let days = secs.div_euclid(86_400);
    let sec_of_day = secs.rem_euclid(86_400);
    let hour = sec_of_day / 3600;
    let minute = (sec_of_day % 3600) / 60;
    let second = sec_of_day % 60;

    // Howard Hinnant's civil_from_days algorithm (exact proleptic Gregorian calendar).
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
    format!("{year:04}-{m:02}-{d:02}T{hour:02}:{minute:02}:{second:02}.{millis:03}Z")
}

fn extract_text_from_payload(payload: &serde_json::Value) -> String {
    if let Some(t) = payload.get("text").and_then(|v| v.as_str()) {
        return t.to_string();
    }
    if let Some(content) = payload.get("content") {
        if let Some(t) = content.as_str() {
            return t.to_string();
        }
        if let Some(t) = content.get("text").and_then(|v| v.as_str()) {
            return t.to_string();
        }
        if let Some(arr) = content.as_array() {
            let mut parts = Vec::new();
            for item in arr {
                if let Some(t) = item.get("text").and_then(|v| v.as_str()) {
                    parts.push(t);
                }
            }
            if !parts.is_empty() {
                return parts.join("\n");
            }
        }
    }
    if let Some(t) = payload.get("message").and_then(|v| v.as_str()) {
        return t.to_string();
    }
    String::new()
}

fn extract_tool_call_fields(
    ev: &SessionEventRecord,
) -> (String, String, serde_json::Value) {
    let p = &ev.payload;
    let call_id = p
        .get("call_id")
        .or_else(|| p.get("id"))
        .and_then(|v| v.as_str())
        .unwrap_or(&ev.event_id)
        .to_string();
    let name = p
        .get("tool_name")
        .or_else(|| p.get("name"))
        .or_else(|| p.get("kind"))
        .and_then(|v| v.as_str())
        .unwrap_or("tool")
        .to_string();
    let args = p
        .get("input")
        .or_else(|| p.get("params"))
        .or_else(|| p.get("arguments"))
        .cloned()
        .unwrap_or_else(|| serde_json::json!({}));
    let obj_args = if args.is_object() {
        args
    } else {
        serde_json::json!({ "value": args })
    };
    (call_id, name, obj_args)
}

fn extract_tool_result_fields(ev: &SessionEventRecord) -> (String, String, bool) {
    let p = &ev.payload;
    let call_id = p
        .get("call_id")
        .or_else(|| p.get("tool_use_id"))
        .or_else(|| p.get("mcp_tool_use_id"))
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let is_error = p
        .get("is_error")
        .and_then(|v| v.as_bool())
        .unwrap_or(false)
        || p.get("observation")
            .and_then(|o| o.get("Ambiguous"))
            .is_some();
    let content = if let Some(s) = p.get("content").and_then(|v| v.as_str()) {
        s.to_string()
    } else if let Some(obs) = p.get("observation") {
        obs.to_string()
    } else if let Some(out) = p.get("output") {
        if let Some(s) = out.as_str() {
            s.to_string()
        } else {
            out.to_string()
        }
    } else {
        p.to_string()
    };
    (call_id, content, is_error)
}

/// Projects a session's canonical EventLog + usage ledger into `oma`, Harbor `atif` (`ATIF-v1.6`),
/// or `anthropic_messages` format.
pub fn project_session_trajectory(
    session: &SessionRecord,
    agent: Option<&AgentRecord>,
    events: &[SessionEventRecord],
    usage_events: &[UsageEventRecord],
    format: TrajectoryFormat,
) -> serde_json::Value {
    let mut sorted_events: Vec<&SessionEventRecord> = events.iter().collect();
    sorted_events.sort_by(|a, b| {
        a.created_at_ms
            .cmp(&b.created_at_ms)
            .then_with(|| a.thread_id.cmp(&b.thread_id))
            .then_with(|| a.thread_seq.cmp(&b.thread_seq))
            .then_with(|| a.event_id.cmp(&b.event_id))
    });

    let mut total_input_tokens: u64 = 0;
    let mut total_output_tokens: u64 = 0;
    let mut total_cost_picodollars: u64 = 0;
    for u in usage_events {
        total_input_tokens = total_input_tokens.saturating_add(u.input_tokens);
        total_output_tokens = total_output_tokens.saturating_add(u.output_tokens);
        total_cost_picodollars = total_cost_picodollars.saturating_add(u.cost_picodollars);
    }

    match format {
        TrajectoryFormat::Oma => project_oma(
            session,
            agent,
            &sorted_events,
            total_input_tokens,
            total_output_tokens,
            total_cost_picodollars,
        ),
        TrajectoryFormat::Atif => project_atif(
            session,
            agent,
            &sorted_events,
            total_input_tokens,
            total_output_tokens,
            total_cost_picodollars,
        ),
        TrajectoryFormat::AnthropicMessages => project_anthropic_messages(&sorted_events),
    }
}

fn project_oma(
    session: &SessionRecord,
    agent: Option<&AgentRecord>,
    events: &[&SessionEventRecord],
    input_tokens: u64,
    output_tokens: u64,
    cost_picodollars: u64,
) -> serde_json::Value {
    let mut threads: BTreeMap<String, u64> = BTreeMap::new();
    for ev in events {
        let entry = threads.entry(ev.thread_id.clone()).or_insert(0);
        if ev.thread_seq > *entry {
            *entry = ev.thread_seq;
        }
    }
    serde_json::json!({
        "schema_version": OMA_TRAJECTORY_SCHEMA_VERSION,
        "trajectory_id": format!("traj_{}", session.session_id),
        "session_id": session.session_id,
        "workspace_id": session.workspace_id,
        "status": session.status,
        "created_at": format_iso8601_ms(session.created_at_ms),
        "updated_at": format_iso8601_ms(session.updated_at_ms),
        "agent": {
            "agent_id": session.agent_id,
            "version": session.agent_version,
            "name": agent.map(|a| a.name.as_str()).unwrap_or(&session.agent_id),
            "provider": agent.map(|a| a.provider.as_str()).unwrap_or("unknown"),
            "model": agent.map(|a| a.model.as_str()).unwrap_or("unknown"),
            "harness": agent.map(|a| a.harness.as_str()).unwrap_or("default"),
        },
        "threads": threads,
        "usage": {
            "input_tokens": input_tokens,
            "output_tokens": output_tokens,
            "cost_picodollars": cost_picodollars,
            "cost_usd": (cost_picodollars as f64) / 1_000_000_000_000.0,
        },
        "events": events,
    })
}

fn project_atif(
    session: &SessionRecord,
    agent: Option<&AgentRecord>,
    events: &[&SessionEventRecord],
    input_tokens: u64,
    output_tokens: u64,
    cost_picodollars: u64,
) -> serde_json::Value {
    let model_name = agent
        .map(|a| a.model.clone())
        .unwrap_or_else(|| "unknown".to_string());
    let agent_name = agent
        .map(|a| a.name.clone())
        .unwrap_or_else(|| session.agent_id.clone());

    let mut steps: Vec<serde_json::Value> = Vec::new();
    let mut pending_tool_calls: Vec<serde_json::Value> = Vec::new();
    let mut pending_observations: Vec<serde_json::Value> = Vec::new();
    let mut pending_agent_text: Vec<String> = Vec::new();
    let mut pending_agent_ts: Option<i64> = None;

    let flush_agent = |steps: &mut Vec<serde_json::Value>,
                       text_parts: &mut Vec<String>,
                       tool_calls: &mut Vec<serde_json::Value>,
                       observations: &mut Vec<serde_json::Value>,
                       ts: &mut Option<i64>,
                       model_name: &str| {
        if text_parts.is_empty() && tool_calls.is_empty() && observations.is_empty() {
            return;
        }
        let step_id = steps.len() + 1;
        let mut obj = serde_json::Map::new();
        obj.insert("step_id".to_string(), serde_json::json!(step_id));
        if let Some(t) = *ts {
            obj.insert("timestamp".to_string(), serde_json::json!(format_iso8601_ms(t)));
        }
        obj.insert("source".to_string(), serde_json::json!("agent"));
        obj.insert("model_name".to_string(), serde_json::json!(model_name));
        obj.insert("message".to_string(), serde_json::json!(text_parts.join("\n")));
        if !tool_calls.is_empty() {
            obj.insert("tool_calls".to_string(), serde_json::Value::Array(std::mem::take(tool_calls)));
        }
        if !observations.is_empty() {
            obj.insert(
                "observation".to_string(),
                serde_json::json!({ "results": std::mem::take(observations) }),
            );
        }
        text_parts.clear();
        *ts = None;
        steps.push(serde_json::Value::Object(obj));
    };

    for ev in events {
        match ev.event_type.as_str() {
            "user.message" | "user.define_outcome" => {
                flush_agent(
                    &mut steps,
                    &mut pending_agent_text,
                    &mut pending_tool_calls,
                    &mut pending_observations,
                    &mut pending_agent_ts,
                    &model_name,
                );
                let step_id = steps.len() + 1;
                let msg = extract_text_from_payload(&ev.payload);
                steps.push(serde_json::json!({
                    "step_id": step_id,
                    "timestamp": format_iso8601_ms(ev.created_at_ms),
                    "source": "user",
                    "message": msg,
                }));
            }
            "agent.message" => {
                if pending_agent_ts.is_none() {
                    pending_agent_ts = Some(ev.created_at_ms);
                }
                let msg = extract_text_from_payload(&ev.payload);
                if !msg.is_empty() {
                    pending_agent_text.push(msg);
                }
            }
            "agent.tool_use" | "agent.custom_tool_use" | "agent.mcp_tool_use" => {
                if pending_agent_ts.is_none() {
                    pending_agent_ts = Some(ev.created_at_ms);
                }
                let (call_id, name, args) = extract_tool_call_fields(ev);
                pending_tool_calls.push(serde_json::json!({
                    "tool_call_id": call_id,
                    "function_name": name,
                    "arguments": args,
                }));
            }
            "agent.tool_result"
            | "agent.mcp_tool_result"
            | "user.custom_tool_result"
            | "user.mcp_tool_result" => {
                if pending_agent_ts.is_none() {
                    pending_agent_ts = Some(ev.created_at_ms);
                }
                let (call_id, content, _is_error) = extract_tool_result_fields(ev);
                let mut res = serde_json::Map::new();
                if !call_id.is_empty() {
                    res.insert("source_call_id".to_string(), serde_json::json!(call_id));
                }
                res.insert("content".to_string(), serde_json::json!(content));
                pending_observations.push(serde_json::Value::Object(res));
            }
            _ => {}
        }
    }

    flush_agent(
        &mut steps,
        &mut pending_agent_text,
        &mut pending_tool_calls,
        &mut pending_observations,
        &mut pending_agent_ts,
        &model_name,
    );

    let total_steps = steps.len();
    let cost_usd = (cost_picodollars as f64) / 1_000_000_000_000.0;

    serde_json::json!({
        "schema_version": ATIF_SCHEMA_VERSION,
        "session_id": session.session_id,
        "agent": {
            "name": agent_name,
            "version": format!("v{}", session.agent_version),
            "model_name": model_name,
        },
        "steps": steps,
        "final_metrics": {
            "total_prompt_tokens": input_tokens,
            "total_completion_tokens": output_tokens,
            "total_cost_usd": cost_usd,
            "total_steps": total_steps,
        }
    })
}

fn project_anthropic_messages(events: &[&SessionEventRecord]) -> serde_json::Value {
    let mut messages: Vec<serde_json::Value> = Vec::new();
    let mut assistant_buf: Vec<serde_json::Value> = Vec::new();
    let mut user_buf: Vec<serde_json::Value> = Vec::new();

    let flush = |role: &str, buf: &mut Vec<serde_json::Value>, out: &mut Vec<serde_json::Value>| {
        if buf.is_empty() {
            return;
        }
        out.push(serde_json::json!({
            "role": role,
            "content": std::mem::take(buf),
        }));
    };

    for ev in events {
        match ev.event_type.as_str() {
            "user.message" | "user.define_outcome" => {
                flush("assistant", &mut assistant_buf, &mut messages);
                let text = extract_text_from_payload(&ev.payload);
                user_buf.push(serde_json::json!({ "type": "text", "text": text }));
                flush("user", &mut user_buf, &mut messages);
            }
            "agent.message" => {
                let text = extract_text_from_payload(&ev.payload);
                if !text.is_empty() {
                    assistant_buf.push(serde_json::json!({ "type": "text", "text": text }));
                }
            }
            "agent.tool_use" | "agent.custom_tool_use" | "agent.mcp_tool_use" => {
                let (call_id, name, args) = extract_tool_call_fields(ev);
                assistant_buf.push(serde_json::json!({
                    "type": "tool_use",
                    "id": call_id,
                    "name": name,
                    "input": args,
                }));
            }
            "agent.tool_result"
            | "agent.mcp_tool_result"
            | "user.custom_tool_result"
            | "user.mcp_tool_result" => {
                flush("assistant", &mut assistant_buf, &mut messages);
                let (call_id, content, is_error) = extract_tool_result_fields(ev);
                let mut block = serde_json::json!({
                    "type": "tool_result",
                    "tool_use_id": call_id,
                    "content": content,
                });
                if is_error && let Some(obj) = block.as_object_mut() {
                    obj.insert("is_error".to_string(), serde_json::json!(true));
                }
                user_buf.push(block);
                flush("user", &mut user_buf, &mut messages);
            }
            _ => {}
        }
    }

    flush("assistant", &mut assistant_buf, &mut messages);
    flush("user", &mut user_buf, &mut messages);

    serde_json::Value::Array(messages)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn projects_oma_atif_v16_and_anthropic_messages_deterministically() {
        let session = SessionRecord {
            workspace_id: "ws_1".into(),
            session_id: "sess_traj".into(),
            agent_id: "agt_1".into(),
            agent_version: 2,
            config: serde_json::json!({}),
            status: "idle".into(),
            created_at_ms: 1_767_225_600_000, // 2026-01-01T00:00:00.000Z
            updated_at_ms: 1_767_225_605_000,
        };
        let agent = AgentRecord {
            workspace_id: "ws_1".into(),
            agent_id: "agt_1".into(),
            name: "Coder".into(),
            version: 2,
            provider: "anthropic".into(),
            model: "claude-sonnet-4-6".into(),
            harness: "default".into(),
            spec: serde_json::json!({}),
            archived_at_ms: None,
            created_at_ms: 1_767_225_600_000,
            updated_at_ms: 1_767_225_600_000,
        };
        let events = vec![
            SessionEventRecord {
                workspace_id: "ws_1".into(),
                session_id: "sess_traj".into(),
                thread_id: "main".into(),
                thread_seq: 1,
                event_id: "e1".into(),
                event_type: "user.message".into(),
                dedupe_key: None,
                payload: serde_json::json!({ "text": "Read Cargo.toml" }),
                created_at_ms: 1_767_225_601_000,
            },
            SessionEventRecord {
                workspace_id: "ws_1".into(),
                session_id: "sess_traj".into(),
                thread_id: "main".into(),
                thread_seq: 2,
                event_id: "e2".into(),
                event_type: "agent.tool_use".into(),
                dedupe_key: None,
                payload: serde_json::json!({ "call_id": "tc_1", "name": "read_file", "params": { "path": "Cargo.toml" } }),
                created_at_ms: 1_767_225_602_000,
            },
            SessionEventRecord {
                workspace_id: "ws_1".into(),
                session_id: "sess_traj".into(),
                thread_id: "main".into(),
                thread_seq: 3,
                event_id: "e3".into(),
                event_type: "agent.tool_result".into(),
                dedupe_key: None,
                payload: serde_json::json!({ "call_id": "tc_1", "content": "[workspace]" }),
                created_at_ms: 1_767_225_603_000,
            },
            SessionEventRecord {
                workspace_id: "ws_1".into(),
                session_id: "sess_traj".into(),
                thread_id: "main".into(),
                thread_seq: 4,
                event_id: "e4".into(),
                event_type: "agent.message".into(),
                dedupe_key: None,
                payload: serde_json::json!({ "text": "Done reading." }),
                created_at_ms: 1_767_225_604_000,
            },
        ];
        let usage = vec![UsageEventRecord {
            workspace_id: "ws_1".into(),
            usage_event_id: "u1".into(),
            session_id: "sess_traj".into(),
            thread_id: "main".into(),
            provider: "anthropic".into(),
            model: "claude-sonnet-4-6".into(),
            input_tokens: 150,
            output_tokens: 45,
            cost_picodollars: 2_500_000_000,
            created_at_ms: 1_767_225_604_000,
        }];

        let atif = project_session_trajectory(&session, Some(&agent), &events, &usage, TrajectoryFormat::Atif);
        assert_eq!(atif["schema_version"], ATIF_SCHEMA_VERSION);
        assert_eq!(atif["session_id"], "sess_traj");
        assert_eq!(atif["steps"].as_array().unwrap().len(), 2);
        assert_eq!(atif["steps"][0]["step_id"], 1);
        assert_eq!(atif["steps"][0]["source"], "user");
        assert_eq!(atif["steps"][1]["step_id"], 2);
        assert_eq!(atif["steps"][1]["source"], "agent");
        assert_eq!(atif["steps"][1]["tool_calls"][0]["tool_call_id"], "tc_1");
        assert_eq!(atif["steps"][1]["observation"]["results"][0]["source_call_id"], "tc_1");
        assert_eq!(atif["final_metrics"]["total_prompt_tokens"], 150);
        assert_eq!(atif["final_metrics"]["total_completion_tokens"], 45);

        let msgs = project_session_trajectory(&session, Some(&agent), &events, &usage, TrajectoryFormat::AnthropicMessages);
        let arr = msgs.as_array().unwrap();
        assert_eq!(arr.len(), 4);
        assert_eq!(arr[0]["role"], "user");
        assert_eq!(arr[1]["role"], "assistant");
        assert_eq!(arr[1]["content"][0]["type"], "tool_use");
        assert_eq!(arr[2]["role"], "user");
        assert_eq!(arr[2]["content"][0]["type"], "tool_result");
        assert_eq!(arr[3]["role"], "assistant");

        let oma = project_session_trajectory(&session, Some(&agent), &events, &usage, TrajectoryFormat::Oma);
        assert_eq!(oma["schema_version"], OMA_TRAJECTORY_SCHEMA_VERSION);
        assert_eq!(oma["threads"]["main"], 4);
    }
}
