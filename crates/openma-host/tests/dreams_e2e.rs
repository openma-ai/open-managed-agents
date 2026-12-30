//! End-to-end HTTP integration tests for Dreams Memory Consolidation (`INV-S32`, `INV-L32`).

use std::sync::Arc;

use openma_host::api::{AppState, build_router};
use openma_host::auth::ApiKeyAuthShell;
use openma_storage::sqlx_store::SqlxSqliteStorage;
use serde_json::json;

#[tokio::test]
async fn dreams_ilvm_consolidation_excludes_redacted_memories_and_enforces_fences_e2e() {
    let storage = Arc::new(
        SqlxSqliteStorage::connect("sqlite::memory:")
            .await
            .expect("sqlite in-memory"),
    );
    storage.migrate().await.expect("migrate v2 kernel");
    let auth = Arc::new(ApiKeyAuthShell::new().with_key("oma_drm_key", "ws_drm", "subj_drm"));
    let state = AppState::new(storage.clone(), auth);
    let app = build_router(state);

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind");
    let addr = listener.local_addr().unwrap();
    let srv = tokio::spawn(async move {
        axum::serve(listener, app).await.unwrap();
    });

    let base = format!("http://{addr}");
    let client = reqwest::Client::new();

    // 1. Seed source memory store with 1 live operational memory + 1 PII memory whose head version gets redacted (`INV-S12`)
    let src_store: serde_json::Value = client
        .post(format!("{base}/v1/memory-stores"))
        .header("x-api-key", "oma_drm_key")
        .json(&json!({ "name": "Ops Source Store" }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let src_store_id = src_store["store_id"].as_str().unwrap().to_string();

    let live_mem: serde_json::Value = client
        .post(format!("{base}/v1/memory-stores/{src_store_id}/memories"))
        .header("x-api-key", "oma_drm_key")
        .json(&json!({
            "path": "/ops/runbook.md",
            "content": "Always snapshot SQLite WAL before failover"
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(live_mem["memory"]["path"], "/ops/runbook.md");

    let pii_mem: serde_json::Value = client
        .post(format!("{base}/v1/memory-stores/{src_store_id}/memories"))
        .header("x-api-key", "oma_drm_key")
        .json(&json!({
            "path": "/secrets/pii.md",
            "content": "SENSITIVE_SSN_123_45_6789"
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let pii_ver_id = pii_mem["version"]["version_id"]
        .as_str()
        .unwrap()
        .to_string();
    let redact_resp = client
        .post(format!(
            "{base}/v1/memory-stores/{src_store_id}/versions/{pii_ver_id}/redact"
        ))
        .header("x-api-key", "oma_drm_key")
        .send()
        .await
        .unwrap();
    assert_eq!(redact_resp.status(), 200);

    // 2. Seed an agent + session + event so session excerpt synthesis is verified too
    let agt: serde_json::Value = client
        .post(format!("{base}/v1/agents"))
        .header("x-api-key", "oma_drm_key")
        .json(&json!({
            "name": "Dream SRE",
            "provider": "anthropic",
            "model": "local-demo"
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let agt_id = agt["agent_id"].as_str().unwrap().to_string();

    let sess: serde_json::Value = client
        .post(format!("{base}/v1/sessions"))
        .header("x-api-key", "oma_drm_key")
        .json(&json!({
            "agent_id": agt_id,
            "agent_version": 1,
            "config": { "title": "Failover Postmortem" }
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let sess_id = sess["session_id"].as_str().unwrap().to_string();

    let ev_resp = client
        .post(format!("{base}/v1/sessions/{sess_id}/events"))
        .header("x-api-key", "oma_drm_key")
        .json(&json!({
            "thread_id": "main",
            "events": [{ "type": "user.message", "payload": { "text": "Confirmed CAS epoch fencing prevented split brain" } }]
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(ev_resp.status(), 201);

    // 3. Missing input dependency -> 404
    let bad_resp = client
        .post(format!("{base}/v1/dreams"))
        .header("x-api-key", "oma_drm_key")
        .json(&json!({
            "inputs": [{ "type": "memory_store", "memory_store_id": "ms_does_not_exist" }],
            "model": "local-demo"
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(bad_resp.status(), 404);

    // 4. Create pending Dream (create_new) combining memory_store + sessions
    let create_resp = client
        .post(format!("{base}/v1/dreams"))
        .header("x-api-key", "oma_drm_key")
        .json(&json!({
            "inputs": [
                { "type": "memory_store", "memory_store_id": src_store_id },
                { "type": "sessions", "session_ids": [sess_id] }
            ],
            "model": { "id": "local-demo", "speed": "fast" },
            "instructions": "Preserve operational runbooks and postmortem decisions",
            "output_behavior": { "type": "create_new" }
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(create_resp.status(), 201);
    let drm1: serde_json::Value = create_resp.json().await.unwrap();
    let drm1_id = drm1["id"].as_str().unwrap().to_string();
    assert_eq!(drm1["type"], "dream");
    assert_eq!(drm1["status"], "pending");
    assert!(drm1["outputs"].as_array().unwrap().is_empty());

    // 5. Archiving a non-terminal (pending) dream MUST fail 409 (`INV-S32`: terminal-before-archive)
    let bad_arch = client
        .post(format!("{base}/v1/dreams/{drm1_id}/archive"))
        .header("x-api-key", "oma_drm_key")
        .send()
        .await
        .unwrap();
    assert_eq!(bad_arch.status(), 409);

    // 6. Execute Dream -> Completed, creates new output memory store excluding redacted PII!
    let run_resp = client
        .post(format!("{base}/v1/dreams/{drm1_id}/run"))
        .header("x-api-key", "oma_drm_key")
        .send()
        .await
        .unwrap();
    assert_eq!(run_resp.status(), 200);
    let drm1_done: serde_json::Value = run_resp.json().await.unwrap();
    assert_eq!(drm1_done["status"], "completed");
    assert!(drm1_done["ended_at"].is_string());
    let out_store_id = drm1_done["outputs"][0]["memory_store_id"]
        .as_str()
        .unwrap()
        .to_string();
    assert_ne!(out_store_id, src_store_id);

    let out_mems: serde_json::Value = client
        .get(format!("{base}/v1/memory-stores/{out_store_id}/memories"))
        .header("x-api-key", "oma_drm_key")
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let out_paths: Vec<String> = out_mems["data"]
        .as_array()
        .unwrap()
        .iter()
        .map(|m| m["path"].as_str().unwrap().to_string())
        .collect();
    assert!(
        out_paths.contains(&"/ops/runbook.md".to_string()),
        "expected /ops/runbook.md in {out_paths:?}"
    );
    assert!(
        out_paths.iter().any(|p| p.starts_with("/sessions/")),
        "expected synthesized session note in {out_paths:?}"
    );
    assert!(
        !out_paths.contains(&"/secrets/pii.md".to_string()),
        "INV-S12/INV-S32 violation: redacted memory path resurrected in {out_paths:?}"
    );

    // Also verify content of synthesized session note & zero PII anywhere in output store
    let out_serialized = serde_json::to_string(&out_mems).unwrap();
    assert!(!out_serialized.contains("SENSITIVE_SSN"));

    // 7. Canceling a completed dream MUST return 409 (`INV-S32` absorbing terminal)
    let bad_cancel = client
        .post(format!("{base}/v1/dreams/{drm1_id}/cancel"))
        .header("x-api-key", "oma_drm_key")
        .send()
        .await
        .unwrap();
    assert_eq!(bad_cancel.status(), 409);

    // 8. Archiving a completed dream succeeds and hides it from default list
    let arch_ok = client
        .post(format!("{base}/v1/dreams/{drm1_id}/archive"))
        .header("x-api-key", "oma_drm_key")
        .send()
        .await
        .unwrap();
    assert_eq!(arch_ok.status(), 200);
    let drm1_arch: serde_json::Value = arch_ok.json().await.unwrap();
    assert!(drm1_arch["archived_at"].is_string());

    let active_list: serde_json::Value = client
        .get(format!("{base}/v1/dreams"))
        .header("x-api-key", "oma_drm_key")
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(active_list["data"].as_array().unwrap().is_empty());

    let all_list: serde_json::Value = client
        .get(format!("{base}/v1/dreams?include_archived=true"))
        .header("x-api-key", "oma_drm_key")
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(all_list["data"].as_array().unwrap().len(), 1);

    // 9. `update_existing` + `auto_execute: true` writes curated docs into existing target store
    let dst_store: serde_json::Value = client
        .post(format!("{base}/v1/memory-stores"))
        .header("x-api-key", "oma_drm_key")
        .json(&json!({ "name": "Curated Target Store" }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let dst_store_id = dst_store["store_id"].as_str().unwrap().to_string();

    let drm2: serde_json::Value = client
        .post(format!("{base}/v1/dreams"))
        .header("x-api-key", "oma_drm_key")
        .json(&json!({
            "inputs": [{ "type": "memory_store", "memory_store_id": src_store_id }],
            "model": "local-demo",
            "output_behavior": { "type": "update_existing", "memory_store_id": dst_store_id },
            "auto_execute": true
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(drm2["status"], "completed");
    assert_eq!(drm2["outputs"][0]["memory_store_id"], dst_store_id);
    let dst_mems: serde_json::Value = client
        .get(format!("{base}/v1/memory-stores/{dst_store_id}/memories"))
        .header("x-api-key", "oma_drm_key")
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(dst_mems["data"].as_array().unwrap().len(), 1);
    assert_eq!(dst_mems["data"][0]["path"], "/ops/runbook.md");

    // 10. Pending -> Cancel -> Run rejected (409) -> Archive succeeds
    let drm3: serde_json::Value = client
        .post(format!("{base}/v1/dreams"))
        .header("x-api-key", "oma_drm_key")
        .json(&json!({
            "inputs": [{ "type": "memory_store", "memory_store_id": src_store_id }],
            "model": "local-demo"
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let drm3_id = drm3["id"].as_str().unwrap().to_string();

    let canceled: serde_json::Value = client
        .post(format!("{base}/v1/dreams/{drm3_id}/cancel"))
        .header("x-api-key", "oma_drm_key")
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(canceled["status"], "canceled");
    assert!(canceled["outputs"].as_array().unwrap().is_empty());

    let run_canceled = client
        .post(format!("{base}/v1/dreams/{drm3_id}/run"))
        .header("x-api-key", "oma_drm_key")
        .send()
        .await
        .unwrap();
    assert_eq!(run_canceled.status(), 409);

    let arch_canceled = client
        .post(format!("{base}/v1/dreams/{drm3_id}/archive"))
        .header("x-api-key", "oma_drm_key")
        .send()
        .await
        .unwrap();
    assert_eq!(arch_canceled.status(), 200);

    srv.abort();
}
