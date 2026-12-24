use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use openma_bond_env_local::LocalEnvironmentBond;
use openma_bond_env_local::generated::environment_bond_lease_v1 as ebl;
use openma_core::pomdp::{Action, ActionEffectClass, Environment, Observation};

#[test]
fn environment_bond_lease_ilvm_zero_grace_token_and_absorbing_tombstone() {
    let mut m = ebl::Machine::new();
    let mut port = ebl::InMemoryPort::new();

    ebl::drive_with_port(&mut m, ebl::Input::StartBeginProvision, &mut port, 8)
        .unwrap()
        .unwrap()
        .unwrap();
    ebl::drive_with_port(&mut m, ebl::Input::StartClaimLease, &mut port, 8)
        .unwrap()
        .unwrap()
        .unwrap();
    assert_eq!(m.state.instance_state, ebl::InstanceState::Active);
    assert_eq!(m.state.token_state, ebl::TokenState::Bound);
    assert_eq!(m.state.token_epoch, 1);

    // TrueTime drift/expiry immediately revokes token with zero grace period
    m.observe(
        ebl::Input::StartDriftOrExpireLease,
        ebl::OnViolation::FailFast,
        |_| {},
        |_| panic!("unexpected invariant violation"),
    )
    .expect("drift ok");
    assert_eq!(m.state.token_state, ebl::TokenState::Revoked);
    assert_eq!(m.state.instance_state, ebl::InstanceState::Ready);

    // Tombstone is irreversible
    ebl::drive_with_port(&mut m, ebl::Input::StartTombstone, &mut port, 8)
        .unwrap()
        .unwrap()
        .unwrap();
    assert_eq!(m.state.instance_state, ebl::InstanceState::Tombstoned);
    assert_eq!(m.state.tombstoned_rank, 1);
    assert!(m.step(ebl::Input::StartClaimLease).is_err());
    assert!(m.step(ebl::Input::StartBeginProvision).is_err());
}

#[test]
fn environment_bond_lease_anti_vacuity_catches_stale_token() {
    let mut broken = ebl::EnvironmentBondLease::initial();
    broken.instance_state = ebl::InstanceState::Active;
    broken.provisioned_rank = 1;
    broken.epoch = 2;
    broken.token_epoch = 1; // Stale token epoch!
    broken.token_state = ebl::TokenState::Bound;
    broken.lease_clock = ebl::LeaseClock::Valid;

    let err = ebl::check_state_invariants(&broken).expect_err("must reject stale token epoch");
    assert_eq!(err.0, "INV_EBL_TOKEN_BOUND_ONLY_WHEN_ACTIVE");
}

#[test]
fn local_env_bond_forbids_path_traversal_and_absolute_escapes() {
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let dir = std::env::temp_dir().join(format!("openma-v2-env-escape-{stamp}"));
    let mut bond = LocalEnvironmentBond::provision_and_claim(dir.clone()).unwrap();

    for bad_path in ["../secret.txt", "/etc/passwd"] {
        let obs = bond.step(&Action {
            id: "act_escape".to_string(),
            kind: "read_file".to_string(),
            effect_class: ActionEffectClass::Epistemic,
            estimated_cost_picodollars: 0,
            params: serde_json::json!({ "path": bad_path }),
        });
        match obs {
            Observation::Deterministic { payload, .. } => {
                assert!(payload["error"].as_str().unwrap().contains("forbidden"));
            }
            other => panic!("expected confinement error for {bad_path}, got {other:?}"),
        }
    }

    let _ = bond.release_and_tombstone();
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn async_bash_timeout_returns_ambiguous_without_blocking_runtime() {
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let dir = std::env::temp_dir().join(format!("openma-v2-env-timeout-{stamp}"));
    let bond = LocalEnvironmentBond::provision_and_claim(dir.clone()).unwrap();

    let started = Instant::now();
    let ticker = tokio::spawn(async {
        tokio::time::sleep(Duration::from_millis(30)).await;
        42usize
    });

    let action = Action {
        id: "act_timeout_1".to_string(),
        kind: "bash".to_string(),
        effect_class: ActionEffectClass::ExternalMutating,
        estimated_cost_picodollars: 0,
        params: serde_json::json!({
            "command": "sleep 5",
            "timeout_ms": 120
        }),
    };
    let obs = bond.step_async(&action, Duration::from_secs(10)).await;
    let elapsed = started.elapsed();

    assert_eq!(ticker.await.unwrap(), 42);
    assert!(elapsed < Duration::from_secs(2));
    match obs {
        Observation::Ambiguous { action_id, reason } => {
            assert_eq!(action_id, "act_timeout_1");
            assert!(reason.contains("timed out"));
        }
        other => panic!("expected Observation::Ambiguous on timeout, got {other:?}"),
    }

    let _ = bond.release_and_tombstone();
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn ring4_opt_in_hs_speculative_cow_commits_disjoint_and_reruns_on_raw_conflict() {
    use openma_bond_env_local::{SpeculativeHsMode, execute_bash_batch_speculative};

    // Part A: Conflict-free opaque bash commands commit speculatively in parallel (~2x speedup!)
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let dir_ok = std::env::temp_dir().join(format!("openma-v2-hs-ok-{stamp}"));
    std::fs::create_dir_all(&dir_ok).unwrap();
    std::fs::write(dir_ok.join("a.txt"), "alpha").unwrap();
    std::fs::write(dir_ok.join("b.txt"), "beta").unwrap();

    let actions_disjoint = vec![
        Action {
            id: "hs_1".into(),
            kind: "bash".into(),
            effect_class: ActionEffectClass::Pragmatic,
            estimated_cost_picodollars: 0,
            params: serde_json::json!({ "command": "sleep 0.12 && cat a.txt > out1.txt" }),
        },
        Action {
            id: "hs_2".into(),
            kind: "bash".into(),
            effect_class: ActionEffectClass::Pragmatic,
            estimated_cost_picodollars: 0,
            params: serde_json::json!({ "command": "sleep 0.12 && cat b.txt > out2.txt" }),
        },
    ];
    let t0 = Instant::now();
    let (obs_ok, rep_ok) = execute_bash_batch_speculative(
        &dir_ok,
        &actions_disjoint,
        SpeculativeHsMode::StagingCow,
        Duration::from_secs(5),
        None,
    )
    .await;
    let elapsed = t0.elapsed();

    assert_eq!(obs_ok.len(), 2);
    assert_eq!(rep_ok.speculative_committed, 1);
    assert_eq!(rep_ok.conflict_aborted_and_rerun, 0);
    assert!(
        elapsed < Duration::from_millis(230),
        "expected Ring 4 hS CoW parallel execution (<230ms vs 240ms+ serial), took {:?}",
        elapsed
    );
    assert_eq!(std::fs::read_to_string(dir_ok.join("out1.txt")).unwrap(), "alpha");
    assert_eq!(std::fs::read_to_string(dir_ok.join("out2.txt")).unwrap(), "beta");
    let _ = std::fs::remove_dir_all(&dir_ok);

    // Part B: True RAW conflict (`shared.txt` written by cmd1 and read by cmd2) -> Abort & Rerun!
    let dir_conflict = std::env::temp_dir().join(format!("openma-v2-hs-raw-{stamp}"));
    std::fs::create_dir_all(&dir_conflict).unwrap();
    std::fs::write(dir_conflict.join("shared.txt"), "v1").unwrap();

    let actions_raw = vec![
        Action {
            id: "hs_raw_1".into(),
            kind: "bash".into(),
            effect_class: ActionEffectClass::Pragmatic,
            estimated_cost_picodollars: 0,
            params: serde_json::json!({ "command": "printf v2 > shared.txt" }),
        },
        Action {
            id: "hs_raw_2".into(),
            kind: "bash".into(),
            effect_class: ActionEffectClass::Pragmatic,
            estimated_cost_picodollars: 0,
            params: serde_json::json!({ "command": "cat shared.txt > derived.txt" }),
        },
    ];
    let (obs_raw, rep_raw) = execute_bash_batch_speculative(
        &dir_conflict,
        &actions_raw,
        SpeculativeHsMode::StagingCow,
        Duration::from_secs(5),
        None,
    )
    .await;

    assert_eq!(obs_raw.len(), 2);
    assert_eq!(rep_raw.speculative_committed, 0);
    assert_eq!(rep_raw.conflict_aborted_and_rerun, 1);
    // Exact serial equivalence: derived.txt MUST contain "v2", never stale "v1"!
    assert_eq!(
        std::fs::read_to_string(dir_conflict.join("derived.txt")).unwrap(),
        "v2"
    );
    let _ = std::fs::remove_dir_all(&dir_conflict);
}
