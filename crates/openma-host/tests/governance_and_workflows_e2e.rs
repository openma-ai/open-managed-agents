//! Wave 1 End-to-End Verification:
//! 1. Open-Source White-Box Pricing overrides (`/v1/governance/pricing`) driving real `usage_events`
//! 2. Workspace Quota (`/v1/governance/quota`) enforcing HTTP 402 `budget_reached` on session creation
//!    & user inputs (while still allowing `user.interrupt`)
//! 3. Pluggable External HTTP Admission Webhook (`HttpWebhookAdmissionHook`) approving & rejecting turns
//! 4. Official CMA `workflow_runs` (Open Issue #400, `INV-S20`, `INV-L18`):
//!    create, list, cancel, complete -> automatically appends `user.workflow_run_result` (deduped by
//!    `wfr_result:{run_id}`), wakes `EpisodeController` to execute a new turn, and enforces `wakes_emitted == 1`!

use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use async_trait::async_trait;
use axum::routing::post;
use axum::{Json, Router};
use openma_core::bonds::ModelDescriptor;
use openma_core::pomdp::{Belief, Proposal};
use openma_host::admission::{CompositeAdmissionHook, HttpWebhookAdmissionHook};
use openma_host::api::{AppState, build_router};
use openma_host::auth::ApiKeyAuthShell;
use openma_host::controller::{ControllerConfig, EpisodeController};
use openma_host::model_port::{ModelPort, ModelTurnOutput};
use openma_host::ports::NoopEnvironmentBondFactory;
use openma_storage::memory::InMemoryStorage;
use reqwest::StatusCode;

struct WorkflowAwareModelPort;

#[async_trait]
impl ModelPort for WorkflowAwareModelPort {
    async fn select_next(
        &self,
        _descriptor: &ModelDescriptor,
        belief: &Belief,
        _step_index: usize,
    ) -> Result<ModelTurnOutput, String> {
        let events = belief
            .projected_context
            .get("events")
            .and_then(|v| v.as_array())
            .cloned()
            .unwrap_or_default();
        if let Some(wfr_ev) = events
            .iter()
            .rev()
            .find(|e| e.get("type").and_then(|t| t.as_str()) == Some("user.workflow_run_result"))
        {
            let run_id = wfr_ev["payload"]["workflow_run_id"]
                .as_str()
                .unwrap_or("unknown");
            let deploy_url = wfr_ev["payload"]["output"]["deploy_url"]
                .as_str()
                .unwrap_or("none");
            return Ok(ModelTurnOutput {
                proposal: Proposal::Terminate {
                    output: serde_json::json!({
                        "text": format!("WORKFLOW_WOKE_TURN:{run_id}:{deploy_url}")
                    }),
                },
                input_tokens: 100,
                output_tokens: 50,
                cache_read_input_tokens: 0,
                cache_creation_input_tokens: 0,
            });
        }
        Ok(ModelTurnOutput {
            proposal: Proposal::Terminate {
                output: serde_json::json!({ "text": "PLAIN_TURN_OK" }),
            },
            input_tokens: 100,
            output_tokens: 50,
            cache_read_input_tokens: 0,
            cache_creation_input_tokens: 0,
        })
    }
}

#[tokio::test]
async fn governance_quota_pricing_admission_webhook_and_workflow_run_auto_wake_e2e() {
    // 0. Spin up an external mock Admission Webhook server (proving zero commercial wallet coupling!)
    let webhook_allow = Arc::new(AtomicBool::new(true));
    let hook_flag = Arc::clone(&webhook_allow);
    let webhook_app = Router::new().route(
        "/admit",
        post(move |Json(_ctx): Json<serde_json::Value>| {
            let allow = hook_flag.load(Ordering::SeqCst);
            async move {
                if allow {
                    (
                        StatusCode::OK,
                        Json(serde_json::json!({ "decision": "allow" })),
                    )
                } else {
                    (
                        StatusCode::PAYMENT_REQUIRED,
                        Json(serde_json::json!({
                            "decision": "deny",
                            "code": "budget_reached",
                            "reason": "external billing plane denied: wallet depleted"
                        })),
                    )
                }
            }
        }),
    );
    let wh_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let wh_addr = wh_listener.local_addr().unwrap();
    let wh_task = tokio::spawn(async move {
        let _ = axum::serve(wh_listener, webhook_app).await;
    });

    let storage = Arc::new(InMemoryStorage::new());
    let admission = Arc::new(
        CompositeAdmissionHook::from_env(storage.clone()).with_hook(Arc::new(
            HttpWebhookAdmissionHook::new(format!("http://{wh_addr}/admit"), None, true),
        )),
    );
    let auth = Arc::new(ApiKeyAuthShell::new().with_key("key_gov", "ws_gov", "op"));
    let state = AppState::new(storage.clone(), auth).with_admission_hook(admission.clone());

    let cfg = ControllerConfig {
        poll_interval: Duration::from_millis(15),
        ..ControllerConfig::default()
    };
    let controller = Arc::new(
        EpisodeController::new(
            storage.clone(),
            state.doorbell.clone(),
            state.controller_wake.clone(),
            Arc::new(WorkflowAwareModelPort),
            Arc::new(NoopEnvironmentBondFactory),
            cfg,
        )
        .with_admission_hook(admission),
    );
    let (shutdown_tx, shutdown_rx) = tokio::sync::oneshot::channel::<()>();
    let ctrl_task = tokio::spawn(controller.run_until(async move {
        let _ = shutdown_rx.await;
    }));

    let app = build_router(state);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let srv_task = tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });

    let base = format!("http://{addr}");
    let http = reqwest::Client::new();

    // 1. Configure white-box pricing override (`local-demo:local-demo-v2` -> 5000 pd/in, 10000 pd/out)
    let pr_resp = http
        .put(format!("{base}/v1/governance/pricing"))
        .header("x-api-key", "key_gov")
        .json(&serde_json::json!({
            "overrides": {
                "local-demo:local-demo-v2": {
                    "input_per_token": 5_000,
                    "output_per_token": 10_000,
                    "cache_read_per_token": 500,
                    "cache_creation_per_token": 6_000
                }
            }
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(pr_resp.status(), StatusCode::OK);

    // 2. Create Agent & Session
    let agt: serde_json::Value = http
        .post(format!("{base}/v1/agents"))
        .header("x-api-key", "key_gov")
        .json(&serde_json::json!({
            "name": "Gov Agent",
            "provider": "local-demo",
            "model": "local-demo-v2"
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let agt_id = agt["agent_id"].as_str().unwrap().to_string();

    let sess: serde_json::Value = http
        .post(format!("{base}/v1/sessions"))
        .header("x-api-key", "key_gov")
        .json(&serde_json::json!({ "agent_id": agt_id }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let sess_id = sess["session_id"].as_str().unwrap().to_string();

    // 3. Official CMA `workflow_runs`: create session-bound workflow run -> complete ->
    //    automatically injects `user.workflow_run_result` & wakes EpisodeController for a new turn!
    let wfr_resp = http
        .post(format!("{base}/v1/sessions/{sess_id}/workflow_runs"))
        .header("x-api-key", "key_gov")
        .json(&serde_json::json!({
            "workflow_id": "wf_deploy_prod",
            "input": { "branch": "v2" },
            "start_immediately": true
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(wfr_resp.status(), StatusCode::CREATED);
    let wfr: serde_json::Value = wfr_resp.json().await.unwrap();
    let run_id = wfr["id"].as_str().unwrap().to_string();
    assert_eq!(wfr["status"], "running");
    assert_eq!(wfr["dispatched"], true);

    let comp_resp = http
        .post(format!("{base}/v1/workflow_runs/{run_id}/complete"))
        .header("x-api-key", "key_gov")
        .json(&serde_json::json!({
            "output": { "deploy_url": "https://prod.openma.dev" }
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(comp_resp.status(), StatusCode::OK);
    let comp: serde_json::Value = comp_resp.json().await.unwrap();
    assert_eq!(comp["status"], "completed");
    assert_eq!(comp["result_unread"], false);
    assert_eq!(comp["wakes_emitted"], 1);
    assert!(comp["wake_event_id"].is_string());

    // Wait for the woken Agent turn to produce `WORKFLOW_WOKE_TURN:<run_id>:https://prod.openma.dev`!
    let mut woke_msg = String::new();
    for _ in 0..150 {
        let evs: serde_json::Value = http
            .get(format!("{base}/v1/sessions/{sess_id}/events"))
            .header("x-api-key", "key_gov")
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        if let Some(m) = evs["data"]
            .as_array()
            .unwrap()
            .iter()
            .find(|e| e["event_type"] == "agent.message")
        {
            woke_msg = m["payload"]["content"]["text"]
                .as_str()
                .unwrap_or("")
                .to_string();
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert_eq!(
        woke_msg,
        format!("WORKFLOW_WOKE_TURN:{run_id}:https://prod.openma.dev")
    );

    // 4. Verify white-box pricing override took effect on `usage_events`:
    //    100 in * 5000 + 50 out * 10000 = 1_000_000 picodollars!
    let usage: serde_json::Value = http
        .get(format!("{base}/v1/usage"))
        .header("x-api-key", "key_gov")
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(usage["totals"]["cost_picodollars"], 1_000_000);

    // 5. Detached workflow_run cancel + ack lifecycle
    let detached: serde_json::Value = http
        .post(format!("{base}/v1/workflow_runs"))
        .header("x-api-key", "key_gov")
        .json(&serde_json::json!({ "workflow_id": "wf_nightly" }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let det_id = detached["id"].as_str().unwrap().to_string();
    let canc: serde_json::Value = http
        .post(format!("{base}/v1/workflow_runs/{det_id}/cancel"))
        .header("x-api-key", "key_gov")
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(canc["status"], "cancelled");
    assert_eq!(canc["result_unread"], true);
    let acked: serde_json::Value = http
        .post(format!("{base}/v1/workflow_runs/{det_id}/ack"))
        .header("x-api-key", "key_gov")
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(acked["result_unread"], false);
    assert_eq!(acked["wakes_emitted"], 0);

    // 6. Set Workspace Quota `max_cost_picodollars = 1_000_000` (already spent!) ->
    //    POST /v1/sessions and POST /events(user.message) MUST reject with HTTP 402 `budget_reached`,
    //    while `user.interrupt` stays ALLOWED!
    let q_resp: serde_json::Value = http
        .put(format!("{base}/v1/governance/quota"))
        .header("x-api-key", "key_gov")
        .json(&serde_json::json!({ "max_cost_picodollars": 1_000_000 }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(q_resp["admission"]["decision"], "deny");
    assert_eq!(q_resp["admission"]["code"], "budget_reached");

    let denied_sess = http
        .post(format!("{base}/v1/sessions"))
        .header("x-api-key", "key_gov")
        .json(&serde_json::json!({ "agent_id": agt_id }))
        .send()
        .await
        .unwrap();
    assert_eq!(denied_sess.status(), StatusCode::PAYMENT_REQUIRED);
    let denied_body: serde_json::Value = denied_sess.json().await.unwrap();
    assert_eq!(denied_body["error"]["code"], "budget_reached");

    let denied_msg = http
        .post(format!("{base}/v1/sessions/{sess_id}/events"))
        .header("x-api-key", "key_gov")
        .json(&serde_json::json!({
            "events": [{ "type": "user.message", "payload": { "text": "over budget" } }]
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(denied_msg.status(), StatusCode::PAYMENT_REQUIRED);

    // `user.interrupt` MUST NEVER be blocked by budget quota!
    let ok_int = http
        .post(format!("{base}/v1/sessions/{sess_id}/events"))
        .header("x-api-key", "key_gov")
        .json(&serde_json::json!({
            "events": [{ "type": "user.interrupt", "payload": {} }]
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(ok_int.status(), StatusCode::CREATED);

    // 7. Raise local quota above spend, then flip external Admission Webhook to deny -> HTTP 402!
    http.put(format!("{base}/v1/governance/quota"))
        .header("x-api-key", "key_gov")
        .json(&serde_json::json!({ "max_cost_picodollars": 100_000_000 }))
        .send()
        .await
        .unwrap();
    webhook_allow.store(false, Ordering::SeqCst);
    let wh_denied = http
        .post(format!("{base}/v1/sessions"))
        .header("x-api-key", "key_gov")
        .json(&serde_json::json!({ "agent_id": agt_id }))
        .send()
        .await
        .unwrap();
    assert_eq!(wh_denied.status(), StatusCode::PAYMENT_REQUIRED);
    let wh_body: serde_json::Value = wh_denied.json().await.unwrap();
    assert!(wh_body["error"]["message"]
        .as_str()
        .unwrap()
        .contains("wallet depleted"));

    let _ = shutdown_tx.send(());
    let _ = ctrl_task.await;
    srv_task.abort();
    wh_task.abort();
}
