use super::*;
use crate::generated::model_stream_protocol_v1 as msp;
use crate::pomdp::{ActionEffectClass, Belief, Proposal};

fn sample_belief(prompt: &str) -> Belief {
    Belief {
        thread_id: "main".to_string(),
        history_watermark: 1,
        active_options: Vec::new(),
        ambiguous_unreconciled: false,
        projected_context: serde_json::json!({
            "last_user_prompt": prompt,
            "events": [
                { "type": "user.message", "payload": { "text": prompt } }
            ]
        }),
        remaining_budget: crate::pomdp::Budget::new(8, 1_000_000_000),
    }
}

#[test]
fn builds_requests_for_all_four_wire_protocols_with_prompt_cache() {
    let belief = sample_belief("Inspect repo");
    for (provider, expected_url, expected_header) in [
        ("anthropic", "https://api.anthropic.com/v1/messages", "x-api-key"),
        ("openai", "https://api.openai.com/v1/chat/completions", "authorization"),
        ("openai-responses", "https://api.openai.com/v1/responses", "authorization"),
        (
            "gemini",
            "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse&key=k_test",
            "content-type",
        ),
    ] {
        let cfg = LlmRequestConfig {
            provider: provider.to_string(),
            model: if provider == "gemini" {
                "gemini-2.5-pro".to_string()
            } else {
                "claude-sonnet-4-6".to_string()
            },
            api_key: "k_test".to_string(),
            base_url: None,
            stream: true,
            max_tokens: Some(512),
            thinking_budget_tokens: None,
        };
        let (req, _reg) = build_llm_http_request(&cfg, &belief).unwrap();
        assert_eq!(req.url, expected_url);
        assert!(req.headers.contains_key(expected_header));
        if provider == "anthropic" {
            assert_eq!(req.body["system"][0]["cache_control"]["type"], "ephemeral");
            let tools = req.body["tools"].as_array().unwrap();
            assert_eq!(
                tools.last().unwrap()["cache_control"]["type"],
                "ephemeral"
            );
        }
    }
}

#[test]
fn model_stream_protocol_anti_vacuity_rejects_truncated_tool_dispatch() {
    let err = verify_model_stream_rv(1, true, true, true).unwrap_err();
    assert_eq!(err.0, "INV_MSP_NO_TRUNCATED_TOOL_DISPATCH");

    // Concrete parser rejects `finish_reason=length` with tool calls
    let belief = sample_belief("edit file");
    let truncated_oai = serde_json::json!({
        "choices": [{
            "finish_reason": "length",
            "message": {
                "tool_calls": [{
                    "id": "call_1",
                    "function": { "name": "write_file", "arguments": "{\"path\":\"a.rs\"" }
                }]
            }
        }],
        "usage": { "prompt_tokens": 100, "completion_tokens": 50 }
    });
    let res = parse_llm_http_response(
        "openai",
        "gpt-4o",
        0,
        &belief,
        "application/json",
        &truncated_oai.to_string(),
    );
    assert!(res.is_err());
    assert!(res.unwrap_err().contains("INV-S13"));
}

#[test]
fn parses_openai_responses_and_anthropic_sse_with_picodollar_cost() {
    let belief = sample_belief("hello");
    let ant_sse = [
        r#"data: {"type":"message_start","message":{"usage":{"input_tokens":1000,"cache_read_input_tokens":500,"cache_creation_input_tokens":0}}}"#,
        r#"data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Hello from Claude!"}}"#,
        r#"data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":200}}"#,
    ]
    .join("\n");
    let out = parse_llm_http_response(
        "anthropic",
        "claude-sonnet-4-6",
        0,
        &belief,
        "text/event-stream",
        &ant_sse,
    )
    .unwrap();
    assert_eq!(out.input_tokens, 1000);
    assert_eq!(out.cache_read_input_tokens, 500);
    assert_eq!(out.output_tokens, 200);
    assert!(out.cost_picodollars > 0);
    match out.proposal {
        Proposal::Terminate { output } => assert_eq!(output["text"], "Hello from Claude!"),
        other => panic!("expected Terminate, got {other:?}"),
    }

    let resp_json = serde_json::json!({
        "status": "completed",
        "output": [{
            "type": "function_call",
            "call_id": "fc_1",
            "name": "read_file",
            "arguments": "{\"path\":\"README.md\"}"
        }],
        "usage": { "input_tokens": 400, "output_tokens": 60 }
    });
    let out2 = parse_llm_http_response(
        "openai-responses",
        "gpt-5",
        0,
        &belief,
        "application/json",
        &resp_json.to_string(),
    )
    .unwrap();
    match out2.proposal {
        Proposal::InvokeAction(act) => {
            assert_eq!(act.id, "fc_1");
            assert_eq!(act.kind, "read_file");
            assert_eq!(act.effect_class, ActionEffectClass::Epistemic);
        }
        other => panic!("expected InvokeAction, got {other:?}"),
    }
}

#[test]
fn ilvm_machine_drives_retry_partial_discard_and_unclosed_eof_fail_closed() {
    let belief = sample_belief("inspect");
    let reg = DynamicToolRegistry::from_belief(&belief);

    // 1. Mid-stream drop with partial tool JSON -> ILVM Machine discards buffer & allows retry #2
    let mut sess = LlmStreamSession::new(LlmWireProvider::Anthropic, "claude-sonnet-4-6", 0, reg.clone());
    sess.begin_http_attempt().unwrap();
    sess.on_http_opened().unwrap();
    assert_eq!(sess.attempts(), 1);
    sess.feed_sse_data(
        r#"data: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"tu_drop","name":"write_file"}}"#,
    );
    sess.feed_sse_data(
        r#"data: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{\"path\":\"broken"}}"#,
    );
    assert_eq!(sess.rv_state().tool_buf, msp::ToolBufferState::PartialArgs);
    assert!(sess.on_stream_drop().unwrap(), "attempt 1 drop must be retryable");
    assert_eq!(sess.rv_state().phase, msp::StreamPhase::FailedRetryable);
    assert_eq!(sess.rv_state().tool_buf, msp::ToolBufferState::Discarded);

    // Attempt 2 succeeds cleanly with 5+ frames (proving zero artificial SSE frame cap!)
    sess.begin_http_attempt().unwrap();
    sess.on_http_opened().unwrap();
    assert_eq!(sess.attempts(), 2);
    for chunk in ["H", "e", "l", "l", "o", " ", "I", "L", "V", "M"] {
        let line = format!(
            r#"data: {{"type":"content_block_delta","index":0,"delta":{{"type":"text_delta","text":"{chunk}"}}}}"#
        );
        let _ = sess.feed_sse_data(&line);
    }
    let out = sess.finish().unwrap();
    match out.proposal {
        Proposal::Terminate { output } => assert_eq!(output["text"], "Hello ILVM"),
        other => panic!("expected clean Terminate after retry, got {other:?}"),
    }

    // 2. Abrupt EOF with unclosed tool JSON (even WITHOUT finish_reason=length!) -> ILVM fails closed
    let mut eof_sess = LlmStreamSession::new(LlmWireProvider::Anthropic, "claude-sonnet-4-6", 0, reg);
    eof_sess.begin_http_attempt().unwrap();
    eof_sess.on_http_opened().unwrap();
    eof_sess.feed_sse_data(
        r#"data: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"tu_eof","name":"write_file"}}"#,
    );
    eof_sess.feed_sse_data(
        r#"data: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{\"path\":\"half"}}"#,
    );
    let err = eof_sess.finish().unwrap_err();
    assert!(err.contains("unclosed_tool_args_at_eof"), "got: {err}");
}

#[test]
fn anthropic_sse_captures_message_delta_input_and_cache_tokens_and_multiturn_custom_tool_results()
{
    // 1. MiniMax-M4 Anthropic-compatible SSE reports `input_tokens: 0` in `message_start`
    //    and final `input_tokens` + `cache_read_input_tokens` in `message_delta.usage`.
    let belief = sample_belief("Read Cargo.toml");
    let minimax_sse = [
        r#"data: {"type":"message_start","message":{"id":"msg_mm","model":"MiniMax-M4","usage":{"input_tokens":0,"output_tokens":0}}}"#,
        r#"data: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"call_mm_1","name":"read_file","input":{}}}"#,
        r#"data: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{\"path\":\"Cargo.toml\"}"}}"#,
        r#"data: {"type":"content_block_stop","index":0}"#,
        r#"data: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"input_tokens":308,"output_tokens":29,"cache_read_input_tokens":128}}"#,
        r#"data: {"type":"message_stop"}"#,
    ]
    .join("\n");
    let out = parse_llm_http_response(
        "anthropic",
        "MiniMax-M4",
        0,
        &belief,
        "text/event-stream",
        &minimax_sse,
    )
    .unwrap();
    assert_eq!(out.input_tokens, 308);
    assert_eq!(out.output_tokens, 29);
    assert_eq!(out.cache_read_input_tokens, 128);
    assert!(out.cost_picodollars > 0, "MiniMax-M4 must incur deterministic picodollar cost");
    match out.proposal {
        Proposal::InvokeAction(act) => {
            assert_eq!(act.id, "call_mm_1");
            assert_eq!(act.kind, "read_file");
            assert_eq!(act.params["path"], "Cargo.toml");
        }
        other => panic!("expected InvokeAction, got {other:?}"),
    }

    // 2. Multi-turn Cold Hibernation belief (`agent.tool_use` + `user.custom_tool_result` +
    //    duplicate `agent.tool_result` + `compaction_summary`) maps cleanly to paired
    //    Anthropic `assistant(tool_use)` -> `user(tool_result)` with deduplication!
    let multi_belief = Belief {
        thread_id: "main".to_string(),
        history_watermark: 5,
        active_options: Vec::new(),
        ambiguous_unreconciled: false,
        projected_context: serde_json::json!({
            "compaction_summary": "Prior context summary: project is OpenMA v2.",
            "last_user_prompt": "Read Cargo.toml",
            "events": [
                { "type": "user.message", "payload": { "text": "Read Cargo.toml" } },
                { "type": "agent.tool_use", "payload": { "call_id": "call_mm_1", "tool_name": "read_file", "params": { "path": "Cargo.toml" } } },
                { "type": "user.custom_tool_result", "payload": { "call_id": "call_mm_1", "output": { "content": "[workspace]\nversion = \"2.0.0\"" } } },
                { "type": "agent.tool_result", "payload": { "call_id": "call_mm_1", "observation": { "content": "duplicate should be ignored" } } }
            ]
        }),
        remaining_budget: crate::pomdp::Budget::new(8, 1_000_000_000),
    };
    let cfg = LlmRequestConfig {
        provider: "anthropic".to_string(),
        model: "MiniMax-M4".to_string(),
        api_key: "k_test".to_string(),
        base_url: Some("https://api.minimaxi.com/anthropic".to_string()),
        stream: true,
        max_tokens: Some(512),
        thinking_budget_tokens: None,
    };
    let (req, _reg) = build_llm_http_request(&cfg, &multi_belief).unwrap();
    assert_eq!(req.url, "https://api.minimaxi.com/anthropic/v1/messages");
    let messages = req.body["messages"].as_array().unwrap();
    assert_eq!(messages.len(), 3, "must alternate user -> assistant(tool_use) -> user(tool_result)");
    assert_eq!(messages[0]["role"], "user");
    assert!(messages[0]["content"][0]["text"]
        .as_str()
        .unwrap()
        .contains("[Compacted conversation summary]"));
    assert_eq!(messages[1]["role"], "assistant");
    assert_eq!(messages[1]["content"][0]["type"], "tool_use");
    assert_eq!(messages[1]["content"][0]["id"], "call_mm_1");
    assert_eq!(messages[1]["content"][0]["name"], "read_file");
    assert_eq!(messages[2]["role"], "user");
    let tool_results = messages[2]["content"].as_array().unwrap();
    assert_eq!(tool_results.len(), 1, "duplicate call_id must be deduplicated");
    assert_eq!(tool_results[0]["type"], "tool_result");
    assert_eq!(tool_results[0]["tool_use_id"], "call_mm_1");
    assert!(tool_results[0]["content"].as_str().unwrap().contains("2.0.0"));
}

#[test]
fn preserves_anthropic_inline_tool_input_and_openai_responses_output_item_done() {
    let belief = sample_belief("inspect");
    // 1. Anthropic inline `content_block_start.content_block.input` without `input_json_delta`
    let ant_inline_sse = [
        r#"data: {"type":"message_start","message":{"usage":{"input_tokens":80,"output_tokens":0}}}"#,
        r#"data: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"tu_in","name":"read_file","input":{"path":"README.md"}}}"#,
        r#"data: {"type":"content_block_stop","index":0}"#,
        r#"data: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":18}}"#,
    ]
    .join("\n");
    let ant_out = parse_llm_http_response(
        "anthropic",
        "claude-sonnet-4-6",
        0,
        &belief,
        "text/event-stream",
        &ant_inline_sse,
    )
    .unwrap();
    match ant_out.proposal {
        Proposal::InvokeAction(act) => {
            assert_eq!(act.id, "tu_in");
            assert_eq!(act.kind, "read_file");
            assert_eq!(act.params["path"], "README.md");
        }
        other => panic!("expected InvokeAction, got {other:?}"),
    }

    // 2. OpenAI Responses `response.output_item.done` without `function_call_arguments.done`
    let resp_done_sse = [
        r#"data: {"type":"response.output_item.added","output_index":0,"item":{"type":"function_call","id":"fc_0","call_id":"call_r_done","name":"read_file","arguments":""}}"#,
        r#"data: {"type":"response.output_item.done","output_index":0,"item":{"type":"function_call","id":"fc_0","call_id":"call_r_done","name":"read_file","arguments":"{\"path\":\"Cargo.toml\"}","status":"completed"}}"#,
        r#"data: {"type":"response.completed","response":{"status":"completed","usage":{"input_tokens":400,"output_tokens":25,"input_tokens_details":{"cached_tokens":100}}}}"#,
    ]
    .join("\n");
    let resp_out = parse_llm_http_response(
        "openai-responses",
        "gpt-5",
        0,
        &belief,
        "text/event-stream",
        &resp_done_sse,
    )
    .unwrap();
    match resp_out.proposal {
        Proposal::InvokeAction(act) => {
            assert_eq!(act.id, "call_r_done");
            assert_eq!(act.params["path"], "Cargo.toml");
        }
        other => panic!("expected InvokeAction, got {other:?}"),
    }
}

#[test]
fn sota_tool_registry_exposes_coding_tools_and_keeps_ask_user_opt_in() {
    let base_belief = sample_belief("inspect workspace");
    let default_reg = DynamicToolRegistry::from_belief(&base_belief);
    let default_names: Vec<String> = default_reg
        .to_openai_tools()
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|t| t["function"]["name"].as_str().map(str::to_string))
        .collect();
    for expected in [
        "list_dir",
        "read_file",
        "grep_search",
        "glob_files",
        "edit_file",
        "apply_patch",
        "write_file",
        "bash",
    ] {
        assert!(
            default_names.iter().any(|n| n == expected),
            "missing default SOTA tool `{expected}` in {default_names:?}"
        );
    }
    assert!(
        !default_names.iter().any(|n| n == "ask_user"),
        "ask_user must NOT be exposed by default"
    );

    // Explicit opt-in exposes ask_user as ExternalMutating
    let mut ask_belief = sample_belief("clarify requirements");
    ask_belief.projected_context["enable_ask_user"] = serde_json::json!(true);
    let ask_reg = DynamicToolRegistry::from_belief(&ask_belief);
    let ask_names: Vec<String> = ask_reg
        .to_openai_tools()
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|t| t["function"]["name"].as_str().map(str::to_string))
        .collect();
    assert!(ask_names.iter().any(|n| n == "ask_user"));
    let act = ask_reg.resolve_wire_action(
        "call_ask_1".into(),
        "ask_user",
        serde_json::json!({ "question": "Proceed?" }),
    );
    assert_eq!(act.effect_class, ActionEffectClass::ExternalMutating);

    // Outcome grader stays strictly read-only even if enable_ask_user is set
    let mut grader_belief = sample_belief("grade outcome");
    grader_belief.projected_context["outcome_grader_mode"] = serde_json::json!(true);
    grader_belief.projected_context["enable_ask_user"] = serde_json::json!(true);
    let grader_reg = DynamicToolRegistry::from_belief(&grader_belief);
    let grader_names: Vec<String> = grader_reg
        .to_openai_tools()
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|t| t["function"]["name"].as_str().map(str::to_string))
        .collect();
    assert_eq!(
        grader_names,
        vec!["list_dir", "read_file", "grep_search", "glob_files"]
    );
}
