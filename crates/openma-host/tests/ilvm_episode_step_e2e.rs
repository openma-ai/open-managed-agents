//! End-to-end verification of ILVM `episode_step_v1` driving Ring 3 Rust Tokio
//! (`crates/openma-host/src/generated/episode_step_v1_tokio.rs`) over real `StoragePort`,
//! real `ModelPort`, and real `tokio::sync::mpsc` mid-LLM `user.interrupt` cancellation.

use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

use async_trait::async_trait;
use openma_core::bonds::ModelDescriptor;
use openma_core::generated::episode_step_v1::{
    Effect, EffectOutcome, EpisodeStep, Input, Machine, OnViolation, StepOutcome, StepPhase,
};
use openma_core::pomdp::{Action, ActionEffectClass, Belief, Budget, Proposal, ShieldLevel};
use openma_host::episode_driver::{
    HostEpisodeStepConfig, HostEpisodeStepPort, execute_ilvm_episode_step,
};
use openma_host::generated::episode_step_v1_tokio::{
    EpisodeStepAsyncPort, InterruptSignal, drive_tokio,
};
use openma_host::model_port::{ModelPort, ModelTurnOutput};
use openma_storage::memory::InMemoryStorage;
use openma_storage::tiering::ImmutableManifestCache;
use openma_storage::{NewEventInput, StoragePort, ThreadKey};
use serde_json::json;

struct ScriptedModelPort {
    proposal: Proposal,
    delay: Duration,
    calls: Arc<AtomicUsize>,
}

#[async_trait]
impl ModelPort for ScriptedModelPort {
    async fn select_next(
        &self,
        _descriptor: &ModelDescriptor,
        _belief: &Belief,
        _step_index: usize,
    ) -> Result<ModelTurnOutput, String> {
        self.calls.fetch_add(1, Ordering::SeqCst);
        if !self.delay.is_zero() {
            tokio::time::sleep(self.delay).await;
        }
        Ok(ModelTurnOutput {
            proposal: self.proposal.clone(),
            input_tokens: 120,
            output_tokens: 40,
            cache_read_input_tokens: 0,
            cache_creation_input_tokens: 0,
        })
    }
}

fn default_cfg(key: ThreadKey, expected_epoch: u64, shield_level: ShieldLevel) -> HostEpisodeStepConfig {
    HostEpisodeStepConfig {
        key,
        expected_lease_epoch: expected_epoch,
        owner_id: "host_ilvm_tokio_test".to_string(),
        lease_ttl_ms: 30_000,
        default_descriptor: ModelDescriptor {
            provider: "anthropic".to_string(),
            model: "claude-sonnet-4-6".to_string(),
            provider_config_id: None,
        },
        default_shield_level: shield_level,
        default_budget: Budget {
            max_steps: 8,
            spent_steps: 0,
            max_cost_picodollars: 5_000_000_000,
            spent_cost_picodollars: 0,
        },
    }
}

async fn seed_user_message(storage: &Arc<dyn StoragePort>, key: &ThreadKey, text: &str) {
    storage.ensure_thread(key, 1_000).await.unwrap();
    storage
        .append_user_events(
            key,
            0,
            &[NewEventInput {
                event_id: "ev_u1".to_string(),
                event_type: "user.message".to_string(),
                dedupe_key: None,
                payload: json!({ "text": text }),
                is_user_input: true,
                created_at_ms: 1_001,
            }],
            1_001,
        )
        .await
        .unwrap();
}

#[tokio::test]
async fn ilvm_episode_step_tokio_completes_and_settles_with_usage() {
    let storage: Arc<dyn StoragePort> = Arc::new(InMemoryStorage::new());
    let key = ThreadKey::new("default", "sess_ilvm_ok", "main");
    seed_user_message(&storage, &key, "summarize architecture").await;

    let calls = Arc::new(AtomicUsize::new(0));
    let model: Arc<dyn ModelPort> = Arc::new(ScriptedModelPort {
        proposal: Proposal::Terminate {
            output: json!({ "text": "Driven by ILVM episode_step_v1!" }),
        },
        delay: Duration::ZERO,
        calls: Arc::clone(&calls),
    });

    let port = HostEpisodeStepPort::new(
        Arc::clone(&storage),
        model,
        None,
        Arc::new(ImmutableManifestCache::new(64)),
        default_cfg(key.clone(), 0, ShieldLevel::AskBeforeMutate),
    );
    let (_tx, mut rx) = tokio::sync::mpsc::channel(4);
    let exec = execute_ilvm_episode_step(&port, &mut rx).await.unwrap();

    assert_eq!(exec.phase, StepPhase::Settled);
    assert_eq!(exec.outcome, StepOutcome::SettledIdle);
    assert_eq!(exec.steps_committed, 1);
    assert_eq!(calls.load(Ordering::SeqCst), 1);

    let receipt = exec.receipt.expect("settled receipt");
    assert_eq!(receipt.phase, "idle");
    assert_eq!(receipt.committed, 3);
    assert_eq!(receipt.applied_seq, 4);

    let events = storage.list_thread_events(&key, 0).await.unwrap();
    assert_eq!(events.len(), 4);
    assert_eq!(events[2].event_type, "agent.message");
    assert_eq!(events[2].payload["ilvm_protocol"], "episode_step_v1");
    let usage = storage.list_usage_events("default", Some("sess_ilvm_ok")).await.unwrap();
    assert_eq!(usage.len(), 1);
    assert_eq!(usage[0].input_tokens, 120);
}

#[tokio::test]
async fn ilvm_episode_step_tokio_parks_on_tool_and_suspends_on_shield_mutation() {
    // 1. Epistemic tool action -> Cold Hibernate `ParkedForCalls` (`ParkedTools`)
    let storage: Arc<dyn StoragePort> = Arc::new(InMemoryStorage::new());
    let key_tool = ThreadKey::new("default", "sess_ilvm_park", "main");
    seed_user_message(&storage, &key_tool, "read file").await;

    let tool_model: Arc<dyn ModelPort> = Arc::new(ScriptedModelPort {
        proposal: Proposal::InvokeAction(Action {
            id: "call_1".to_string(),
            kind: "read_file".to_string(),
            params: json!({ "path": "Cargo.toml" }),
            effect_class: ActionEffectClass::Epistemic,
            estimated_cost_picodollars: 0,
        }),
        delay: Duration::ZERO,
        calls: Arc::new(AtomicUsize::new(0)),
    });
    let port_tool = HostEpisodeStepPort::new(
        Arc::clone(&storage),
        tool_model,
        None,
        Arc::new(ImmutableManifestCache::new(64)),
        default_cfg(key_tool.clone(), 0, ShieldLevel::AskBeforeMutate),
    );
    let (_tx1, mut rx1) = tokio::sync::mpsc::channel(4);
    let exec_tool = execute_ilvm_episode_step(&port_tool, &mut rx1).await.unwrap();
    assert_eq!(exec_tool.phase, StepPhase::ParkedForCalls);
    assert_eq!(exec_tool.outcome, StepOutcome::ParkedTools);
    assert_eq!(exec_tool.receipt.unwrap().open_calls_count, 1);

    // 2. Irreversible mutating action under `AskBeforeMutate` -> `SuspendedForAuth`
    let key_susp = ThreadKey::new("default", "sess_ilvm_susp", "main");
    seed_user_message(&storage, &key_susp, "delete prod db").await;
    let susp_model: Arc<dyn ModelPort> = Arc::new(ScriptedModelPort {
        proposal: Proposal::InvokeAction(Action {
            id: "call_2".to_string(),
            kind: "bash".to_string(),
            params: json!({ "cmd": "rm -rf /tmp/x" }),
            effect_class: ActionEffectClass::ExternalMutating,
            estimated_cost_picodollars: 0,
        }),
        delay: Duration::ZERO,
        calls: Arc::new(AtomicUsize::new(0)),
    });
    let port_susp = HostEpisodeStepPort::new(
        Arc::clone(&storage),
        susp_model,
        None,
        Arc::new(ImmutableManifestCache::new(64)),
        default_cfg(key_susp.clone(), 0, ShieldLevel::AskBeforeMutate),
    );
    let (_tx2, mut rx2) = tokio::sync::mpsc::channel(4);
    let exec_susp = execute_ilvm_episode_step(&port_susp, &mut rx2).await.unwrap();
    assert_eq!(exec_susp.phase, StepPhase::SuspendedForAuth);
    assert_eq!(exec_susp.outcome, StepOutcome::SuspendedAuth);
}

#[tokio::test]
async fn ilvm_episode_step_tokio_real_async_user_interrupt_cancels_mid_llm() {
    let storage: Arc<dyn StoragePort> = Arc::new(InMemoryStorage::new());
    let key = ThreadKey::new("default", "sess_ilvm_intr", "main");
    seed_user_message(&storage, &key, "slow reasoning task").await;

    let slow_model: Arc<dyn ModelPort> = Arc::new(ScriptedModelPort {
        proposal: Proposal::Terminate {
            output: json!({ "text": "should never commit" }),
        },
        delay: Duration::from_secs(10),
        calls: Arc::new(AtomicUsize::new(0)),
    });
    let port = HostEpisodeStepPort::new(
        Arc::clone(&storage),
        slow_model,
        None,
        Arc::new(ImmutableManifestCache::new(64)),
        default_cfg(key.clone(), 0, ShieldLevel::AskBeforeMutate),
    );

    let (tx, mut rx) = tokio::sync::mpsc::channel(4);
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(25)).await;
        let _ = tx.send(InterruptSignal::UserInterrupt).await;
    });

    let exec = tokio::time::timeout(
        Duration::from_secs(2),
        execute_ilvm_episode_step(&port, &mut rx),
    )
    .await
    .expect("interrupt must cancel 10s LLM future promptly")
    .unwrap();

    assert_eq!(exec.phase, StepPhase::Interrupted);
    assert_eq!(exec.outcome, StepOutcome::InterruptedByUser);
    assert_eq!(exec.steps_committed, 0);
    assert!(exec.receipt.is_none());
    // Zero runner events committed to EventLog!
    assert_eq!(storage.list_thread_events(&key, 0).await.unwrap().len(), 1);
}

#[tokio::test]
async fn ilvm_episode_step_tokio_skips_quiescent_and_fail_closes_ambiguous_commit() {
    // 1. Quiescent thread -> SkippedQuiescent with 0 LLM calls
    let storage: Arc<dyn StoragePort> = Arc::new(InMemoryStorage::new());
    let key = ThreadKey::new("default", "sess_ilvm_quiet", "main");
    storage.ensure_thread(&key, 1_000).await.unwrap();
    let calls = Arc::new(AtomicUsize::new(0));
    let model: Arc<dyn ModelPort> = Arc::new(ScriptedModelPort {
        proposal: Proposal::Terminate { output: json!({}) },
        delay: Duration::ZERO,
        calls: Arc::clone(&calls),
    });
    let port = HostEpisodeStepPort::new(
        Arc::clone(&storage),
        model,
        None,
        Arc::new(ImmutableManifestCache::new(64)),
        default_cfg(key, 0, ShieldLevel::AskBeforeMutate),
    );
    let (_tx, mut rx) = tokio::sync::mpsc::channel(4);
    let exec = execute_ilvm_episode_step(&port, &mut rx).await.unwrap();
    assert_eq!(exec.phase, StepPhase::Skipped);
    assert_eq!(exec.outcome, StepOutcome::SkippedQuiescent);
    assert_eq!(calls.load(Ordering::SeqCst), 0);

    // 2. Anti-vacuity: Ambiguous `CommitRunnerTurn` MUST drop lease & NEVER call `FinalizeSettle`!
    struct AmbiguousCommitPort {
        finalize_calls: AtomicUsize,
    }
    impl EpisodeStepAsyncPort for AmbiguousCommitPort {
        async fn execute<'a>(
            &'a self,
            effect: Effect,
            _state: &'a EpisodeStep,
        ) -> EffectOutcome {
            match effect {
                Effect::AcquireFencedLease => {
                    EffectOutcome::AcquireFencedLeaseOk(openma_core::generated::episode_step_v1::ThreadContext)
                }
                Effect::LoadBeliefWindow { .. } => {
                    EffectOutcome::LoadBeliefWindowOk(openma_core::generated::episode_step_v1::BeliefWindow)
                }
                Effect::ProposeLlmTurn { .. } => {
                    EffectOutcome::ProposeLlmTurnOk(openma_core::generated::episode_step_v1::LlmTurn)
                }
                Effect::EvaluateShield { .. } => {
                    EffectOutcome::EvaluateShieldOk(openma_core::generated::episode_step_v1::ShieldVerdict)
                }
                Effect::ClassifyShieldRoute { .. } => {
                    EffectOutcome::ClassifyShieldRouteOk(openma_core::generated::episode_step_v1::ShieldRoute::Complete)
                }
                Effect::CommitRunnerTurn { .. }
                | Effect::ExecuteInlineTools { .. }
                | Effect::CommitInlineToolTurn { .. } => EffectOutcome::Ambiguous,
                Effect::FinalizeSettle { .. } | Effect::FinalizePark { .. } => {
                    self.finalize_calls.fetch_add(1, Ordering::SeqCst);
                    EffectOutcome::Rejected
                }
                Effect::ReleaseFencedLease { .. } => EffectOutcome::ReleaseFencedLeaseOk(true),
            }
        }
    }

    let amb_port = AmbiguousCommitPort {
        finalize_calls: AtomicUsize::new(0),
    };
    let mut m: Machine = Machine::new();
    let out = drive_tokio(&mut m, Input::StartExecuteStep, &amb_port, 16, OnViolation::FailFast)
        .await
        .unwrap();
    assert_eq!(out.finished, Some(Err("ambiguous_commit_turn")));
    assert_eq!(m.state.phase, StepPhase::NeedsReconcile);
    assert_eq!(m.state.outcome, StepOutcome::NeedsReconcile);
    assert_eq!(amb_port.finalize_calls.load(Ordering::SeqCst), 0);

    // 3. Anti-vacuity (`INV_ES_PRECOMMIT_ABORT_RELEASES_LEASE`): pre-commit LLM failure MUST
    //    enter `ReleasingLease` and execute explicit `ReleaseFencedLease` before settling to `NeedsReconcile`!
    struct PrecommitFailPort {
        release_calls: AtomicUsize,
    }
    impl EpisodeStepAsyncPort for PrecommitFailPort {
        async fn execute<'a>(
            &'a self,
            effect: Effect,
            _state: &'a EpisodeStep,
        ) -> EffectOutcome {
            match effect {
                Effect::AcquireFencedLease => {
                    EffectOutcome::AcquireFencedLeaseOk(openma_core::generated::episode_step_v1::ThreadContext)
                }
                Effect::LoadBeliefWindow { .. } => {
                    EffectOutcome::LoadBeliefWindowOk(openma_core::generated::episode_step_v1::BeliefWindow)
                }
                Effect::ProposeLlmTurn { .. } => EffectOutcome::Ambiguous,
                Effect::ReleaseFencedLease { .. } => {
                    self.release_calls.fetch_add(1, Ordering::SeqCst);
                    EffectOutcome::ReleaseFencedLeaseOk(true)
                }
                _ => EffectOutcome::Rejected,
            }
        }
    }
    let fail_port = PrecommitFailPort {
        release_calls: AtomicUsize::new(0),
    };
    let mut m2: Machine = Machine::new();
    let out1 = drive_tokio(&mut m2, Input::StartExecuteStep, &fail_port, 16, OnViolation::FailFast)
        .await
        .unwrap();
    assert_eq!(out1.finished, Some(Err("propose_llm_failed")));
    assert_eq!(m2.state.phase, StepPhase::ReleasingLease);
    assert_eq!(fail_port.release_calls.load(Ordering::SeqCst), 0);
    let out2 = drive_tokio(
        &mut m2,
        Input::StartReleaseAbortedLease,
        &fail_port,
        8,
        OnViolation::FailFast,
    )
    .await
    .unwrap();
    assert_eq!(out2.finished, Some(Ok(())));
    assert_eq!(m2.state.phase, StepPhase::NeedsReconcile);
    assert_eq!(m2.state.lease, openma_core::generated::episode_step_v1::LeaseStatus::Free);
    assert!(m2.state.lease_cleanup_attempted);
    assert_eq!(fail_port.release_calls.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn ilvm_episode_step_executes_inline_tools_and_chains_follow_up_turn() {
    use openma_core::bonds::{ServerToolRequest, ServerToolResponse};
    use openma_host::ports::ServerToolBondPort;
    use std::collections::BTreeMap;

    struct StubServerTool;
    #[async_trait]
    impl ServerToolBondPort for StubServerTool {
        async fn invoke(&self, req: ServerToolRequest) -> ServerToolResponse {
            let mut meta = BTreeMap::new();
            meta.insert("tool".to_string(), req.tool_name);
            ServerToolResponse::Ok {
                output: json!({ "markdown": "# Live Fetch Result" }),
                metadata: meta,
            }
        }
    }

    struct TwoTurnModel {
        calls: AtomicUsize,
    }
    #[async_trait]
    impl ModelPort for TwoTurnModel {
        async fn select_next(
            &self,
            _descriptor: &ModelDescriptor,
            belief: &Belief,
            _step_index: usize,
        ) -> Result<ModelTurnOutput, String> {
            let n = self.calls.fetch_add(1, Ordering::SeqCst);
            if n == 0 {
                Ok(ModelTurnOutput {
                    proposal: Proposal::InvokeAction(Action {
                        id: "call_wf_1".to_string(),
                        kind: "web_fetch".to_string(),
                        effect_class: ActionEffectClass::Epistemic,
                        estimated_cost_picodollars: 0,
                        params: json!({ "url": "https://example.com" }),
                    }),
                    input_tokens: 10,
                    output_tokens: 5,
                    cache_read_input_tokens: 0,
                    cache_creation_input_tokens: 0,
                })
            } else {
                let saw_res = belief
                    .projected_context
                    .to_string()
                    .contains("Live Fetch Result");
                assert!(saw_res, "second LLM turn must observe inline tool result");
                Ok(ModelTurnOutput {
                    proposal: Proposal::Terminate {
                        output: json!({ "text": "Fetched and summarized!" }),
                    },
                    input_tokens: 12,
                    output_tokens: 6,
                    cache_read_input_tokens: 0,
                    cache_creation_input_tokens: 0,
                })
            }
        }
    }

    let storage: Arc<dyn StoragePort> = Arc::new(InMemoryStorage::new());
    let key = ThreadKey::new("default", "sess_inline_1", "main");
    seed_user_message(&storage, &key, "fetch example.com").await;
    let model = Arc::new(TwoTurnModel {
        calls: AtomicUsize::new(0),
    });

    // Step 1: executes inline `web_fetch`, commits tool_use + tool_result, settles with `ready_kind=immediate`!
    let port1 = HostEpisodeStepPort::new(
        Arc::clone(&storage),
        Arc::clone(&model) as Arc<dyn ModelPort>,
        None,
        Arc::new(ImmutableManifestCache::new(64)),
        default_cfg(key.clone(), 0, ShieldLevel::Standard),
    )
    .with_server_tool_port(Arc::new(StubServerTool));
    let (_tx1, mut rx1) = tokio::sync::mpsc::channel(4);
    let exec1 = execute_ilvm_episode_step(&port1, &mut rx1).await.unwrap();
    assert_eq!(exec1.phase, StepPhase::Settled);
    assert_eq!(exec1.outcome, StepOutcome::SettledInlineTools);
    assert_eq!(exec1.receipt.as_ref().unwrap().ready_kind, "immediate");

    // Step 2: immediately runs follow-up LLM turn with epoch=1 and settles idle (`ready_kind=none`)!
    let port2 = HostEpisodeStepPort::new(
        Arc::clone(&storage),
        model,
        None,
        Arc::new(ImmutableManifestCache::new(64)),
        default_cfg(key, 1, ShieldLevel::Standard),
    )
    .with_server_tool_port(Arc::new(StubServerTool));
    let (_tx2, mut rx2) = tokio::sync::mpsc::channel(4);
    let exec2 = execute_ilvm_episode_step(&port2, &mut rx2).await.unwrap();
    assert_eq!(exec2.phase, StepPhase::Settled);
    assert_eq!(exec2.outcome, StepOutcome::SettledIdle);
    assert_eq!(exec2.receipt.as_ref().unwrap().ready_kind, "none");
}

#[tokio::test]
async fn native_rust_env_bond_http_server_enforces_ilvm_cri_csi_and_epoch_fencing() {
    use openma_core::bonds::{EnvironmentBondRequest, EnvironmentBondResponse};
    use openma_host::bond_adapters::LocalEnvironmentBondFactory;
    use openma_host::env_bond_server::{EnvBondServerState, build_env_bond_router};
    use openma_host::ports::EnvironmentBondFactory;

    let workdir = std::env::temp_dir().join(format!(
        "openma-env-bond-srv-test-{}",
        std::process::id()
    ));
    let _ = std::fs::remove_dir_all(&workdir);
    std::fs::create_dir_all(&workdir).unwrap();

    let factory: Arc<dyn EnvironmentBondFactory> =
        Arc::new(LocalEnvironmentBondFactory::new(workdir.clone()));
    let app = build_env_bond_router(EnvBondServerState::new("rust-env-local", factory));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let srv = tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });

    let client = reqwest::Client::builder().no_proxy().build().unwrap();
    let base = format!("http://{addr}");

    let health: serde_json::Value = client
        .get(format!("{base}/healthz"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(health["status"], "ok");
    assert_eq!(health["ilvm_protocol"], "environment_bond_lease_v1");

    let prov: EnvironmentBondResponse = client
        .post(format!("{base}/v1/env-bond"))
        .json(&EnvironmentBondRequest::Provision {
            template_id: "local".to_string(),
            workspace_id: "ws_1".to_string(),
            session_id: "sess_1".to_string(),
            mount_memory_stores: vec![],
            prep_strategy: None,
            layer_plan: None,
            resolved_artifact_ref: None,
            network_policy: None,
            compiled_firewall: None,
            egress_env: Default::default(),
        })
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let instance_id = match prov {
        EnvironmentBondResponse::Ok { instance_id, .. } => instance_id,
        other => panic!("unexpected provision response: {other:?}"),
    };

    let claim: EnvironmentBondResponse = client
        .post(format!("{base}/v1/env-bond"))
        .json(&EnvironmentBondRequest::ClaimLease {
            instance_id: instance_id.clone(),
            expected_epoch: 0,
            owner_id: "ctl_1".to_string(),
            ttl_ms: 30_000,
        })
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(matches!(claim, EnvironmentBondResponse::Ok { epoch: 1, .. }));

    // Stale epoch 0 must be fenced (409 STALE_LEASE_EPOCH)
    let stale = client
        .post(format!("{base}/v1/env-bond"))
        .json(&EnvironmentBondRequest::ExecCommand {
            instance_id: instance_id.clone(),
            lease_epoch: 0,
            command: "echo nope".to_string(),
            timeout_ms: 5000,
        })
        .send()
        .await
        .unwrap();
    assert_eq!(stale.status(), reqwest::StatusCode::CONFLICT);

    // Write + Read + Exec under valid epoch 1
    let wr: EnvironmentBondResponse = client
        .post(format!("{base}/v1/env-bond"))
        .json(&EnvironmentBondRequest::WriteFile {
            instance_id: instance_id.clone(),
            lease_epoch: 1,
            path: "hello.txt".to_string(),
            content_base64: openma_host::auth::base64url_encode(b"rust-env-bond-ok"),
        })
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(matches!(wr, EnvironmentBondResponse::Ok { .. }));

    let rd: EnvironmentBondResponse = client
        .post(format!("{base}/v1/env-bond"))
        .json(&EnvironmentBondRequest::ReadFile {
            instance_id: instance_id.clone(),
            lease_epoch: 1,
            path: "hello.txt".to_string(),
        })
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    match rd {
        EnvironmentBondResponse::Ok { payload, .. } => {
            assert_eq!(payload["content"], "rust-env-bond-ok");
        }
        other => panic!("unexpected read response: {other:?}"),
    }

    let tomb: EnvironmentBondResponse = client
        .post(format!("{base}/v1/env-bond"))
        .json(&EnvironmentBondRequest::Tombstone {
            instance_id: instance_id.clone(),
        })
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(matches!(tomb, EnvironmentBondResponse::Ok { .. }));

    // Absorbing tombstone -> 410 GONE
    let after = client
        .post(format!("{base}/v1/env-bond"))
        .json(&EnvironmentBondRequest::ClaimLease {
            instance_id,
            expected_epoch: 1,
            owner_id: "ctl_2".to_string(),
            ttl_ms: 30_000,
        })
        .send()
        .await
        .unwrap();
    assert_eq!(after.status(), reqwest::StatusCode::GONE);

    srv.abort();
    let _ = std::fs::remove_dir_all(&workdir);
}
