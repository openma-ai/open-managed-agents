use std::sync::Arc;
use std::time::Duration;

use futures_util::StreamExt;
use openma_host::api::{AppState, build_router};
use openma_host::auth::ApiKeyAuthShell;
use openma_storage::sqlx_store::SqlxSqliteStorage;

async fn spawn_test_server() -> (String, String) {
    let storage = Arc::new(
        SqlxSqliteStorage::connect("sqlite::memory:")
            .await
            .expect("sqlite::memory:"),
    );
    let api_key = "oma_e2e_secret_key".to_string();
    let auth = Arc::new(ApiKeyAuthShell::new().with_key(&api_key, "ws_e2e", "user_1"));
    let app = build_router(AppState::new(storage, auth));

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind ephemeral port");
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    (format!("http://{addr}"), api_key)
}

#[tokio::test]
async fn live_http_auth_idempotency_and_sse_watermark_stream_e2e() {
    let (base, api_key) = spawn_test_server().await;
    let client = reqwest::Client::new();

    // 1. Public healthz works; /v1/agents requires auth
    let health: serde_json::Value = client
        .get(format!("{base}/healthz"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(health["status"], "ok");
    assert!(
        health["capabilities"]["llm"]
            .as_array()
            .unwrap()
            .contains(&serde_json::json!("anthropic"))
    );
    assert!(
        health["capabilities"]["db"]
            .as_array()
            .unwrap()
            .contains(&serde_json::json!("sqlite"))
    );
    let default_provider = health["capabilities"]["default_llm"]["provider"]
        .as_str()
        .unwrap()
        .to_string();
    let default_model = health["capabilities"]["default_llm"]["model"]
        .as_str()
        .unwrap()
        .to_string();

    let unauth = client
        .get(format!("{base}/v1/agents"))
        .send()
        .await
        .unwrap();
    assert_eq!(unauth.status(), 401);

    // 1b. Omitting provider/model inherits preset default LLM automatically
    let default_agent: serde_json::Value = client
        .post(format!("{base}/v1/agents"))
        .header("x-api-key", &api_key)
        .json(&serde_json::json!({ "name": "Preset Default Agent" }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(default_agent["provider"], default_provider);
    assert_eq!(default_agent["model"], default_model);

    // 2. Create Agent & Session via x-api-key
    let agent: serde_json::Value = client
        .post(format!("{base}/v1/agents"))
        .header("x-api-key", &api_key)
        .json(&serde_json::json!({
            "name": "Stage1 Rust Agent",
            "provider": "anthropic",
            "model": "claude-sonnet-4",
            "harness": "default"
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let agent_id = agent["agent_id"].as_str().unwrap().to_string();

    let session: serde_json::Value = client
        .post(format!("{base}/v1/sessions"))
        .header("x-api-key", &api_key)
        .json(&serde_json::json!({ "agent_id": agent_id }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let session_id = session["session_id"].as_str().unwrap().to_string();

    // 3. Append user event #1 with Idempotency-Key -> replay returns exact same response; mismatch -> 409
    let ev_body = serde_json::json!({
        "thread_id": "main",
        "events": [{ "type": "user.message", "payload": { "text": "hello v2" } }]
    });
    let r1 = client
        .post(format!("{base}/v1/sessions/{session_id}/events"))
        .header("x-api-key", &api_key)
        .header("idempotency-key", "idem_key_001")
        .json(&ev_body)
        .send()
        .await
        .unwrap();
    assert_eq!(r1.status(), 201);
    let body1: serde_json::Value = r1.json().await.unwrap();
    assert_eq!(body1["head"]["applied_seq"], 1);
    assert_eq!(body1["head"]["ready_kind"], "immediate");

    let r1_replay = client
        .post(format!("{base}/v1/sessions/{session_id}/events"))
        .header("x-api-key", &api_key)
        .header("idempotency-key", "idem_key_001")
        .json(&ev_body)
        .send()
        .await
        .unwrap();
    assert_eq!(r1_replay.status(), 201);
    assert_eq!(
        r1_replay.headers().get("idempotency-replayed").unwrap(),
        "true"
    );
    let body1_replay: serde_json::Value = r1_replay.json().await.unwrap();
    assert_eq!(body1_replay["events"][0]["event_id"], body1["events"][0]["event_id"]);

    let r1_conflict = client
        .post(format!("{base}/v1/sessions/{session_id}/events"))
        .header("x-api-key", &api_key)
        .header("idempotency-key", "idem_key_001")
        .json(&serde_json::json!({
            "thread_id": "main",
            "events": [{ "type": "user.message", "payload": { "text": "DIFFERENT PAYLOAD" } }]
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(r1_conflict.status(), 409);

    // 4. Open live SSE stream -> receives replayed event #1, then receives live broadcast event #2!
    let sse_resp = client
        .get(format!("{base}/v1/sessions/{session_id}/stream"))
        .header("x-api-key", &api_key)
        .send()
        .await
        .unwrap();
    assert_eq!(sse_resp.status(), 200);
    let mut byte_stream = sse_resp.bytes_stream();

    // First chunk contains replayed event #1
    let first_chunk = tokio::time::timeout(Duration::from_secs(3), byte_stream.next())
        .await
        .expect("sse replay timeout")
        .expect("stream open")
        .expect("valid bytes");
    let first_text = String::from_utf8_lossy(&first_chunk);
    assert!(first_text.contains("hello v2"), "expected replay in SSE: {first_text}");

    // Post event #2 while SSE stream is open
    let r2 = client
        .post(format!("{base}/v1/sessions/{session_id}/events"))
        .header("x-api-key", &api_key)
        .json(&serde_json::json!({
            "thread_id": "main",
            "events": [{ "type": "user.message", "payload": { "text": "live steer #2" } }]
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(r2.status(), 201);

    // Live SSE chunk must arrive immediately via doorbell!
    let second_chunk = tokio::time::timeout(Duration::from_secs(3), byte_stream.next())
        .await
        .expect("sse live timeout")
        .expect("stream open")
        .expect("valid bytes");
    let second_text = String::from_utf8_lossy(&second_chunk);
    assert!(
        second_text.contains("live steer #2"),
        "expected live broadcast event in SSE: {second_text}"
    );

    // 5. Server-authoritative opaque CMA `cursor` / `page` skips already-seen events
    let page_all: serde_json::Value = client
        .get(format!("{base}/v1/sessions/{session_id}/events"))
        .header("x-api-key", &api_key)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(page_all["data"].as_array().unwrap().len(), 2);
    assert_eq!(page_all["has_more"], false);
    let cursor = page_all["cursor"].as_str().expect("server opaque cursor");
    assert!(cursor.starts_with("oma_p1_"));

    let delta: serde_json::Value = client
        .get(format!("{base}/v1/sessions/{session_id}/events?page={cursor}"))
        .header("x-api-key", &api_key)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(delta["data"].as_array().unwrap().len(), 0);
}
