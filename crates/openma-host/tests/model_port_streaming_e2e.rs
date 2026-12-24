use std::sync::{Arc, Mutex};

use axum::extract::State;
use axum::http::header;
use axum::response::IntoResponse;
use axum::routing::post;
use axum::{Json, Router};
use openma_core::bonds::ModelDescriptor;
use openma_core::pomdp::{ActionEffectClass, Belief, Budget, Proposal};
use openma_host::model_port::{DefaultModelPort, ModelDelta, ModelPort, ProviderOverrides};
use tokio::net::TcpListener;

fn sample_belief() -> Belief {
    Belief {
        thread_id: "main".to_string(),
        history_watermark: 1,
        active_options: vec![],
        ambiguous_unreconciled: false,
        projected_context: serde_json::json!({ "last_user_prompt": "read Cargo.toml" }),
        remaining_budget: Budget::new(8, 1_000_000),
    }
}

#[tokio::test]
async fn streaming_model_port_verifies_anthropic_openai_and_gemini_sse_and_prompt_cache() {
    let captured_anthropic_req: Arc<Mutex<Option<serde_json::Value>>> = Arc::new(Mutex::new(None));
    let cap_clone = captured_anthropic_req.clone();

    let app = Router::new()
        // Mock Anthropic SSE endpoint emitting prompt cache usage + incremental tool_use JSON
        .route(
            "/v1/messages",
            post(
                |State(cap): State<Arc<Mutex<Option<serde_json::Value>>>>,
                 Json(body): Json<serde_json::Value>| async move {
                    *cap.lock().unwrap() = Some(body);
                    let sse = concat!(
                        "event: message_start\n",
                        "data: {\"type\":\"message_start\",\"message\":{\"usage\":{\"input_tokens\":500,\"cache_read_input_tokens\":420,\"cache_creation_input_tokens\":80}}}\n\n",
                        "event: content_block_start\n",
                        "data: {\"type\":\"content_block_start\",\"index\":0,\"content_block\":{\"type\":\"tool_use\",\"id\":\"toolu_ant_1\",\"name\":\"read_file\"}}\n\n",
                        "event: content_block_delta\n",
                        "data: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"input_json_delta\",\"partial_json\":\"{\\\"path\\\":\"}}\n\n",
                        "event: content_block_delta\n",
                        "data: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"input_json_delta\",\"partial_json\":\"\\\"Cargo.toml\\\"}\"}}\n\n",
                        "event: message_delta\n",
                        "data: {\"type\":\"message_delta\",\"usage\":{\"output_tokens\":22}}\n\n",
                    );
                    ([(header::CONTENT_TYPE, "text/event-stream")], sse).into_response()
                },
            ),
        )
        // Mock OpenAI SSE endpoint emitting text token deltas + cached token usage
        .route(
            "/v1/chat/completions",
            post(|| async {
                let sse = concat!(
                    "data: {\"choices\":[{\"delta\":{\"content\":\"Hello \"}}]}\n\n",
                    "data: {\"choices\":[{\"delta\":{\"content\":\"OpenMA v2!\"}}]}\n\n",
                    "data: {\"choices\":[],\"usage\":{\"prompt_tokens\":300,\"completion_tokens\":14,\"prompt_tokens_details\":{\"cached_tokens\":256}}}\n\n",
                    "data: [DONE]\n\n",
                );
                ([(header::CONTENT_TYPE, "text/event-stream")], sse).into_response()
            }),
        )
        // Mock Gemini SSE endpoint emitting functionCall + cachedContentTokenCount
        .route(
            "/v1beta/models/{model_action}",
            post(|| async {
                let sse = concat!(
                    "data: {\"candidates\":[{\"content\":{\"parts\":[{\"functionCall\":{\"name\":\"list_dir\",\"args\":{\"path\":\".\"}}}]}}],\"usageMetadata\":{\"promptTokenCount\":210,\"candidatesTokenCount\":19,\"cachedContentTokenCount\":180}}\n\n",
                );
                ([(header::CONTENT_TYPE, "text/event-stream")], sse).into_response()
            }),
        )
        .with_state(cap_clone);

    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind mock");
    let addr = listener.local_addr().unwrap();
    let server = tokio::spawn(async move {
        axum::serve(listener, app).await.unwrap();
    });

    let base = format!("http://{addr}");
    let port = DefaultModelPort::with_overrides(ProviderOverrides {
        anthropic_api_key: Some("ant_test".to_string()),
        anthropic_base_url: Some(base.clone()),
        openai_api_key: Some("oai_test".to_string()),
        openai_base_url: Some(format!("{base}/v1")),
        gemini_api_key: Some("gem_test".to_string()),
        gemini_base_url: Some(base.clone()),
    });
    let belief = sample_belief();

    // 1. Anthropic SSE + Prompt Cache breakpoints + streamed tool_use
    let mut ant_deltas = Vec::new();
    let ant_out = port
        .select_next_streaming(
            &ModelDescriptor {
                provider: "anthropic".to_string(),
                model: "claude-sonnet-4-6".to_string(),
                provider_config_id: None,
            },
            &belief,
            0,
            &mut |d| ant_deltas.push(d),
        )
        .await
        .expect("anthropic stream");
    assert_eq!(ant_out.input_tokens, 500);
    assert_eq!(ant_out.output_tokens, 22);
    assert_eq!(ant_out.cache_read_input_tokens, 420);
    assert_eq!(ant_out.cache_creation_input_tokens, 80);
    assert_eq!(ant_deltas.len(), 2);
    match ant_out.proposal {
        Proposal::InvokeAction(act) => {
            assert_eq!(act.id, "toolu_ant_1");
            assert_eq!(act.kind, "read_file");
            assert_eq!(act.effect_class, ActionEffectClass::Epistemic);
            assert_eq!(act.params["path"], "Cargo.toml");
        }
        other => panic!("expected InvokeAction, got {other:?}"),
    }
    // Verify Prompt Cache cache_control breakpoints were sent on system prompt and final tool!
    let ant_req = captured_anthropic_req.lock().unwrap().clone().expect("req");
    assert_eq!(ant_req["stream"], true);
    assert_eq!(ant_req["system"][0]["cache_control"]["type"], "ephemeral");
    let tools = ant_req["tools"].as_array().expect("tools array");
    assert_eq!(
        tools.last().unwrap()["cache_control"]["type"],
        "ephemeral"
    );

    // 2. OpenAI SSE text token streaming + cached token accounting
    let mut oai_deltas = Vec::new();
    let oai_out = port
        .select_next_streaming(
            &ModelDescriptor {
                provider: "openai".to_string(),
                model: "gpt-4.1".to_string(),
                provider_config_id: None,
            },
            &belief,
            0,
            &mut |d| oai_deltas.push(d),
        )
        .await
        .expect("openai stream");
    assert_eq!(
        oai_deltas,
        vec![
            ModelDelta::TextDelta("Hello ".to_string()),
            ModelDelta::TextDelta("OpenMA v2!".to_string()),
        ]
    );
    assert_eq!(oai_out.input_tokens, 300);
    assert_eq!(oai_out.output_tokens, 14);
    assert_eq!(oai_out.cache_read_input_tokens, 256);
    match oai_out.proposal {
        Proposal::Terminate { output } => assert_eq!(output["text"], "Hello OpenMA v2!"),
        other => panic!("expected Terminate, got {other:?}"),
    }

    // 3. Gemini SSE functionCall + cachedContentTokenCount
    let mut gem_deltas = Vec::new();
    let gem_out = port
        .select_next_streaming(
            &ModelDescriptor {
                provider: "gemini".to_string(),
                model: "gemini-2.5-pro".to_string(),
                provider_config_id: None,
            },
            &belief,
            0,
            &mut |d| gem_deltas.push(d),
        )
        .await
        .expect("gemini stream");
    assert_eq!(gem_out.input_tokens, 210);
    assert_eq!(gem_out.output_tokens, 19);
    assert_eq!(gem_out.cache_read_input_tokens, 180);
    assert!(
        gem_deltas
            .iter()
            .any(|d| matches!(d, ModelDelta::ToolInputDelta { name, .. } if name == "list_dir"))
    );
    assert!(
        gem_deltas
            .iter()
            .any(|d| matches!(d, ModelDelta::ToolCallReady(act) if act.kind == "list_dir"))
    );
    match gem_out.proposal {
        Proposal::InvokeAction(act) => {
            assert_eq!(act.kind, "list_dir");
            assert_eq!(act.effect_class, ActionEffectClass::Epistemic);
            assert_eq!(act.params["path"], ".");
        }
        other => panic!("expected InvokeAction, got {other:?}"),
    }

    server.abort();
}
