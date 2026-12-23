use std::sync::Arc;
use std::time::Duration;

use openma_bond_matter::SqlxSqliteMatterStore;
use openma_core::pomdp::{Action, ActionEffectClass, Observation};
use openma_host::api::{AppState, build_router};
use openma_host::auth::ApiKeyAuthShell;
use openma_host::bond_adapters::{
    CodeModeBondPortAdapter, LocalLogMatterClient, MatterBondPortAdapter,
    RemoteEnvironmentBondFactory,
};
use openma_host::ports::EnvironmentBondFactory;
use openma_storage::StoragePort;
use openma_storage::sqlx_store::SqlxSqliteStorage;
use tokio::net::TcpListener;

#[tokio::test]
async fn rust_host_drives_live_typescript_env_bond_ts_over_http_cri_protocol() {
    // Spawn the real Node `bonds/env-bond-ts` sidecar on an ephemeral loopback port!
    let mut child = tokio::process::Command::new("node")
        .arg("../../bonds/env-bond-ts/src/cli.mjs")
        .env("ENV_BOND_PORT", "0")
        .env("ENV_BOND_PROVIDER", "ts-e2b-sidecar")
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .expect("spawn bonds/env-bond-ts node sidecar");

    let stdout = child.stdout.take().expect("stdout");
    let mut reader = tokio::io::BufReader::new(stdout);
    let mut ready_line = String::new();
    tokio::time::timeout(
        Duration::from_secs(5),
        tokio::io::AsyncBufReadExt::read_line(&mut reader, &mut ready_line),
    )
    .await
    .expect("timeout waiting for env-bond-ts ready line")
    .expect("read ready line");

    let ready_json: serde_json::Value =
        serde_json::from_str(ready_line.trim()).expect("parse ready JSON");
    let url = ready_json["url"].as_str().expect("sidecar url");

    // Drive the live TS Environment Bond strictly through Rust's narrow EnvironmentBondFactory port!
    let factory = RemoteEnvironmentBondFactory::new(url);
    let mut session = factory
        .provision_and_claim("sess_rust_ts", "main")
        .expect("provision session");

    let obs_write = session
        .step_async(
            &Action {
                id: "act_w1".to_string(),
                kind: "write_file".to_string(),
                effect_class: ActionEffectClass::Pragmatic,
                estimated_cost_picodollars: 10,
                params: serde_json::json!({
                    "path": "cross_lang.txt",
                    "content": "Rust Kernel -> TS Environment Bond OK!"
                }),
            },
            Duration::from_secs(5),
        )
        .await;
    match obs_write {
        Observation::Deterministic { payload, .. } => assert_eq!(payload["ok"], true),
        other => panic!("expected Deterministic write_file, got {other:?}"),
    }
    assert_eq!(session.lease_epoch(), 1);
    assert_eq!(session.lease_state_label(), "Active");

    let obs_read = session
        .step_async(
            &Action {
                id: "act_r1".to_string(),
                kind: "read_file".to_string(),
                effect_class: ActionEffectClass::Epistemic,
                estimated_cost_picodollars: 5,
                params: serde_json::json!({ "path": "cross_lang.txt" }),
            },
            Duration::from_secs(5),
        )
        .await;
    match obs_read {
        Observation::Deterministic { payload, .. } => {
            assert_eq!(payload["content"], "Rust Kernel -> TS Environment Bond OK!");
        }
        other => panic!("expected Deterministic read_file, got {other:?}"),
    }

    // Timeout on TS bridge returns fail-closed Observation::Ambiguous
    let obs_timeout = session
        .step_async(
            &Action {
                id: "act_t1".to_string(),
                kind: "bash".to_string(),
                effect_class: ActionEffectClass::Pragmatic,
                estimated_cost_picodollars: 5,
                params: serde_json::json!({ "command": "__timeout__", "timeout_ms": 50 }),
            },
            Duration::from_secs(5),
        )
        .await;
    assert!(matches!(obs_timeout, Observation::Ambiguous { .. }));

    session.release_and_tombstone().expect("tombstone");
    assert_eq!(session.lease_state_label(), "Tombstoned");
    let _ = child.kill().await;
}

#[tokio::test]
async fn openma_host_http_wires_code_mode_and_matter_bonds_behind_narrow_ports() {
    let sqlite = Arc::new(
        SqlxSqliteStorage::connect("sqlite::memory:")
            .await
            .expect("sqlite"),
    );
    let matter_store = Arc::new(
        SqlxSqliteMatterStore::from_pool(sqlite.pool().clone())
            .await
            .expect("matter store"),
    );
    let storage: Arc<dyn StoragePort> = sqlite;
    let auth = Arc::new(ApiKeyAuthShell::new().with_key("oma_test", "ws_bonds", "op"));
    let state = AppState::new(storage.clone(), auth)
        .with_code_mode_port(Arc::new(CodeModeBondPortAdapter::new(storage.clone())))
        .with_matter_port(Arc::new(MatterBondPortAdapter::new(
            storage,
            matter_store,
            Arc::new(LocalLogMatterClient),
        )));

    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let addr = listener.local_addr().unwrap();
    let server = tokio::spawn(async move {
        axum::serve(listener, build_router(state)).await.unwrap();
    });
    let base = format!("http://{addr}");
    let client = reqwest::Client::new();

    // 1. Matter Bond inbound webhook -> creates session + appends user.message idempotently
    let m1: serde_json::Value = client
        .post(format!("{base}/v1/bonds/matter/inbound"))
        .header("x-api-key", "oma_test")
        .json(&serde_json::json!({
            "platform": "slack",
            "external_thread_id": "C01_T99",
            "external_msg_id": "ts_100",
            "sender_id": "U42",
            "text": "run nightly check"
        }))
        .send()
        .await
        .expect("matter 1")
        .json()
        .await
        .expect("m1 json");
    assert!(m1.get("Appended").is_some(), "expected Appended, got {m1}");
    let session_id = m1["Appended"]["binding"]["session_id"]
        .as_str()
        .expect("session_id");

    // Duplicate webhook -> Deduplicated
    let m2: serde_json::Value = client
        .post(format!("{base}/v1/bonds/matter/inbound"))
        .header("x-api-key", "oma_test")
        .json(&serde_json::json!({
            "platform": "slack",
            "external_thread_id": "C01_T99",
            "external_msg_id": "ts_100",
            "sender_id": "U42",
            "text": "run nightly check"
        }))
        .send()
        .await
        .expect("matter 2")
        .json()
        .await
        .expect("m2 json");
    assert!(
        m2.get("Deduplicated").is_some(),
        "expected Deduplicated, got {m2}"
    );

    // 2. Durable code_mode run over HTTP -> parks Cold for step 1 -> step result -> completes!
    let script = "let res = call(\"custom::check_health\", {\"target\": \"api\"})\nreturn {\"ok\": \"$res.ok\"}";
    let cm1: serde_json::Value = client
        .post(format!("{base}/v1/bonds/code-mode/runs"))
        .header("x-api-key", "oma_test")
        .json(&serde_json::json!({
            "session_id": session_id,
            "run_id": "run_http_1",
            "script": script,
            "expected_epoch": 0
        }))
        .send()
        .await
        .expect("cm1")
        .json()
        .await
        .expect("cm1 json");
    let call_id = cm1["ParkedForStep"]["step"]["call_id"]
        .as_str()
        .expect("call_id");
    assert_eq!(call_id, "code:run_http_1:step:1");

    // Post isomorphic user.custom_tool_result via standard CMA /v1/sessions/{id}/events
    let res_ev = client
        .post(format!("{base}/v1/sessions/{session_id}/events"))
        .header("x-api-key", "oma_test")
        .json(&serde_json::json!({
            "events": [{
                "type": "user.custom_tool_result",
                "payload": { "call_id": call_id, "status": "ok", "output": { "ok": true } }
            }]
        }))
        .send()
        .await
        .expect("post tool result");
    assert_eq!(res_ev.status(), 201);

    // Resume durable code_mode run on epoch 1 -> replays step 1 in 0ms and completes!
    let cm2: serde_json::Value = client
        .post(format!("{base}/v1/bonds/code-mode/runs"))
        .header("x-api-key", "oma_test")
        .json(&serde_json::json!({
            "session_id": session_id,
            "run_id": "run_http_1",
            "script": script,
            "expected_epoch": 1
        }))
        .send()
        .await
        .expect("cm2")
        .json()
        .await
        .expect("cm2 json");
    assert_eq!(cm2["Completed"]["replayed_steps"], 1);
    assert_eq!(cm2["Completed"]["output"]["ok"], true);

    server.abort();
}
