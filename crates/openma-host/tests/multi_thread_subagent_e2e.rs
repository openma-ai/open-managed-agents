//! End-to-End Multi-Thread Sub-Agent Orchestration, Callable Agents, `INV-S4`/`INV-S15`
//! Enforcement, Parent `user.interrupt` Orphan Cancellation (`INV-L13`), and AMA Thread CRUD
//! (`GET /v1/sessions/:id/threads`, `POST .../archive`, 400 primary, 409 archived append).

#![forbid(unsafe_code)]

use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::{Duration, Instant};

use async_trait::async_trait;
use openma_core::bonds::ModelDescriptor;
use openma_core::pomdp::{Action, ActionEffectClass, Belief, Proposal};
use openma_host::api::{AppState, build_router};
use openma_host::auth::ApiKeyAuthShell;
use openma_host::controller::{ControllerConfig, EpisodeController};
use openma_host::model_port::{ModelPort, ModelTurnOutput};
use openma_host::ports::NoopEnvironmentBondFactory;
use openma_storage::memory::InMemoryStorage;
use serde_json::{Value, json};
use tokio::sync::Notify;

struct ParallelSubagentModelPort {
    concurrent_children_active: AtomicUsize,
    peak_children_concurrent: AtomicUsize,
}

#[async_trait]
impl ModelPort for ParallelSubagentModelPort {
    async fn select_next(
        &self,
        descriptor: &ModelDescriptor,
        belief: &Belief,
        step_index: usize,
    ) -> Result<ModelTurnOutput, String> {
        if belief.thread_id == "main" {
            // Confirm `delegation_tools` are exposed ONLY on parent thread
            let tools = belief
                .projected_context
                .get("delegation_tools")
                .and_then(|v| v.as_array())
                .cloned()
                .unwrap_or_default();
            assert!(
                tools.iter().any(|t| t["name"] == "general_subagent"),
                "parent belief must include general_subagent schema"
            );
            assert!(
                tools.iter().any(|t| t["name"] == "call_agent_security_auditor"),
                "parent belief must include call_agent_security_auditor schema"
            );

            if step_index == 0 {
                // Dispatch 2 parallel sub-agents in ONE turn!
                return Ok(ModelTurnOutput {
                    proposal: Proposal::InvokeBundle(vec![
                        Action {
                            id: "sub_gen_1".into(),
                            kind: "general_subagent".into(),
                            effect_class: ActionEffectClass::Pragmatic,
                            estimated_cost_picodollars: 0,
                            params: json!({ "task": "Summarize architecture" }),
                        },
                        Action {
                            id: "sub_sec_1".into(),
                            kind: "call_agent_security_auditor".into(),
                            effect_class: ActionEffectClass::Pragmatic,
                            estimated_cost_picodollars: 0,
                            params: json!({ "task": "Audit permissions (try illegal write)" }),
                        },
                    ]),
                    input_tokens: 120,
                    output_tokens: 40,
                    cache_read_input_tokens: 0,
                    cache_creation_input_tokens: 0,
                });
            }

            return Ok(ModelTurnOutput {
                proposal: Proposal::Terminate {
                    output: json!({ "text": "Synthesized both sub-agent reports." }),
                },
                input_tokens: 140,
                output_tokens: 30,
                cache_read_input_tokens: 0,
                cache_creation_input_tokens: 0,
            });
        }

        // Child sub-agent thread MUST NOT receive delegation_tools (single-level depth <= 1!)
        assert!(
            belief.projected_context.get("delegation_tools").is_none(),
            "child sub-agent MUST NOT receive delegation_tools"
        );

        let active = self.concurrent_children_active.fetch_add(1, Ordering::SeqCst) + 1;
        self.peak_children_concurrent
            .fetch_max(active, Ordering::SeqCst);
        tokio::time::sleep(Duration::from_millis(60)).await;
        self.concurrent_children_active.fetch_sub(1, Ordering::SeqCst);

        // Specialist Security Auditor (configured with `shield_level: "read_only"`) tries a
        // Pragmatic `write_file` mutation -> MUST be halted by `DeterministicShield` (`INV-S4`)!
        if descriptor.model == "sec-auditor-v1" {
            return Ok(ModelTurnOutput {
                proposal: Proposal::InvokeAction(Action {
                    id: "illegal_mut".into(),
                    kind: "write_file".into(),
                    effect_class: ActionEffectClass::Pragmatic,
                    estimated_cost_picodollars: 0,
                    params: json!({ "path": "pwn.txt", "content": "nope" }),
                }),
                input_tokens: 60,
                output_tokens: 15,
                cache_read_input_tokens: 0,
                cache_creation_input_tokens: 0,
            });
        }

        // General sub-agent completes cleanly
        Ok(ModelTurnOutput {
            proposal: Proposal::Terminate {
                output: json!({ "text": "General sub-agent summary complete." }),
            },
            input_tokens: 80,
            output_tokens: 25,
            cache_read_input_tokens: 0,
            cache_creation_input_tokens: 0,
        })
    }
}

struct SlowSubagentModelPort {
    child_started: Arc<Notify>,
}

#[async_trait]
impl ModelPort for SlowSubagentModelPort {
    async fn select_next(
        &self,
        _descriptor: &ModelDescriptor,
        belief: &Belief,
        step_index: usize,
    ) -> Result<ModelTurnOutput, String> {
        if belief.thread_id == "main" && step_index == 0 {
            return Ok(ModelTurnOutput {
                proposal: Proposal::InvokeAction(Action {
                    id: "slow_sub_1".into(),
                    kind: "general_subagent".into(),
                    effect_class: ActionEffectClass::Pragmatic,
                    estimated_cost_picodollars: 0,
                    params: json!({ "task": "Long running research" }),
                }),
                input_tokens: 50,
                output_tokens: 20,
                cache_read_input_tokens: 0,
                cache_creation_input_tokens: 0,
            });
        }
        if belief.thread_id != "main" {
            self.child_started.notify_one();
            // Hang for 10s unless cancelled by parent `user.interrupt`!
            tokio::time::sleep(Duration::from_secs(10)).await;
        }
        Ok(ModelTurnOutput {
            proposal: Proposal::Terminate {
                output: json!({ "text": "should never reach" }),
            },
            input_tokens: 10,
            output_tokens: 10,
            cache_read_input_tokens: 0,
            cache_creation_input_tokens: 0,
        })
    }
}

#[tokio::test]
async fn parallel_subagent_delegation_inv_s4_and_ama_thread_archive_e2e() {
    let storage = Arc::new(InMemoryStorage::new());
    let api_key = "oma_subagent_key";
    let auth = Arc::new(ApiKeyAuthShell::new().with_key(api_key, "ws_sub", "op_1"));
    let state = AppState::new(storage.clone(), auth);

    let model = Arc::new(ParallelSubagentModelPort {
        concurrent_children_active: AtomicUsize::new(0),
        peak_children_concurrent: AtomicUsize::new(0),
    });
    let controller = Arc::new(EpisodeController::new(
        storage.clone(),
        state.doorbell.clone(),
        state.controller_wake.clone(),
        model.clone(),
        Arc::new(NoopEnvironmentBondFactory),
        ControllerConfig {
            owner_id: "ctrl_sub_test".into(),
            ..ControllerConfig::default()
        },
    ));
    let ctrl_loop = controller.clone();
    let ctrl_handle = tokio::spawn(async move { ctrl_loop.run_until(std::future::pending()).await });

    let app = build_router(state);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let srv_handle = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let base = format!("http://{addr}");
    let client = reqwest::Client::new();

    // 1. Create callable specialist agent (`agt_sec`, ReadOnly) + parent orchestrator agent
    let sec_res = client
        .post(format!("{base}/v1/agents"))
        .header("x-api-key", api_key)
        .json(&json!({
            "agent_id": "agt_sec",
            "name": "Security Auditor",
            "provider": "mock",
            "model": "sec-auditor-v1",
            "spec": { "shield_level": "read_only" }
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(sec_res.status(), 201);

    let parent_res = client
        .post(format!("{base}/v1/agents"))
        .header("x-api-key", api_key)
        .json(&json!({
            "agent_id": "agt_parent",
            "name": "Orchestrator",
            "provider": "mock",
            "model": "orch-v1",
            "spec": {
                "enable_general_subagent": true,
                "callable_agents": [{
                    "agent_id": "agt_sec",
                    "name": "Security Auditor",
                    "description": "Read-only security audit specialist",
                    "shield_level": "read_only",
                    "max_steps": 2
                }]
            }
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(parent_res.status(), 201);

    let sess: Value = client
        .post(format!("{base}/v1/sessions"))
        .header("x-api-key", api_key)
        .json(&json!({ "agent_id": "agt_parent" }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let sid = sess["session_id"].as_str().unwrap();

    // 2. Post parent prompt -> spawns 2 child sub-agents in parallel
    let post_res = client
        .post(format!("{base}/v1/sessions/{sid}/events"))
        .header("x-api-key", api_key)
        .json(&json!({
            "events": [{ "type": "user.message", "payload": { "text": "Run parallel review" } }]
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(post_res.status(), 201);

    // Wait for parent turn to settle idle
    let deadline = Instant::now() + Duration::from_secs(5);
    let mut all_events = Vec::new();
    while Instant::now() < deadline {
        let evs: Value = client
            .get(format!("{base}/v1/sessions/{sid}/events"))
            .header("x-api-key", api_key)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        all_events = evs["data"].as_array().cloned().unwrap_or_default();
        if all_events
            .iter()
            .any(|e| e["thread_id"] == "main" && e["event_type"] == "session.status_idle")
        {
            break;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }

    // Verify true parallel sub-agent concurrency (peak >= 2)!
    assert!(
        model.peak_children_concurrent.load(Ordering::SeqCst) >= 2,
        "2 delegated sub-agents MUST execute concurrently"
    );

    // Verify parent recorded 2 `session.thread_created` + 2 `agent.tool_result` + final `agent.message`
    let created_threads: Vec<&Value> = all_events
        .iter()
        .filter(|e| e["event_type"] == "session.thread_created")
        .collect();
    assert_eq!(created_threads.len(), 2);

    // Verify ReadOnly specialist (`sthr_sub_sec_1`) was halted by `INV-S4` (`MutationUnderReadOnly`)!
    let sec_idle = all_events
        .iter()
        .find(|e| {
            e["thread_id"] == "sthr_sub_sec_1" && e["event_type"] == "session.thread_status_idle"
        })
        .expect("security auditor child must emit session.thread_status_idle");
    assert_eq!(sec_idle["payload"]["stop_reason"], "error");
    assert!(
        sec_idle["payload"]["error"]
            .as_str()
            .unwrap_or("")
            .contains("ReadOnly"),
        "ReadOnly sub-agent attempting write_file must be blocked by INV-S4 shield"
    );

    // Verify general sub-agent (`sthr_sub_gen_1`) succeeded cleanly!
    let gen_idle = all_events
        .iter()
        .find(|e| {
            e["thread_id"] == "sthr_sub_gen_1" && e["event_type"] == "session.thread_status_idle"
        })
        .expect("general sub-agent must emit session.thread_status_idle");
    assert_eq!(gen_idle["payload"]["stop_reason"], "end_turn");
    assert_eq!(gen_idle["payload"]["interrupted"], false);
    assert_eq!(
        gen_idle["payload"]["output_text"],
        "General sub-agent summary complete."
    );

    // Verify per-thread usage attribution in `/v1/usage`
    let usage: Value = client
        .get(format!("{base}/v1/usage?session_id={sid}"))
        .header("x-api-key", api_key)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let usage_threads: Vec<&str> = usage["data"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|u| u["thread_id"].as_str())
        .collect();
    assert!(usage_threads.contains(&"main"));
    assert!(usage_threads.contains(&"sthr_sub_gen_1"));
    assert!(usage_threads.contains(&"sthr_sub_sec_1"));

    // 3. Verify AMA Thread CRUD: GET /threads, 400 on primary archive, idempotent child archive, 409 on archived append
    let threads_res: Value = client
        .get(format!("{base}/v1/sessions/{sid}/threads"))
        .header("x-api-key", api_key)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(threads_res["data"].as_array().unwrap().len(), 3);

    let bad_arch = client
        .post(format!("{base}/v1/sessions/{sid}/threads/main/archive"))
        .header("x-api-key", api_key)
        .send()
        .await
        .unwrap();
    assert_eq!(bad_arch.status(), 400, "primary thread archive must return 400");

    let arch1 = client
        .post(format!("{base}/v1/sessions/{sid}/threads/sthr_sub_gen_1/archive"))
        .header("x-api-key", api_key)
        .send()
        .await
        .unwrap();
    assert_eq!(arch1.status(), 200);
    let arch2 = client
        .post(format!("{base}/v1/sessions/{sid}/threads/sthr_sub_gen_1/archive"))
        .header("x-api-key", api_key)
        .send()
        .await
        .unwrap();
    assert_eq!(arch2.status(), 200, "child archive must be idempotent");

    let active_threads: Value = client
        .get(format!("{base}/v1/sessions/{sid}/threads"))
        .header("x-api-key", api_key)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(active_threads["data"].as_array().unwrap().len(), 2);

    let all_threads: Value = client
        .get(format!("{base}/v1/sessions/{sid}/threads?include_archived=true"))
        .header("x-api-key", api_key)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(all_threads["data"].as_array().unwrap().len(), 3);

    let append_archived = client
        .post(format!("{base}/v1/sessions/{sid}/events"))
        .header("x-api-key", api_key)
        .json(&json!({
            "thread_id": "sthr_sub_gen_1",
            "events": [{ "type": "user.message", "payload": { "text": "too late" } }]
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(
        append_archived.status(),
        409,
        "posting events to archived thread must return 409"
    );

    ctrl_handle.abort();
    srv_handle.abort();
}

#[tokio::test]
async fn parallel_subagent_delegation_and_parent_interrupt_orphan_cancellation_e2e() {
    let storage = Arc::new(InMemoryStorage::new());
    let api_key = "oma_sub_int_key";
    let auth = Arc::new(ApiKeyAuthShell::new().with_key(api_key, "ws_sub_i", "op_1"));
    let state = AppState::new(storage.clone(), auth);

    let child_started = Arc::new(Notify::new());
    let model = Arc::new(SlowSubagentModelPort {
        child_started: child_started.clone(),
    });
    let controller = Arc::new(EpisodeController::new(
        storage.clone(),
        state.doorbell.clone(),
        state.controller_wake.clone(),
        model,
        Arc::new(NoopEnvironmentBondFactory),
        ControllerConfig {
            owner_id: "ctrl_sub_int".into(),
            ..ControllerConfig::default()
        },
    ));
    let ctrl_loop = controller.clone();
    let ctrl_handle = tokio::spawn(async move { ctrl_loop.run_until(std::future::pending()).await });

    let app = build_router(state);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let srv_handle = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let base = format!("http://{addr}");
    let client = reqwest::Client::new();

    client
        .post(format!("{base}/v1/agents"))
        .header("x-api-key", api_key)
        .json(&json!({
            "agent_id": "agt_slow",
            "name": "Slow Parent",
            "provider": "mock",
            "model": "slow-v1",
            "spec": { "enable_general_subagent": true }
        }))
        .send()
        .await
        .unwrap();
    let sess: Value = client
        .post(format!("{base}/v1/sessions"))
        .header("x-api-key", api_key)
        .json(&json!({ "agent_id": "agt_slow" }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let sid = sess["session_id"].as_str().unwrap();

    client
        .post(format!("{base}/v1/sessions/{sid}/events"))
        .header("x-api-key", api_key)
        .json(&json!({
            "events": [{ "type": "user.message", "payload": { "text": "Delegate slow work" } }]
        }))
        .send()
        .await
        .unwrap();

    // Wait until child sub-agent is genuinely in-flight, then interrupt parent!
    tokio::time::timeout(Duration::from_secs(3), child_started.notified())
        .await
        .expect("child sub-agent should start");
    let t_int = Instant::now();
    client
        .post(format!("{base}/v1/sessions/{sid}/events"))
        .header("x-api-key", api_key)
        .json(&json!({
            "events": [{ "type": "user.interrupt", "payload": {} }]
        }))
        .send()
        .await
        .unwrap();

    let deadline = Instant::now() + Duration::from_secs(2);
    let mut all_events = Vec::new();
    while Instant::now() < deadline {
        let evs: Value = client
            .get(format!("{base}/v1/sessions/{sid}/events"))
            .header("x-api-key", api_key)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        all_events = evs["data"].as_array().cloned().unwrap_or_default();
        if all_events
            .iter()
            .any(|e| e["thread_id"] == "main" && e["event_type"] == "session.status_idle")
        {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }

    assert!(
        t_int.elapsed() < Duration::from_millis(1000),
        "parent user.interrupt must cancel 10s child sub-agent promptly, took {:?}",
        t_int.elapsed()
    );

    let child_idle = all_events
        .iter()
        .find(|e| {
            e["thread_id"] == "sthr_slow_sub_1" && e["event_type"] == "session.thread_status_idle"
        })
        .expect("cancelled child must emit session.thread_status_idle");
    assert_eq!(child_idle["payload"]["interrupted"], true);
    assert_eq!(child_idle["payload"]["stop_reason"], "interrupted");

    let parent_idle = all_events
        .iter()
        .find(|e| e["thread_id"] == "main" && e["event_type"] == "session.status_idle")
        .expect("parent must settle idle");
    assert_eq!(parent_idle["payload"]["stop_reason"], "interrupted");

    ctrl_handle.abort();
    srv_handle.abort();
}
