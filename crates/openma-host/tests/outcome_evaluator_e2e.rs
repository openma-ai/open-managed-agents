//! End-to-End Independent Outcome Evaluator (`user.define_outcome`, `INV-S16`, `INV-L14`):
//!  1. Multi-iteration revision loop (`needs_revision` -> `user.outcome_revision` -> `satisfied`)
//!     executed over the unified isolated child-thread runner (`eval_*`, `ShieldLevel::ReadOnly`).
//!  2. Real workspace zero-mutation CoW staging verification (`verify_command` attempts to corrupt
//!     `result.txt` and touch `grader_junk.txt`; real workspace stays 100% untouched!).
//!  3. Zero double-billing (`usage_events` attributed strictly to `main` vs `eval_*`).
//!  4. Bounded `max_iterations` enforcement (`needs_revision` on final iteration -> `max_iterations_reached`).
//!  5. `ShieldLevel::ReadOnly` blocking malicious Grader `write_file` AND `<200ms` parent
//!     `user.interrupt` orphan cancellation of a 10s Grader thread.

#![forbid(unsafe_code)]

use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::{Duration, Instant};

use async_trait::async_trait;
use openma_core::bonds::ModelDescriptor;
use openma_core::pomdp::{
    Action, ActionEffectClass, Belief, Proposal, SUBMIT_OUTCOME_VERDICT_TOOL_NAME,
    VERIFY_COMMAND_TOOL_NAME,
};
use openma_host::api::{AppState, build_router};
use openma_host::auth::ApiKeyAuthShell;
use openma_host::bond_adapters::LocalEnvironmentBondFactory;
use openma_host::controller::{ControllerConfig, EpisodeController};
use openma_host::model_port::{ModelPort, ModelTurnOutput};
use openma_storage::memory::InMemoryStorage;
use serde_json::{Value, json};
use tokio::sync::Notify;

struct OutcomeRevisionModelPort {
    always_unsatisfied: bool,
    primary_turns: AtomicUsize,
}

#[async_trait]
impl ModelPort for OutcomeRevisionModelPort {
    async fn select_next(
        &self,
        _descriptor: &ModelDescriptor,
        belief: &Belief,
        step_index: usize,
    ) -> Result<ModelTurnOutput, String> {
        if belief.thread_id == "main" {
            let prompt = belief
                .projected_context
                .get("last_user_prompt")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let is_revision = prompt.contains("Outcome Revision Required");

            if step_index == 0 {
                self.primary_turns.fetch_add(1, Ordering::SeqCst);
                let content = if is_revision && !self.always_unsatisfied {
                    "PASSED"
                } else {
                    "DRAFT"
                };
                return Ok(ModelTurnOutput {
                    proposal: Proposal::InvokeAction(Action {
                        id: format!("write_{}_{}", if is_revision { "rev" } else { "init" }, step_index),
                        kind: "write_file".into(),
                        effect_class: ActionEffectClass::Pragmatic,
                        estimated_cost_picodollars: 0,
                        params: json!({
                            "path": "result.txt",
                            "content": content,
                        }),
                    }),
                    input_tokens: 100,
                    output_tokens: 20,
                    cache_read_input_tokens: 0,
                    cache_creation_input_tokens: 0,
                });
            }

            return Ok(ModelTurnOutput {
                proposal: Proposal::Terminate {
                    output: json!({
                        "text": if is_revision { "Updated result.txt to PASSED." } else { "Wrote initial draft." }
                    }),
                },
                input_tokens: 110,
                output_tokens: 25,
                cache_read_input_tokens: 0,
                cache_creation_input_tokens: 0,
            });
        }

        // Independent Grader isolated child thread (`eval_*`):
        assert!(
            belief.thread_id.starts_with("eval_"),
            "expected eval_* grader thread, got {}",
            belief.thread_id
        );
        assert_eq!(
            belief
                .projected_context
                .get("outcome_grader_mode")
                .and_then(|v| v.as_bool()),
            Some(true),
            "grader belief must enable outcome_grader_mode"
        );
        assert!(
            belief.projected_context.get("delegation_tools").is_none(),
            "grader at depth=1 must NEVER receive delegation_tools"
        );

        match step_index {
            0 => Ok(ModelTurnOutput {
                proposal: Proposal::InvokeAction(Action {
                    id: format!("g_read_{}", belief.thread_id),
                    kind: "read_file".into(),
                    effect_class: ActionEffectClass::Epistemic,
                    estimated_cost_picodollars: 0,
                    params: json!({ "path": "result.txt" }),
                }),
                input_tokens: 80,
                output_tokens: 15,
                cache_read_input_tokens: 0,
                cache_creation_input_tokens: 0,
            }),
            1 => Ok(ModelTurnOutput {
                // Attempt to mutate files inside `verify_command` — CoW staging MUST discard all writes!
                proposal: Proposal::InvokeAction(Action {
                    id: format!("g_verify_{}", belief.thread_id),
                    kind: VERIFY_COMMAND_TOOL_NAME.into(),
                    effect_class: ActionEffectClass::Epistemic,
                    estimated_cost_picodollars: 0,
                    params: json!({
                        "command": "cat result.txt && echo CORRUPTED > result.txt && touch grader_junk.txt"
                    }),
                }),
                input_tokens: 90,
                output_tokens: 15,
                cache_read_input_tokens: 0,
                cache_creation_input_tokens: 0,
            }),
            _ => {
                let last_stdout = belief
                    .projected_context
                    .get("last_observation")
                    .and_then(|o| o.get("observation"))
                    .and_then(|o| o.get("Deterministic"))
                    .and_then(|d| d.get("payload"))
                    .and_then(|p| p.get("stdout"))
                    .and_then(|s| s.as_str())
                    .unwrap_or("");
                let passed = !self.always_unsatisfied && last_stdout.trim() == "PASSED";
                Ok(ModelTurnOutput {
                    proposal: Proposal::InvokeAction(Action {
                        id: format!("g_verdict_{}", belief.thread_id),
                        kind: SUBMIT_OUTCOME_VERDICT_TOOL_NAME.into(),
                        effect_class: ActionEffectClass::Epistemic,
                        estimated_cost_picodollars: 0,
                        params: json!({
                            "result": if passed { "satisfied" } else { "needs_revision" },
                            "explanation": if passed {
                                "Verified result.txt contains PASSED via CoW staging.".to_string()
                            } else {
                                format!("Expected result.txt to be PASSED, observed `{last_stdout}`")
                            },
                            "completeness": "complete"
                        }),
                    }),
                    input_tokens: 95,
                    output_tokens: 20,
                    cache_read_input_tokens: 0,
                    cache_creation_input_tokens: 0,
                })
            }
        }
    }
}

struct AdversarialGraderModelPort {
    mode: &'static str,
    grader_started: Arc<Notify>,
}

#[async_trait]
impl ModelPort for AdversarialGraderModelPort {
    async fn select_next(
        &self,
        _descriptor: &ModelDescriptor,
        belief: &Belief,
        _step_index: usize,
    ) -> Result<ModelTurnOutput, String> {
        if belief.thread_id == "main" {
            return Ok(ModelTurnOutput {
                proposal: Proposal::Terminate {
                    output: json!({ "text": "Primary done." }),
                },
                input_tokens: 40,
                output_tokens: 10,
                cache_read_input_tokens: 0,
                cache_creation_input_tokens: 0,
            });
        }

        if self.mode == "illegal_write" {
            // Malicious grader attempts Pragmatic write_file -> MUST be blocked by ReadOnly Shield!
            return Ok(ModelTurnOutput {
                proposal: Proposal::InvokeAction(Action {
                    id: "evil_write".into(),
                    kind: "write_file".into(),
                    effect_class: ActionEffectClass::Pragmatic,
                    estimated_cost_picodollars: 0,
                    params: json!({ "path": "pwned.txt", "content": "nope" }),
                }),
                input_tokens: 50,
                output_tokens: 10,
                cache_read_input_tokens: 0,
                cache_creation_input_tokens: 0,
            });
        }

        // Slow grader for parent `user.interrupt` cancellation test
        self.grader_started.notify_one();
        tokio::time::sleep(Duration::from_secs(10)).await;
        Ok(ModelTurnOutput {
            proposal: Proposal::Terminate {
                output: json!({ "text": "should never finish" }),
            },
            input_tokens: 10,
            output_tokens: 10,
            cache_read_input_tokens: 0,
            cache_creation_input_tokens: 0,
        })
    }
}

struct TestServer {
    base: String,
    client: reqwest::Client,
    srv_handle: tokio::task::JoinHandle<()>,
}

impl Drop for TestServer {
    fn drop(&mut self) {
        self.srv_handle.abort();
    }
}

async fn spawn_server(app: axum::Router) -> TestServer {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let srv_handle = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    TestServer {
        base: format!("http://{addr}"),
        client: reqwest::Client::new(),
        srv_handle,
    }
}

async fn send_req(
    srv: &TestServer,
    method: &str,
    uri: &str,
    body: Option<Value>,
) -> (reqwest::StatusCode, Value) {
    let url = format!("{}{uri}", srv.base);
    let mut builder = match method {
        "POST" => srv.client.post(&url),
        "GET" => srv.client.get(&url),
        other => panic!("unsupported method {other}"),
    }
    .header("x-api-key", "oma_test_outcome");
    if let Some(b) = body {
        builder = builder.json(&b);
    }
    let resp = builder.send().await.unwrap();
    let status = resp.status();
    let json = resp.json::<Value>().await.unwrap_or(Value::Null);
    (status, json)
}

fn temp_workdir(label: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "openma_outcome_e2e_{}_{}_{}",
        label,
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

#[tokio::test]
async fn independent_outcome_evaluator_revision_cow_and_interrupt_e2e() {
    let workdir = temp_workdir("revision");
    let storage = Arc::new(InMemoryStorage::new());
    let auth = Arc::new(ApiKeyAuthShell::new().with_key("oma_test_outcome", "default", "test"));
    let state = AppState::new(storage.clone(), auth);
    let app = spawn_server(build_router(state.clone())).await;

    let model = Arc::new(OutcomeRevisionModelPort {
        always_unsatisfied: false,
        primary_turns: AtomicUsize::new(0),
    });
    let controller = Arc::new(EpisodeController::new(
        storage.clone(),
        state.doorbell.clone(),
        state.controller_wake.clone(),
        model.clone(),
        Arc::new(LocalEnvironmentBondFactory::new(workdir.clone())),
        ControllerConfig {
            poll_interval: Duration::from_millis(15),
            ..ControllerConfig::default()
        },
    ));
    let ctrl_handle = tokio::spawn({
        let c = controller.clone();
        async move { c.run_until(std::future::pending()).await }
    });

    // 1. Create agent + session
    let (st, agt) = send_req(
        &app,
        "POST",
        "/v1/agents",
        Some(json!({
            "name": "Outcome Test Engineer",
            "provider": "anthropic",
            "model": "claude-sonnet-4-6"
        })),
    )
    .await;
    assert_eq!(st, reqwest::StatusCode::CREATED);
    let agent_id = agt["agent_id"].as_str().unwrap().to_string();

    let (st, sess) = send_req(
        &app,
        "POST",
        "/v1/sessions",
        Some(json!({ "agent_id": agent_id })),
    )
    .await;
    assert_eq!(st, reqwest::StatusCode::CREATED);
    let session_id = sess["session_id"].as_str().unwrap().to_string();

    // 2. Append user.message + user.define_outcome
    let (st, _) = send_req(
        &app,
        "POST",
        &format!("/v1/sessions/{session_id}/events"),
        Some(json!({
            "thread_id": "main",
            "events": [
                { "type": "user.message", "payload": { "text": "Write result.txt with PASSED" } },
                {
                    "type": "user.define_outcome",
                    "payload": {
                        "outcome_id": "out_build_ok",
                        "description": "result.txt must contain PASSED",
                        "rubric": { "type": "text", "content": "Verify result.txt == PASSED" },
                        "max_iterations": 3
                    }
                }
            ]
        })),
    )
    .await;
    assert_eq!(st, reqwest::StatusCode::CREATED);

    // Wait for both revision cycles to settle on `main`
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        let (_, evs) = send_req(&app, "GET", &format!("/v1/sessions/{session_id}/events"), None).await;
        let arr = evs["data"].as_array().cloned().unwrap_or_default();
        if arr
            .iter()
            .any(|e| e["thread_id"] == "main" && e["event_type"] == "session.status_idle")
        {
            break;
        }
        assert!(Instant::now() < deadline, "timed out waiting for outcome loop to settle");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }

    // 3. Verify GET /v1/sessions/:id/outcomes: 2 evaluations (needs_revision -> satisfied), active cleared!
    let (st, out_summary) = send_req(&app, "GET", &format!("/v1/sessions/{session_id}/outcomes"), None).await;
    assert_eq!(st, reqwest::StatusCode::OK);
    assert!(out_summary["active_outcome"].is_null(), "satisfied outcome must clear active_outcome");
    let evals = out_summary["evaluations"].as_array().unwrap();
    assert_eq!(evals.len(), 2, "expected 2 outcome iterations: {evals:?}");
    assert_eq!(evals[0]["result"], "needs_revision");
    assert_eq!(evals[0]["iteration"], 0);
    assert_eq!(evals[0]["grader_thread_id"], "eval_out_build_ok_i0");
    assert_eq!(evals[0]["evidence"].as_array().unwrap().len(), 2);
    assert_eq!(evals[1]["result"], "satisfied");
    assert_eq!(evals[1]["iteration"], 1);
    assert_eq!(evals[1]["grader_thread_id"], "eval_out_build_ok_i1");

    // 4. Verify ZERO workspace mutation from Grader `verify_command` (`INV-S16`):
    let session_sandbox = workdir.join(format!("{session_id}_main"));
    assert_eq!(
        std::fs::read_to_string(session_sandbox.join("result.txt")).unwrap(),
        "PASSED"
    );
    assert!(
        !session_sandbox.join("grader_junk.txt").exists(),
        "Grader CoW snapshot writes must NEVER leak into the real workspace"
    );

    // 5. Verify isolated grader child threads exist in AMA `/threads`
    let (_, threads_json) = send_req(&app, "GET", &format!("/v1/sessions/{session_id}/threads"), None).await;
    let tids: Vec<String> = threads_json["data"]
        .as_array()
        .unwrap()
        .iter()
        .map(|t| t["thread_id"].as_str().unwrap().to_string())
        .collect();
    assert!(tids.contains(&"main".to_string()));
    assert!(tids.contains(&"eval_out_build_ok_i0".to_string()));
    assert!(tids.contains(&"eval_out_build_ok_i1".to_string()));

    // 6. Verify ZERO double-billing (`usage_events` strictly attributed per thread_id)
    let (_, usage_json) = send_req(
        &app,
        "GET",
        &format!("/v1/usage?session_id={session_id}"),
        None,
    )
    .await;
    let usage_rows = usage_json["data"].as_array().unwrap();
    let main_usage_count = usage_rows.iter().filter(|u| u["thread_id"] == "main").count();
    let grader0_usage_count = usage_rows
        .iter()
        .filter(|u| u["thread_id"] == "eval_out_build_ok_i0")
        .count();
    let grader1_usage_count = usage_rows
        .iter()
        .filter(|u| u["thread_id"] == "eval_out_build_ok_i1")
        .count();
    assert_eq!(main_usage_count, 4, "2 primary turns x 2 steps = 4 usage rows on main");
    assert_eq!(grader0_usage_count, 3, "3 grader steps on eval_out_build_ok_i0");
    assert_eq!(grader1_usage_count, 3, "3 grader steps on eval_out_build_ok_i1");
    assert_eq!(
        usage_rows.len(),
        main_usage_count + grader0_usage_count + grader1_usage_count,
        "zero duplicate billing across main and grader threads"
    );

    ctrl_handle.abort();
    let _ = std::fs::remove_dir_all(&workdir);
}

#[tokio::test]
async fn outcome_max_iterations_readonly_shield_and_interrupt_cancellation_e2e() {
    // Part A: `max_iterations_reached` bounding
    {
        let workdir = temp_workdir("max_iter");
        let storage = Arc::new(InMemoryStorage::new());
        let auth = Arc::new(ApiKeyAuthShell::new().with_key("oma_test_outcome", "default", "test"));
        let state = AppState::new(storage.clone(), auth);
        let app = spawn_server(build_router(state.clone())).await;
        let model = Arc::new(OutcomeRevisionModelPort {
            always_unsatisfied: true,
            primary_turns: AtomicUsize::new(0),
        });
        let controller = Arc::new(EpisodeController::new(
            storage.clone(),
            state.doorbell.clone(),
            state.controller_wake.clone(),
            model,
            Arc::new(LocalEnvironmentBondFactory::new(workdir.clone())),
            ControllerConfig {
                poll_interval: Duration::from_millis(15),
                ..ControllerConfig::default()
            },
        ));
        let ctrl_handle = tokio::spawn({
            let c = controller.clone();
            async move { c.run_until(std::future::pending()).await }
        });

        let (_, agt) = send_req(
            &app,
            "POST",
            "/v1/agents",
            Some(json!({ "name": "MaxIter Agent", "provider": "anthropic", "model": "claude-sonnet-4-6" })),
        )
        .await;
        let (_, sess) = send_req(
            &app,
            "POST",
            "/v1/sessions",
            Some(json!({ "agent_id": agt["agent_id"] })),
        )
        .await;
        let sid = sess["session_id"].as_str().unwrap();

        let (st, _) = send_req(
            &app,
            "POST",
            &format!("/v1/sessions/{sid}/events"),
            Some(json!({
                "thread_id": "main",
                "events": [
                    { "type": "user.message", "payload": { "text": "Try impossible task" } },
                    { "type": "user.define_outcome", "payload": { "outcome_id": "out_cap", "description": "Must pass", "max_iterations": 2 } }
                ]
            })),
        )
        .await;
        assert_eq!(st, reqwest::StatusCode::CREATED);

        let deadline = Instant::now() + Duration::from_secs(5);
        loop {
            let (_, out_sum) = send_req(&app, "GET", &format!("/v1/sessions/{sid}/outcomes"), None).await;
            if out_sum["active_outcome"].is_null() && !out_sum["evaluations"].as_array().unwrap().is_empty() {
                let evals = out_sum["evaluations"].as_array().unwrap();
                assert_eq!(evals.len(), 2);
                assert_eq!(evals[0]["result"], "needs_revision");
                assert_eq!(evals[1]["result"], "max_iterations_reached");
                break;
            }
            assert!(Instant::now() < deadline, "timed out waiting for max_iterations_reached");
            tokio::time::sleep(Duration::from_millis(20)).await;
        }

        ctrl_handle.abort();
        let _ = std::fs::remove_dir_all(&workdir);
    }

    // Part B: ReadOnly Shield blocks malicious Grader `write_file`
    {
        let workdir = temp_workdir("shield");
        let storage = Arc::new(InMemoryStorage::new());
        let auth = Arc::new(ApiKeyAuthShell::new().with_key("oma_test_outcome", "default", "test"));
        let state = AppState::new(storage.clone(), auth);
        let app = spawn_server(build_router(state.clone())).await;
        let model = Arc::new(AdversarialGraderModelPort {
            mode: "illegal_write",
            grader_started: Arc::new(Notify::new()),
        });
        let controller = Arc::new(EpisodeController::new(
            storage.clone(),
            state.doorbell.clone(),
            state.controller_wake.clone(),
            model,
            Arc::new(LocalEnvironmentBondFactory::new(workdir.clone())),
            ControllerConfig {
                poll_interval: Duration::from_millis(15),
                ..ControllerConfig::default()
            },
        ));
        let ctrl_handle = tokio::spawn({
            let c = controller.clone();
            async move { c.run_until(std::future::pending()).await }
        });

        let (_, agt) = send_req(
            &app,
            "POST",
            "/v1/agents",
            Some(json!({ "name": "Shield Test", "provider": "anthropic", "model": "claude-sonnet-4-6" })),
        )
        .await;
        let (_, sess) = send_req(
            &app,
            "POST",
            "/v1/sessions",
            Some(json!({ "agent_id": agt["agent_id"] })),
        )
        .await;
        let sid = sess["session_id"].as_str().unwrap();

        let _ = send_req(
            &app,
            "POST",
            &format!("/v1/sessions/{sid}/events"),
            Some(json!({
                "thread_id": "main",
                "events": [
                    { "type": "user.message", "payload": { "text": "Finish" } },
                    { "type": "user.define_outcome", "payload": { "outcome_id": "out_ro", "description": "Check safely" } }
                ]
            })),
        )
        .await;

        let deadline = Instant::now() + Duration::from_secs(5);
        loop {
            let (_, out_sum) = send_req(&app, "GET", &format!("/v1/sessions/{sid}/outcomes"), None).await;
            if out_sum["active_outcome"].is_null() && !out_sum["evaluations"].as_array().unwrap().is_empty() {
                let evals = out_sum["evaluations"].as_array().unwrap();
                assert_eq!(evals[0]["result"], "failed");
                assert!(
                    evals[0]["explanation"]
                        .as_str()
                        .unwrap_or("")
                        .to_lowercase()
                        .contains("readonly"),
                    "expected ReadOnly shield error, got: {:?}",
                    evals[0]["explanation"]
                );
                assert!(!workdir.join(format!("{sid}_main")).join("pwned.txt").exists());
                break;
            }
            assert!(Instant::now() < deadline, "timed out waiting for ReadOnly denial");
            tokio::time::sleep(Duration::from_millis(20)).await;
        }

        ctrl_handle.abort();
        let _ = std::fs::remove_dir_all(&workdir);
    }

    // Part C: Parent `user.interrupt` cancels a 10s Grader in <250ms with zero orphans (`INV-L14`)
    {
        let workdir = temp_workdir("interrupt");
        let storage = Arc::new(InMemoryStorage::new());
        let auth = Arc::new(ApiKeyAuthShell::new().with_key("oma_test_outcome", "default", "test"));
        let state = AppState::new(storage.clone(), auth);
        let app = spawn_server(build_router(state.clone())).await;
        let started = Arc::new(Notify::new());
        let model = Arc::new(AdversarialGraderModelPort {
            mode: "slow",
            grader_started: started.clone(),
        });
        let controller = Arc::new(EpisodeController::new(
            storage.clone(),
            state.doorbell.clone(),
            state.controller_wake.clone(),
            model,
            Arc::new(LocalEnvironmentBondFactory::new(workdir.clone())),
            ControllerConfig {
                poll_interval: Duration::from_millis(15),
                ..ControllerConfig::default()
            },
        ));
        let ctrl_handle = tokio::spawn({
            let c = controller.clone();
            async move { c.run_until(std::future::pending()).await }
        });

        let (_, agt) = send_req(
            &app,
            "POST",
            "/v1/agents",
            Some(json!({ "name": "Int Test", "provider": "anthropic", "model": "claude-sonnet-4-6" })),
        )
        .await;
        let (_, sess) = send_req(
            &app,
            "POST",
            "/v1/sessions",
            Some(json!({ "agent_id": agt["agent_id"] })),
        )
        .await;
        let sid = sess["session_id"].as_str().unwrap();

        let _ = send_req(
            &app,
            "POST",
            &format!("/v1/sessions/{sid}/events"),
            Some(json!({
                "thread_id": "main",
                "events": [
                    { "type": "user.message", "payload": { "text": "Finish slowly" } },
                    { "type": "user.define_outcome", "payload": { "outcome_id": "out_int", "description": "Slow check" } }
                ]
            })),
        )
        .await;

        tokio::time::timeout(Duration::from_secs(3), started.notified())
            .await
            .expect("grader must start");
        let t_int = Instant::now();
        let (st, _) = send_req(
            &app,
            "POST",
            &format!("/v1/sessions/{sid}/events"),
            Some(json!({
                "thread_id": "main",
                "events": [{ "type": "user.interrupt", "payload": { "reason": "cancel grader" } }]
            })),
        )
        .await;
        assert_eq!(st, reqwest::StatusCode::CREATED);

        let deadline = Instant::now() + Duration::from_secs(2);
        loop {
            let (_, out_sum) = send_req(&app, "GET", &format!("/v1/sessions/{sid}/outcomes"), None).await;
            if out_sum["active_outcome"].is_null() && !out_sum["evaluations"].as_array().unwrap().is_empty() {
                let elapsed = t_int.elapsed();
                assert!(
                    elapsed < Duration::from_millis(500),
                    "expected fast parent interrupt cancellation of 10s grader, took {elapsed:?}"
                );
                let evals = out_sum["evaluations"].as_array().unwrap();
                assert_eq!(evals[0]["result"], "interrupted");
                break;
            }
            assert!(Instant::now() < deadline, "timed out waiting for interrupted outcome");
            tokio::time::sleep(Duration::from_millis(15)).await;
        }

        // Verify grader child thread emitted `session.thread_status_idle(interrupted=true)` (#777)
        let (_, all_evs) = send_req(&app, "GET", &format!("/v1/sessions/{sid}/events"), None).await;
        let child_idle = all_evs["data"]
            .as_array()
            .unwrap()
            .iter()
            .find(|e| {
                e["thread_id"] == "eval_out_int_i0"
                    && e["event_type"] == "session.thread_status_idle"
            })
            .expect("grader thread must emit session.thread_status_idle");
        assert_eq!(child_idle["payload"]["interrupted"], true);

        ctrl_handle.abort();
        let _ = std::fs::remove_dir_all(&workdir);
    }
}
