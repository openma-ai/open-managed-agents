//! Regression test for Issue #775 (`INV-S2` WAL-first Pragmatic tool dispatch):
//! 1. Proves `agent.tool_use` is durably committed to `session_events` BEFORE a `Pragmatic`
//!    tool (e.g. `bash` appending a side effect) begins execution.
//! 2. Simulates a controller crash/failover immediately after the tool executes its side effect
//!    (before `agent.tool_result` can be written), then hands over to Controller B:
//!    - Controller B reconciles the orphaned WAL `agent.tool_use` as `Observation::Ambiguous`
//!      (`recovered_from_wal: true`).
//!    - Even if the LLM blindly proposes the same `bash` command again, `DeterministicShield`
//!      (`INV-S2`) rejects the duplicate side effect so the side effect runs ONLY ONCE.

#![forbid(unsafe_code)]

use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

use async_trait::async_trait;
use openma_core::bonds::ModelDescriptor;
use openma_core::pomdp::{Action, ActionEffectClass, Belief, Observation, Proposal};
use openma_core::protocol::{AgentRecord, SessionRecord};
use openma_host::controller::{ControllerConfig, EpisodeController};
use openma_host::doorbell::SessionDoorbell;
use openma_host::model_port::{ModelPort, ModelTurnOutput};
use openma_host::ports::{EnvironmentBondFactory, EnvironmentSession};
use openma_storage::memory::InMemoryStorage;
use openma_storage::{NewEventInput, StoragePort, ThreadHeadPatch, ThreadKey};
use serde_json::json;
use tokio::sync::Notify;

struct WalInspectingEnvSession {
    storage: Arc<InMemoryStorage>,
    key: ThreadKey,
    wal_seen_before_exec: Arc<AtomicUsize>,
    side_effect_runs: Arc<AtomicUsize>,
    fail_lease_after_exec: bool,
}

#[async_trait]
impl EnvironmentSession for WalInspectingEnvSession {
    fn root_display(&self) -> String {
        "/tmp/wal-test".into()
    }

    fn lease_epoch(&self) -> u64 {
        1
    }

    fn lease_state_label(&self) -> String {
        "Released".into()
    }

    async fn step_async(&self, action: &Action, _timeout: Duration) -> Observation {
        // Assert `agent.tool_use` for this exact call_id is ALREADY durable in EventLog!
        let evs = self
            .storage
            .list_thread_events(&self.key, 0)
            .await
            .unwrap_or_default();
        if evs.iter().any(|e| {
            e.event_type == "agent.tool_use"
                && e.payload.get("call_id").and_then(|v| v.as_str()) == Some(action.id.as_str())
        }) {
            self.wal_seen_before_exec.fetch_add(1, Ordering::SeqCst);
        }

        // Execute the irreversible side effect once
        self.side_effect_runs.fetch_add(1, Ordering::SeqCst);

        if self.fail_lease_after_exec {
            // Simulate Controller A crashing / losing its lease right after the side effect ran
            // by stealing the lease from underneath Controller A so its `agent.tool_result` fails!
            let _ = self
                .storage
                .acquire_lease(&self.key, 1, "crash_stealer", i64::MAX / 2, 1)
                .await;
        }

        Observation::Deterministic {
            action_id: action.id.clone(),
            payload: json!({ "stdout": "effect\n", "exit_code": 0 }),
            cost_picodollars: 0,
        }
    }

    fn release_and_tombstone(&self) -> Result<(), String> {
        Ok(())
    }
}

struct WalInspectingEnvFactory {
    storage: Arc<InMemoryStorage>,
    key: ThreadKey,
    wal_seen_before_exec: Arc<AtomicUsize>,
    side_effect_runs: Arc<AtomicUsize>,
    fail_lease_after_exec: bool,
}

impl EnvironmentBondFactory for WalInspectingEnvFactory {
    fn provision_and_claim(
        &self,
        _session_id: &str,
        _thread_id: &str,
    ) -> Result<Arc<dyn EnvironmentSession>, String> {
        Ok(Arc::new(WalInspectingEnvSession {
            storage: self.storage.clone(),
            key: self.key.clone(),
            wal_seen_before_exec: self.wal_seen_before_exec.clone(),
            side_effect_runs: self.side_effect_runs.clone(),
            fail_lease_after_exec: self.fail_lease_after_exec,
        }))
    }
}

struct BlindRetryBashModel {
    calls: AtomicUsize,
}

#[async_trait]
impl ModelPort for BlindRetryBashModel {
    async fn select_next(
        &self,
        _descriptor: &ModelDescriptor,
        _belief: &Belief,
        _step_index: usize,
    ) -> Result<ModelTurnOutput, String> {
        let n = self.calls.fetch_add(1, Ordering::SeqCst) + 1;
        Ok(ModelTurnOutput {
            proposal: Proposal::InvokeAction(Action {
                id: format!("bash_call_{n}"),
                kind: "bash".into(),
                effect_class: ActionEffectClass::Pragmatic,
                estimated_cost_picodollars: 0,
                params: json!({ "command": "printf 'effect\\n' >> effects" }),
            }),
            input_tokens: 50,
            output_tokens: 20,
            cache_read_input_tokens: 0,
            cache_creation_input_tokens: 0,
        })
    }
}

#[tokio::test]
async fn issue_775_pragmatic_tool_wal_prevents_duplicate_side_effect_on_failover() {
    let storage = Arc::new(InMemoryStorage::new());
    let key = ThreadKey::new("ws_wal", "sess_wal_1", "main");
    let now = 1_766_500_000_000i64;

    storage
        .create_agent(AgentRecord {
            workspace_id: "ws_wal".into(),
            agent_id: "agt_wal".into(),
            name: "WAL Agent".into(),
            version: 1,
            provider: "mock".into(),
            model: "mock-v1".into(),
            harness: "pomdp-shielded".into(),
            spec: json!({}),
            archived_at_ms: None,
            created_at_ms: now,
            updated_at_ms: now,
        })
        .await
        .unwrap();
    storage
        .create_session(SessionRecord {
            workspace_id: "ws_wal".into(),
            session_id: "sess_wal_1".into(),
            agent_id: "agt_wal".into(),
            agent_version: 1,
            config: json!({}),
            status: "idle".into(),
            created_at_ms: now,
            updated_at_ms: now,
        })
        .await
        .unwrap();
    storage.ensure_thread(&key, now).await.unwrap();
    storage
        .append_user_events(
            &key,
            0,
            &[NewEventInput {
                event_id: "u_1".into(),
                event_type: "user.message".into(),
                dedupe_key: None,
                payload: json!({ "text": "append effect once" }),
                is_user_input: true,
                created_at_ms: now,
            }],
            now,
        )
        .await
        .unwrap();

    let wal_seen = Arc::new(AtomicUsize::new(0));
    let side_effects = Arc::new(AtomicUsize::new(0));

    // Controller A: executes Pragmatic bash, asserts WAL was committed BEFORE execution,
    // then simulates crash/lease loss right before `agent.tool_result` can commit.
    let ctrl_a = Arc::new(EpisodeController::new(
        storage.clone(),
        Arc::new(SessionDoorbell::new()),
        Arc::new(Notify::new()),
        Arc::new(BlindRetryBashModel {
            calls: AtomicUsize::new(0),
        }),
        Arc::new(WalInspectingEnvFactory {
            storage: storage.clone(),
            key: key.clone(),
            wal_seen_before_exec: wal_seen.clone(),
            side_effect_runs: side_effects.clone(),
            fail_lease_after_exec: true,
        }),
        ControllerConfig {
            owner_id: "ctrl_a".into(),
            lease_ttl_ms: 5_000,
            ..ControllerConfig::default()
        },
    ));
    assert_eq!(ctrl_a.tick_once().await, 1);
    tokio::time::sleep(Duration::from_millis(80)).await;

    assert_eq!(
        wal_seen.load(Ordering::SeqCst),
        1,
        "agent.tool_use WAL MUST be durable before Pragmatic bash executes"
    );
    assert_eq!(side_effects.load(Ordering::SeqCst), 1);

    // Verify WAL `agent.tool_use` is present and NO `agent.tool_result` was committed by dead Controller A
    let evs_after_a = storage.list_thread_events(&key, 0).await.unwrap();
    assert!(evs_after_a.iter().any(|e| e.event_type == "agent.tool_use"));
    assert!(!evs_after_a.iter().any(|e| e.event_type == "agent.tool_result"));

    // Mark thread ready and expire dead epoch 2's lease so Controller B takes over cleanly on epoch 3
    let head = storage.read_head(&key).await.unwrap();
    storage
        .commit_runner_events(
            &key,
            "crash_stealer",
            2,
            &[],
            &ThreadHeadPatch {
                expected_applied_seq: head.applied_seq,
                next_settled_seq: None,
                next_calls_settled_seq: None,
                next_consumed_input_seq: None,
                next_phase: "idle".into(),
                next_ready_kind: "immediate".into(),
                next_wake_at_ms: Some(0),
                next_open_calls_count: head.open_calls_count,
                next_active_turn_id: None,
                now_ms: now + 10_000,
            },
        )
        .await
        .unwrap();
    storage
        .renew_lease(&key, 2, "crash_stealer", 0, 1)
        .await
        .unwrap();

    // Controller B: MUST reconcile orphaned WAL as Ambiguous and immediately settle fail-closed
    // WITHOUT wasting an LLM call or re-running the side effect a second time!
    let ctrl_b_model_calls = Arc::new(AtomicUsize::new(0));
    struct CountingRetryModel(Arc<AtomicUsize>);
    #[async_trait]
    impl ModelPort for CountingRetryModel {
        async fn select_next(
            &self,
            _descriptor: &ModelDescriptor,
            _belief: &Belief,
            _step_index: usize,
        ) -> Result<ModelTurnOutput, String> {
            let n = self.0.fetch_add(1, Ordering::SeqCst) + 1;
            Ok(ModelTurnOutput {
                proposal: Proposal::InvokeAction(Action {
                    id: format!("bash_retry_{n}"),
                    kind: "bash".into(),
                    effect_class: ActionEffectClass::Pragmatic,
                    estimated_cost_picodollars: 0,
                    params: json!({ "command": "printf 'effect\\n' >> effects" }),
                }),
                input_tokens: 50,
                output_tokens: 20,
                cache_read_input_tokens: 0,
                cache_creation_input_tokens: 0,
            })
        }
    }

    let ctrl_b = Arc::new(EpisodeController::new(
        storage.clone(),
        Arc::new(SessionDoorbell::new()),
        Arc::new(Notify::new()),
        Arc::new(CountingRetryModel(ctrl_b_model_calls.clone())),
        Arc::new(WalInspectingEnvFactory {
            storage: storage.clone(),
            key: key.clone(),
            wal_seen_before_exec: wal_seen.clone(),
            side_effect_runs: side_effects.clone(),
            fail_lease_after_exec: false,
        }),
        ControllerConfig {
            owner_id: "ctrl_b".into(),
            lease_ttl_ms: 5_000,
            ..ControllerConfig::default()
        },
    ));
    assert_eq!(ctrl_b.tick_once().await, 1);
    tokio::time::sleep(Duration::from_millis(120)).await;

    assert_eq!(
        side_effects.load(Ordering::SeqCst),
        1,
        "INV-S2 MUST forbid duplicate Pragmatic bash execution after failover"
    );
    assert_eq!(
        ctrl_b_model_calls.load(Ordering::SeqCst),
        0,
        "Fail-closed recovery on orphaned WAL must settle without blindly re-invoking LLM"
    );

    let final_evs = storage.list_thread_events(&key, 0).await.unwrap();
    let recovered = final_evs.iter().find(|e| {
        e.event_type == "agent.tool_result"
            && e.payload.get("recovered_from_wal").and_then(|v| v.as_bool()) == Some(true)
    });
    assert!(
        recovered.is_some(),
        "Controller B must emit recovered_from_wal Ambiguous tool_result"
    );
    assert!(
        recovered
            .unwrap()
            .payload
            .get("observation")
            .and_then(|o| o.get("Ambiguous"))
            .is_some(),
        "Recovered WAL result must carry Observation::Ambiguous"
    );
    assert!(
        final_evs.iter().any(|e| e.event_type == "session.status_idle"),
        "Thread must settle cleanly to idle after WAL Ambiguous reconciliation"
    );
}
