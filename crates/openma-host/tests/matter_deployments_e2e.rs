//! End-to-end HTTP integration tests for OpenMatter Proactive Deployments & Runs (`INV-S31`, `INV-L31`):
//! exercises both standard CMA `/v1/deployments*` & `/v1/deployment_runs*` routes AND
//! Matter-native `/v1/bonds/matter/deployments*` + `/tick` backed by `bonds/matter`.

use std::sync::Arc;

use openma_bond_matter::{MatterStore, SqlxSqliteMatterStore};
use openma_host::api::{AppState, build_router};
use openma_host::auth::ApiKeyAuthShell;
use openma_host::bond_adapters::{LocalLogMatterClient, MatterBondPortAdapter};
use openma_storage::sqlx_store::SqlxSqliteStorage;
use serde_json::json;

#[tokio::test]
async fn matter_deployments_http_crud_cron_tick_channel_link_auto_pause_and_archive_e2e() {
    let storage = Arc::new(
        SqlxSqliteStorage::connect("sqlite::memory:")
            .await
            .expect("sqlite in-memory"),
    );
    storage.migrate().await.expect("migrate kernel");

    let matter_store: Arc<dyn MatterStore> = Arc::new(
        SqlxSqliteMatterStore::from_pool(storage.pool().clone())
            .await
            .expect("migrate matter 3-table store"),
    );
    let matter_port = Arc::new(MatterBondPortAdapter::new(
        storage.clone(),
        matter_store.clone(),
        Arc::new(LocalLogMatterClient),
    ));
    let auth = Arc::new(ApiKeyAuthShell::new().with_key("oma_mdep_key", "ws_mdep", "subj_1"));
    let state = AppState::new(storage.clone(), auth).with_matter_port(matter_port);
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

    // 1. Create Agent + Environment
    let agt: serde_json::Value = client
        .post(format!("{base}/v1/agents"))
        .header("x-api-key", "oma_mdep_key")
        .json(&json!({ "name": "SRE Nightly Agent", "provider": "local-demo", "model": "local-demo-v2" }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let agt_id = agt["agent_id"].as_str().unwrap().to_string();

    let env: serde_json::Value = client
        .post(format!("{base}/v1/environments"))
        .header("x-api-key", "oma_mdep_key")
        .json(&json!({ "name": "Prod ReadOnly Env" }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let env_id = env["id"].as_str().unwrap().to_string();

    // 2. Create cron + channel-bound Matter Deployment via standard CMA `/v1/deployments`
    let create_res = client
        .post(format!("{base}/v1/deployments"))
        .header("x-api-key", "oma_mdep_key")
        .json(&json!({
            "name": "Hourly Health Patrol",
            "agent": agt_id,
            "environment_id": env_id,
            "schedule": { "type": "cron", "expression": "*/15 * * * *", "timezone": "UTC" },
            "channel_binding": { "platform": "feishu", "external_thread_id": "oc_ops_patrol" },
            "initial_events": [
                { "type": "user.message", "content": [{ "type": "text", "text": "Run hourly cluster check" }] }
            ],
            "metadata": { "team": "sre" }
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(create_res.status(), 201);
    let dep: serde_json::Value = create_res.json().await.unwrap();
    let dep_id = dep["id"].as_str().unwrap().to_string();
    assert_eq!(dep["type"], "deployment");
    assert_eq!(dep["bond"], "openmatter");
    assert_eq!(dep["status"], "active");
    assert_eq!(dep["schedule"]["upcoming_runs_at"].as_array().unwrap().len(), 5);

    // Visible under BOTH `/v1/deployments` AND `/v1/bonds/matter/deployments`!
    let matter_list: serde_json::Value = client
        .get(format!("{base}/v1/bonds/matter/deployments"))
        .header("x-api-key", "oma_mdep_key")
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(matter_list["data"].as_array().unwrap().len(), 1);
    assert_eq!(matter_list["data"][0]["id"], dep_id);

    // 3. Trigger manual run -> launches CMA Session + initial_events + binds OpenMatter channel!
    let run1: serde_json::Value = client
        .post(format!("{base}/v1/deployments/{dep_id}/run"))
        .header("x-api-key", "oma_mdep_key")
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(run1["type"], "deployment_run");
    assert_eq!(run1["bond"], "openmatter");
    assert_eq!(run1["status"], "launched");
    assert!(run1["error"].is_null());
    let sess_id = run1["session_id"].as_str().unwrap().to_string();

    // Verify spawned session received the initial_events in its main thread
    let evs: serde_json::Value = client
        .get(format!("{base}/v1/sessions/{sess_id}/events"))
        .header("x-api-key", "oma_mdep_key")
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(evs["data"].as_array().unwrap().len(), 1);

    // Verify Matter channel binding was automatically linked to the launched session!
    let binding = matter_store
        .get_binding("ws_mdep", "feishu", "oc_ops_patrol")
        .await
        .unwrap()
        .expect("channel binding created for launched deployment session");
    assert_eq!(binding.session_id, sess_id);

    // 4. Advance clock past `next_run_at` -> `/v1/bonds/matter/deployments/tick` launches schedule run!
    let future_ms = 4_102_444_800_000i64; // year 2100
    let tick_out: serde_json::Value = client
        .post(format!("{base}/v1/bonds/matter/deployments/tick"))
        .header("x-api-key", "oma_mdep_key")
        .json(&json!({ "now_ms": future_ms }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(tick_out["triggered_runs"].as_array().unwrap().len(), 1);
    assert_eq!(
        tick_out["triggered_runs"][0]["trigger_context"]["type"],
        "schedule"
    );

    // 5. Pause -> run returns 409; Unpause -> active again!
    let paused: serde_json::Value = client
        .post(format!("{base}/v1/deployments/{dep_id}/pause"))
        .header("x-api-key", "oma_mdep_key")
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(paused["status"], "paused");
    assert_eq!(paused["paused_reason"]["type"], "manual");

    assert_eq!(
        client
            .post(format!("{base}/v1/deployments/{dep_id}/run"))
            .header("x-api-key", "oma_mdep_key")
            .send()
            .await
            .unwrap()
            .status(),
        409
    );

    let unpaused: serde_json::Value = client
        .post(format!("{base}/v1/deployments/{dep_id}/unpause"))
        .header("x-api-key", "oma_mdep_key")
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(unpaused["status"], "active");

    // 6. Archive bound Agent -> triggering deployment auto-pauses with FatalDependencyError!
    let arch_agt = client
        .post(format!("{base}/v1/agents/{agt_id}/archive"))
        .header("x-api-key", "oma_mdep_key")
        .send()
        .await
        .unwrap();
    assert_eq!(arch_agt.status(), 200);

    let fail_run: serde_json::Value = client
        .post(format!("{base}/v1/deployments/{dep_id}/run"))
        .header("x-api-key", "oma_mdep_key")
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(fail_run["status"], "failed");
    assert_eq!(fail_run["error"]["type"], "agent_archived_error");
    assert!(fail_run["session_id"].is_null());

    let after_fail: serde_json::Value = client
        .get(format!("{base}/v1/deployments/{dep_id}"))
        .header("x-api-key", "oma_mdep_key")
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(after_fail["status"], "paused");
    assert_eq!(after_fail["paused_reason"]["type"], "error");
    assert_eq!(
        after_fail["paused_reason"]["error"]["type"],
        "agent_archived_error"
    );

    // 7. Archive deployment -> absorbing archive blocks unpause & run forever!
    let archived: serde_json::Value = client
        .post(format!("{base}/v1/deployments/{dep_id}/archive"))
        .header("x-api-key", "oma_mdep_key")
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(archived["archived_at"].is_string());

    assert_eq!(
        client
            .post(format!("{base}/v1/deployments/{dep_id}/unpause"))
            .header("x-api-key", "oma_mdep_key")
            .send()
            .await
            .unwrap()
            .status(),
        409
    );

    let all_runs: serde_json::Value = client
        .get(format!("{base}/v1/deployment_runs?deployment_id={dep_id}"))
        .header("x-api-key", "oma_mdep_key")
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(all_runs["data"].as_array().unwrap().len(), 3);

    srv.abort();
}
