use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use futures_util::StreamExt;
use openma_host::api::{AppState, build_router};
use openma_host::auth::ApiKeyAuthShell;
use openma_host::brain::{BrainConfig, BrainRunner};
use openma_host::model_port::DefaultModelPort;
use openma_storage::sqlx_store::SqlxSqliteStorage;

#[tokio::test]
async fn live_local_harness_runs_full_pomdp_episode_with_real_sandbox_tools_and_sse() {
    let storage = Arc::new(SqlxSqliteStorage::connect("sqlite::memory:").await.unwrap());
    let api_key = "oma_harness_trial_key";
    let auth = Arc::new(ApiKeyAuthShell::new().with_key(api_key, "ws_trial", "op_1"));
    let state = AppState::new(storage.clone(), auth);

    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let workdir = std::env::temp_dir().join(format!("openma-v2-trial-test-{stamp}"));

    let brain = Arc::new(BrainRunner::new(
        storage,
        state.doorbell.clone(),
        state.brain_wake.clone(),
        Arc::new(DefaultModelPort::new()),
        BrainConfig {
            owner_id: "brain_test_1".to_string(),
            workdir_root: workdir.clone(),
            ..BrainConfig::default()
        },
    ));
    let (shutdown_tx, shutdown_rx) = tokio::sync::oneshot::channel::<()>();
    let brain_task = tokio::spawn(brain.run_until(async move {
        let _ = shutdown_rx.await;
    }));

    let app = build_router(state);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let server_task = tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });

    let base = format!("http://{addr}");
    let client = reqwest::Client::new();

    let agent: serde_json::Value = client
        .post(format!("{base}/v1/agents"))
        .header("x-api-key", api_key)
        .json(&serde_json::json!({
            "name": "Local Trial Agent",
            "provider": "local-demo",
            "model": "local-demo-v2",
            "harness": "default"
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let agent_id = agent["agent_id"].as_str().unwrap();

    let session: serde_json::Value = client
        .post(format!("{base}/v1/sessions"))
        .header("x-api-key", api_key)
        .json(&serde_json::json!({ "agent_id": agent_id }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let session_id = session["session_id"].as_str().unwrap().to_string();

    // Open SSE stream first
    let sse_resp = client
        .get(format!("{base}/v1/sessions/{session_id}/stream"))
        .header("x-api-key", api_key)
        .send()
        .await
        .unwrap();
    assert_eq!(sse_resp.status(), 200);
    let mut stream = sse_resp.bytes_stream();

    // Trigger user prompt
    let res = client
        .post(format!("{base}/v1/sessions/{session_id}/events"))
        .header("x-api-key", api_key)
        .json(&serde_json::json!({
            "thread_id": "main",
            "events": [{ "type": "user.message", "payload": { "text": "verify local v2 harness" } }]
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 201);

    // Collect live SSE events until session.status_idle
    let mut seen_types = Vec::new();
    let mut buf = String::new();
    let mut finished = false;
    while !finished {
        let chunk = tokio::time::timeout(Duration::from_secs(10), stream.next())
            .await
            .expect("SSE timeout")
            .expect("stream chunk")
            .expect("bytes");
        buf.push_str(&String::from_utf8_lossy(&chunk));
        while let Some(pos) = buf.find("\n\n") {
            let block = buf[..pos].to_string();
            buf = buf[pos + 2..].to_string();
            for line in block.lines() {
                if let Some(data) = line.strip_prefix("data:") {
                    let ev: serde_json::Value = serde_json::from_str(data.trim()).unwrap();
                    let et = ev["event_type"].as_str().unwrap().to_string();
                    if et == "session.status_idle" {
                        assert_eq!(ev["payload"]["env_state"], "Tombstoned");
                        finished = true;
                    }
                    seen_types.push(et);
                }
            }
        }
    }

    assert!(seen_types.contains(&"user.message".to_string()));
    assert!(seen_types.contains(&"session.status_running".to_string()));
    assert!(seen_types.contains(&"agent.tool_use".to_string()));
    assert!(seen_types.contains(&"agent.tool_result".to_string()));
    assert!(seen_types.contains(&"agent.message".to_string()));
    assert!(seen_types.contains(&"session.status_idle".to_string()));

    // Verify real file created on disk by write_file inside isolated sandbox
    let report = workdir
        .join(format!("{session_id}_main"))
        .join("harness_trial_report.txt");
    let content = std::fs::read_to_string(&report).expect("harness_trial_report.txt written");
    assert!(content.contains("verify local v2 harness"));

    // Wait briefly for CAS #5 settle_thread to finish after idle publish
    tokio::time::sleep(Duration::from_millis(50)).await;
    let head: serde_json::Value = client
        .get(format!("{base}/v1/sessions/{session_id}/threads/main"))
        .header("x-api-key", api_key)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(head["phase"], "idle");
    assert_eq!(head["ready_kind"], "none");
    assert_eq!(head["consumed_input_seq"], head["last_input_seq"]);
    assert_eq!(head["settled_seq"], head["applied_seq"]);
    assert_eq!(head["calls_settled_seq"], head["applied_seq"]);

    let _ = shutdown_tx.send(());
    let _ = brain_task.await;
    server_task.abort();
    let _ = std::fs::remove_dir_all(&workdir);
}
