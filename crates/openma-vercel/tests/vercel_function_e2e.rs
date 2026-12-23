use std::sync::Arc;

use openma_storage::sqlx_store::SqlxSqliteStorage;
use openma_vercel::{
    EchoOrCallProposer, VercelAppState, VercelStatelessStepHandler, build_vercel_router,
};
use tokio::net::TcpListener;

#[tokio::test]
async fn vercel_stateless_function_handles_http_ingress_cold_hibernation_and_cron_resume() {
    let store = Arc::new(
        SqlxSqliteStorage::connect("sqlite::memory:")
            .await
            .expect("sqlite store"),
    );
    let handler = Arc::new(VercelStatelessStepHandler::new(
        store.clone(),
        Arc::new(EchoOrCallProposer),
        "vercel-fn-iad1",
    ));
    let app = build_vercel_router(VercelAppState {
        store,
        step_handler: handler,
        workspace_id: "ws_vercel".to_string(),
    });

    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let addr = listener.local_addr().expect("addr");
    let server = tokio::spawn(async move {
        axum::serve(listener, app).await.expect("serve");
    });

    let base = format!("http://{addr}");
    let client = reqwest::Client::new();

    // 1. Health check
    let health: serde_json::Value = client
        .get(format!("{base}/healthz"))
        .send()
        .await
        .expect("healthz")
        .json()
        .await
        .expect("json");
    assert_eq!(health["runtime"], "openma-vercel");

    // 2. Create session
    let create_res = client
        .post(format!("{base}/v1/sessions"))
        .json(&serde_json::json!({
            "session_id": "sess_v_1",
            "agent_id": "agt_v",
            "title": "Vercel Serverless Session"
        }))
        .send()
        .await
        .expect("create session");
    assert_eq!(create_res.status(), 201);

    // 3. Append user message triggering an external tool call -> Cold Hibernation on cron tick #1
    let ev1_res = client
        .post(format!("{base}/v1/sessions/sess_v_1/events"))
        .json(&serde_json::json!({
            "event_id": "ev_v_in_1",
            "event_type": "user.message",
            "dedupe_key": "v_in_1",
            "payload": { "text": "/call weather Tokyo" },
            "is_user_input": true
        }))
        .send()
        .await
        .expect("append user msg");
    assert_eq!(ev1_res.status(), 201);

    let tick1: serde_json::Value = client
        .post(format!("{base}/internal/vercel/cron-tick"))
        .json(&serde_json::json!({ "max_threads": 4 }))
        .send()
        .await
        .expect("cron tick 1")
        .json()
        .await
        .expect("tick1 json");
    assert_eq!(tick1["scanned"], 1);
    assert_eq!(tick1["parked_cold"], 1);
    assert_eq!(tick1["settled"], 0);

    // 4. External worker posts user.custom_tool_result -> atomically wakes Cold Hibernation!
    let tool_res = client
        .post(format!("{base}/v1/sessions/sess_v_1/events"))
        .json(&serde_json::json!({
            "event_id": "ev_v_tool_res_1",
            "event_type": "user.custom_tool_result",
            "dedupe_key": "v_tool_res_1",
            "payload": { "call_id": "vercel_call_seq_1", "output": { "temp_c": 22 } },
            "is_user_input": false
        }))
        .send()
        .await
        .expect("append tool result");
    assert_eq!(tool_res.status(), 201);
    let tool_res_body: serde_json::Value = tool_res.json().await.expect("tool_res_body");
    assert_eq!(tool_res_body["head"]["phase"], "idle");
    assert_eq!(tool_res_body["head"]["ready_kind"], "immediate");

    // 5. Cron tick #2 resumes statelessly in a fresh invocation and settles the turn!
    let tick2: serde_json::Value = client
        .post(format!("{base}/internal/vercel/cron-tick"))
        .json(&serde_json::json!({ "max_threads": 4 }))
        .send()
        .await
        .expect("cron tick 2")
        .json()
        .await
        .expect("tick2 json");
    assert_eq!(tick2["scanned"], 1);
    assert_eq!(tick2["settled"], 1);

    // 6. Verify complete EventLog sequence (4 contiguous events)
    let events_body: serde_json::Value = client
        .get(format!("{base}/v1/sessions/sess_v_1/events"))
        .send()
        .await
        .expect("list events")
        .json()
        .await
        .expect("events json");
    let data = events_body["data"].as_array().expect("events array");
    assert_eq!(data.len(), 4);
    assert_eq!(data[0]["event_type"], "user.message");
    assert_eq!(data[1]["event_type"], "agent.custom_tool_use");
    assert_eq!(data[2]["event_type"], "user.custom_tool_result");
    assert_eq!(data[3]["event_type"], "agent.message");
    assert_eq!(data[3]["payload"]["tool_output"]["temp_c"], 22);

    server.abort();
}
