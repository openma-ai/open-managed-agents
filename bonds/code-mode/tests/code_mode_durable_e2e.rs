use std::collections::BTreeMap;

use openma_bond_code_mode::generated::code_mode_durable_v1::{
    CodeModeDurable, LeaseState, RunPhase,
};
use openma_bond_code_mode::{
    CodeModeStepOutcome, DurableCodeExecutor, parse_code_mode_script, verify_code_mode_invariants,
};
use openma_storage::memory::InMemoryStorage;
use openma_storage::sqlx_store::SqlxSqliteStorage;
use openma_storage::{StoragePort, ThreadKey};

const THREE_STEP_SCRIPT: &str = r#"
// Durable multi-step orchestration across MCP + Custom + Code steps
let repo = call("mcp::github::get_repo", {"name": "open-managed-agents"})
let stats = call("code::compute_metrics", {"repo": "$repo.full_name", "stars": "$repo.stars"})
let note = call("custom::matter_reply", {"text": "$stats.summary"})
return {"repo": "$repo.full_name", "score": "$stats.score", "reply_id": "$note.id"}
"#;

async fn run_cross_runtime_cold_hibernation_scenario<S: StoragePort>(store: &S) {
    let script = parse_code_mode_script(THREE_STEP_SCRIPT).expect("parse script");
    let executor = DurableCodeExecutor::new();
    let key = ThreadKey::new("ws_cm", "sess_cm_1", "main");
    let run_id = "cm_run_001";
    let mut exec_counts: BTreeMap<String, usize> = BTreeMap::new();

    // Runtime #1 (openma-host-1, epoch 0 -> 1): dispatches step 1 and enters Cold Hibernation
    let r1 = executor
        .run_step(store, &key, run_id, &script, "openma-host-1", 0, 1_000, 30_000)
        .await
        .expect("runtime 1 step");
    let step1 = match r1 {
        CodeModeStepOutcome::ParkedForStep {
            resume_epoch,
            replayed_steps,
            step,
            ..
        } => {
            assert_eq!(resume_epoch, 1);
            assert_eq!(replayed_steps, 0);
            assert_eq!(step.step_index, 1);
            assert!(!step.already_dispatched);
            step
        }
        other => panic!("expected ParkedForStep(1), got {other:?}"),
    };

    // Confirm thread is in Cold Hibernation (`requires_action`, open_calls=1, wake_at=None)
    let parked1 = store.read_head(&key).await.expect("read parked1");
    assert_eq!(parked1.phase, "requires_action");
    assert_eq!(parked1.open_calls_count, 1);
    assert_eq!(parked1.wake_at_ms, None);

    // Outer MCP Bond finishes step 1 -> appends user.mcp_tool_result -> wakes thread atomically!
    *exec_counts.entry(step1.call_id.clone()).or_default() += 1;
    executor
        .submit_step_result(
            store,
            &key,
            &step1,
            Ok(serde_json::json!({
                "full_name": "openma-ai/open-managed-agents",
                "stars": 4200
            })),
            2_000,
        )
        .await
        .expect("submit step 1 result");

    let woke1 = store.read_head(&key).await.expect("read woke1");
    assert_eq!(woke1.phase, "idle");
    assert_eq!(woke1.ready_kind, "immediate");
    assert_eq!(woke1.open_calls_count, 0);

    // Runtime #2 (cf-worker-edge-2, epoch 1 -> 2): replays step 1 in 0ms, dispatches step 2, parks!
    let r2 = executor
        .run_step(
            store,
            &key,
            run_id,
            &script,
            "cf-worker-edge-2",
            1,
            3_000,
            30_000,
        )
        .await
        .expect("runtime 2 step");
    let step2 = match r2 {
        CodeModeStepOutcome::ParkedForStep {
            resume_epoch,
            replayed_steps,
            step,
            ..
        } => {
            assert_eq!(resume_epoch, 2);
            assert_eq!(replayed_steps, 1);
            assert_eq!(step.step_index, 2);
            assert_eq!(
                step.resolved_args,
                serde_json::json!({
                    "repo": "openma-ai/open-managed-agents",
                    "stars": 4200
                })
            );
            step
        }
        other => panic!("expected ParkedForStep(2), got {other:?}"),
    };

    *exec_counts.entry(step2.call_id.clone()).or_default() += 1;
    executor
        .submit_step_result(
            store,
            &key,
            &step2,
            Ok(serde_json::json!({
                "summary": "OMA v2 has 4200 stars",
                "score": 99
            })),
            4_000,
        )
        .await
        .expect("submit step 2 result");

    // Runtime #3 (vercel-fn-3, epoch 2 -> 3): replays steps 1..2, dispatches step 3, parks!
    let r3 = executor
        .run_step(store, &key, run_id, &script, "vercel-fn-3", 2, 5_000, 30_000)
        .await
        .expect("runtime 3 step");
    let step3 = match r3 {
        CodeModeStepOutcome::ParkedForStep {
            resume_epoch,
            replayed_steps,
            step,
            ..
        } => {
            assert_eq!(resume_epoch, 3);
            assert_eq!(replayed_steps, 2);
            assert_eq!(step.step_index, 3);
            assert_eq!(
                step.resolved_args,
                serde_json::json!({ "text": "OMA v2 has 4200 stars" })
            );
            step
        }
        other => panic!("expected ParkedForStep(3), got {other:?}"),
    };

    *exec_counts.entry(step3.call_id.clone()).or_default() += 1;
    executor
        .submit_step_result(
            store,
            &key,
            &step3,
            Ok(serde_json::json!({ "id": "msg_777" })),
            6_000,
        )
        .await
        .expect("submit step 3 result");

    // Runtime #4 (openma-host-4, epoch 3 -> 4): replays steps 1..3 and completes cleanly!
    let r4 = executor
        .run_step(store, &key, run_id, &script, "openma-host-4", 3, 7_000, 30_000)
        .await
        .expect("runtime 4 complete");
    match r4 {
        CodeModeStepOutcome::Completed {
            resume_epoch,
            total_steps,
            replayed_steps,
            output,
            ..
        } => {
            assert_eq!(resume_epoch, 4);
            assert_eq!(total_steps, 3);
            assert_eq!(replayed_steps, 3);
            assert_eq!(
                output,
                serde_json::json!({
                    "repo": "openma-ai/open-managed-agents",
                    "score": 99,
                    "reply_id": "msg_777"
                })
            );
        }
        other => panic!("expected Completed, got {other:?}"),
    }

    // Prove EVERY external step executed EXACTLY ONCE despite 3 full cold hibernations across runtimes.
    assert_eq!(exec_counts.len(), 3);
    for (call_id, count) in exec_counts {
        assert_eq!(count, 1, "step {call_id} must execute exactly once");
    }
}

#[tokio::test]
async fn durable_code_mode_survives_cold_hibernation_across_runtimes_in_memory_and_sqlite() {
    let mem = InMemoryStorage::new();
    run_cross_runtime_cold_hibernation_scenario(&mem).await;

    let sqlite = SqlxSqliteStorage::connect("sqlite::memory:")
        .await
        .expect("sqlite connect");
    run_cross_runtime_cold_hibernation_scenario(&sqlite).await;
}

#[tokio::test]
async fn durable_code_mode_halts_fail_closed_on_ambiguous_step_and_forbids_blind_replay() {
    let store = SqlxSqliteStorage::connect("sqlite::memory:")
        .await
        .expect("sqlite connect");
    let script = parse_code_mode_script(THREE_STEP_SCRIPT).expect("parse script");
    let executor = DurableCodeExecutor::new();
    let key = ThreadKey::new("ws_cm", "sess_cm_amb", "main");
    let run_id = "cm_run_amb";

    let step1 = match executor
        .run_step(&store, &key, run_id, &script, "host-1", 0, 1_000, 30_000)
        .await
        .expect("step 1")
    {
        CodeModeStepOutcome::ParkedForStep { step, .. } => step,
        other => panic!("unexpected {other:?}"),
    };
    executor
        .submit_step_result(
            &store,
            &key,
            &step1,
            Ok(serde_json::json!({ "full_name": "org/repo", "stars": 10 })),
            2_000,
        )
        .await
        .expect("step 1 ok");

    let step2 = match executor
        .run_step(&store, &key, run_id, &script, "cf-worker-2", 1, 3_000, 30_000)
        .await
        .expect("step 2")
    {
        CodeModeStepOutcome::ParkedForStep { step, .. } => step,
        other => panic!("unexpected {other:?}"),
    };

    // Simulate network drop -> Ambiguous outcome on step 2
    executor
        .submit_step_result(
            &store,
            &key,
            &step2,
            Err("upstream timeout after dispatch (dispatched_unknown)".to_string()),
            4_000,
        )
        .await
        .expect("submit ambiguous");

    // Next runtime MUST halt fail-closed and NEVER blindly replay step 2 or advance to step 3!
    let halted = executor
        .run_step(&store, &key, run_id, &script, "vercel-3", 2, 5_000, 30_000)
        .await
        .expect("halt fail-closed");
    match halted {
        CodeModeStepOutcome::HaltedAmbiguous { call_id, reason, .. } => {
            assert_eq!(call_id, "code:cm_run_amb:step:2");
            assert!(reason.contains("dispatched_unknown"));
        }
        other => panic!("expected HaltedAmbiguous, got {other:?}"),
    }

    // Confirm step 3 was NEVER dispatched and step 2 was dispatched only once!
    let events = store.list_thread_events(&key, 0).await.expect("list events");
    let step2_dispatches = events
        .iter()
        .filter(|e| {
            e.event_type == "agent.code_step_use"
                && e.payload.get("call_id").and_then(|v| v.as_str())
                    == Some("code:cm_run_amb:step:2")
        })
        .count();
    let step3_dispatches = events
        .iter()
        .filter(|e| e.event_type == "agent.custom_tool_use")
        .count();
    assert_eq!(step2_dispatches, 1);
    assert_eq!(step3_dispatches, 0);
}

#[test]
fn code_mode_ilvm_anti_vacuity_catches_broken_lease_and_replay_bounds() {
    let mut bad_lease = CodeModeDurable::initial();
    bad_lease.phase = RunPhase::Executing;
    bad_lease.lease = LeaseState::Free;
    bad_lease.resume_epoch = 1;
    let err1 = verify_code_mode_invariants(&bad_lease).unwrap_err();
    assert_eq!(err1.0, "INV_CM_LEASE_PHASE_BINDING");

    let mut bad_replay = CodeModeDurable::initial();
    bad_replay.steps_dispatched = 1;
    bad_replay.steps_completed = 1;
    bad_replay.steps_replayed = 2;
    bad_replay.resume_epoch = 1;
    let err2 = verify_code_mode_invariants(&bad_replay).unwrap_err();
    assert_eq!(err2.0, "INV_CM_STEP_MONOTONICITY");
}
