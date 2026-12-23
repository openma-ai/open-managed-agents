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
    let mut bond = LocalEnvironmentBond::provision_and_claim(dir.clone()).unwrap();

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
