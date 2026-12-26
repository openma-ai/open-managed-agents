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
            params: serde_json::json!({ "command": "sleep 0.30 && cat a.txt > out1.txt" }),
        },
        Action {
            id: "hs_2".into(),
            kind: "bash".into(),
            effect_class: ActionEffectClass::Pragmatic,
            estimated_cost_picodollars: 0,
            params: serde_json::json!({ "command": "sleep 0.30 && cat b.txt > out2.txt" }),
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
        elapsed < Duration::from_millis(520),
        "expected Ring 4 hS CoW parallel execution (<520ms vs 600ms+ serial), took {:?}",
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

#[test]
fn speculative_cow_exec_ilvm_anti_vacuity_catches_unsafe_draft_commit_and_staging_leak() {
    use openma_bond_env_local::generated::speculative_cow_exec_v1 as hs;

    // 1. Conflicting draft committed directly -> MUST fail INV_HS_ZERO_UNSAFE_DRAFT_COMMIT
    let mut unsafe_commit = hs::SpeculativeCowExec::initial();
    unsafe_commit.head_phase = hs::HeadPhase::Committed;
    unsafe_commit.spec_phase = hs::SpecPhase::Committed;
    unsafe_commit.head_mutated_overlap = true;
    unsafe_commit.spec_committed_from_draft = true;
    unsafe_commit.head_runs = 1;
    unsafe_commit.draft_runs = 1;
    unsafe_commit.commits = 2;
    let err1 = hs::check_state_invariants(&unsafe_commit)
        .expect_err("must reject unsafe draft commit with head overlap");
    assert_eq!(err1.0, "INV_HS_ZERO_UNSAFE_DRAFT_COMMIT");

    // 2. Spec rerun started after Head settled Ambiguous -> MUST fail INV_HS_AMBIGUOUS_FAIL_CLOSED
    let mut amb_rerun = hs::SpeculativeCowExec::initial();
    amb_rerun.head_phase = hs::HeadPhase::FailedAmbiguous;
    amb_rerun.spec_phase = hs::SpecPhase::RerunRunning;
    amb_rerun.head_runs = 1;
    amb_rerun.draft_runs = 1;
    amb_rerun.rollbacks = 1;
    amb_rerun.reruns = 1;
    let err2 = hs::check_state_invariants(&amb_rerun)
        .expect_err("must reject trailing rerun after Head Ambiguous");
    assert_eq!(err2.0, "INV_HS_AMBIGUOUS_FAIL_CLOSED");

    // 3. Staging directory leaked after Committed -> MUST fail INV_HS_STAGING_CONSERVATION
    let mut leaked_staging = hs::SpeculativeCowExec::initial();
    leaked_staging.head_phase = hs::HeadPhase::Committed;
    leaked_staging.spec_phase = hs::SpecPhase::Committed;
    leaked_staging.spec_committed_from_draft = true;
    leaked_staging.staging_dirty = true;
    leaked_staging.head_runs = 1;
    leaked_staging.draft_runs = 1;
    leaked_staging.commits = 2;
    let err3 = hs::check_state_invariants(&leaked_staging)
        .expect_err("must reject leaked staging_dirty after commit");
    assert_eq!(err3.0, "INV_HS_STAGING_CONSERVATION");

    // 4. Out-of-order commit before Head commits -> MUST fail INV_HS_IN_ORDER_COMMIT
    let mut out_of_order = hs::SpeculativeCowExec::initial();
    out_of_order.head_phase = hs::HeadPhase::Running;
    out_of_order.spec_phase = hs::SpecPhase::Committed;
    out_of_order.spec_committed_from_draft = true;
    out_of_order.head_runs = 1;
    out_of_order.draft_runs = 1;
    out_of_order.commits = 1;
    let err4 = hs::check_state_invariants(&out_of_order)
        .expect_err("must reject out-of-order spec commit before Head commits");
    assert_eq!(err4.0, "INV_HS_IN_ORDER_COMMIT");
}

#[tokio::test]
async fn ring4_hs_handles_file_deletion_phantom_ls_redirect_and_head_ambiguous_fail_closed() {
    use openma_bond_env_local::{SpeculativeHsMode, execute_bash_batch_speculative};

    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();

    // Case 1: File deletion hazard (`rm a.txt` then `cat a.txt`) -> MUST detect deletion in W_0 and rerun!
    let dir_del = std::env::temp_dir().join(format!("openma-v2-hs-del-{stamp}"));
    std::fs::create_dir_all(&dir_del).unwrap();
    std::fs::write(dir_del.join("a.txt"), "secret").unwrap();
    let del_actions = vec![
        Action {
            id: "del_0".into(),
            kind: "bash".into(),
            effect_class: ActionEffectClass::Pragmatic,
            estimated_cost_picodollars: 0,
            params: serde_json::json!({ "command": "rm a.txt" }),
        },
        Action {
            id: "del_1".into(),
            kind: "bash".into(),
            effect_class: ActionEffectClass::Epistemic,
            estimated_cost_picodollars: 0,
            params: serde_json::json!({ "command": "cat a.txt" }),
        },
    ];
    let (obs_del, rep_del) = execute_bash_batch_speculative(
        &dir_del,
        &del_actions,
        SpeculativeHsMode::StagingCow,
        Duration::from_secs(5),
        None,
    )
    .await;
    assert_eq!(rep_del.speculative_committed, 0);
    assert_eq!(rep_del.conflict_aborted_and_rerun, 1);
    assert!(!dir_del.join("a.txt").exists());
    assert!(!dir_del.join(".openma_hs_staging").exists());
    match &obs_del[1] {
        Observation::Deterministic { payload, .. } => {
            assert_ne!(
                payload["exit_code"].as_i64().unwrap(),
                0,
                "cat a.txt after rm a.txt must fail just like serial execution"
            );
        }
        other => panic!("expected deterministic error observation, got {other:?}"),
    }
    let _ = std::fs::remove_dir_all(&dir_del);

    // Case 2: Phantom-read hazard (`printf hi > new.txt` then `ls`) -> MUST abort & rerun so `ls` sees `new.txt`!
    let dir_ls = std::env::temp_dir().join(format!("openma-v2-hs-ls-{stamp}"));
    std::fs::create_dir_all(&dir_ls).unwrap();
    std::fs::write(dir_ls.join("orig.txt"), "0").unwrap();
    let ls_actions = vec![
        Action {
            id: "ls_0".into(),
            kind: "bash".into(),
            effect_class: ActionEffectClass::Pragmatic,
            estimated_cost_picodollars: 0,
            params: serde_json::json!({ "command": "printf hi > new.txt" }),
        },
        Action {
            id: "ls_1".into(),
            kind: "bash".into(),
            effect_class: ActionEffectClass::Epistemic,
            estimated_cost_picodollars: 0,
            params: serde_json::json!({ "command": "ls" }),
        },
    ];
    let (obs_ls, rep_ls) = execute_bash_batch_speculative(
        &dir_ls,
        &ls_actions,
        SpeculativeHsMode::StagingCow,
        Duration::from_secs(5),
        None,
    )
    .await;
    assert_eq!(rep_ls.speculative_committed, 0);
    assert_eq!(rep_ls.conflict_aborted_and_rerun, 1);
    match &obs_ls[1] {
        Observation::Deterministic { payload, .. } => {
            let stdout = payload["stdout"].as_str().unwrap();
            assert!(
                stdout.contains("new.txt"),
                "phantom read guard must rerun ls so new.txt is visible; got stdout={stdout:?}"
            );
        }
        other => panic!("expected deterministic ls observation, got {other:?}"),
    }
    let _ = std::fs::remove_dir_all(&dir_ls);

    // Case 3: Redirected phantom-read hazard (`printf hi > new.txt` then `ls > listing.txt`)!
    let dir_ls_redir = std::env::temp_dir().join(format!("openma-v2-hs-ls-redir-{stamp}"));
    std::fs::create_dir_all(&dir_ls_redir).unwrap();
    std::fs::write(dir_ls_redir.join("orig.txt"), "0").unwrap();
    let ls_redir_actions = vec![
        Action {
            id: "lsr_0".into(),
            kind: "bash".into(),
            effect_class: ActionEffectClass::Pragmatic,
            estimated_cost_picodollars: 0,
            params: serde_json::json!({ "command": "printf hi > new.txt" }),
        },
        Action {
            id: "lsr_1".into(),
            kind: "bash".into(),
            effect_class: ActionEffectClass::Pragmatic,
            estimated_cost_picodollars: 0,
            params: serde_json::json!({ "command": "ls > listing.txt" }),
        },
    ];
    let (_obs_lsr, rep_lsr) = execute_bash_batch_speculative(
        &dir_ls_redir,
        &ls_redir_actions,
        SpeculativeHsMode::StagingCow,
        Duration::from_secs(5),
        None,
    )
    .await;
    assert_eq!(rep_lsr.speculative_committed, 0);
    assert_eq!(rep_lsr.conflict_aborted_and_rerun, 1);
    let listing = std::fs::read_to_string(dir_ls_redir.join("listing.txt")).unwrap();
    assert!(
        listing.contains("new.txt"),
        "redirected ls must rerun and include new.txt; got listing={listing:?}"
    );
    let _ = std::fs::remove_dir_all(&dir_ls_redir);

    // Case 4: Head Ambiguous timeout -> MUST fail closed, fence trailing command, zero side effects, zero staging leak!
    let dir_amb = std::env::temp_dir().join(format!("openma-v2-hs-amb-{stamp}"));
    std::fs::create_dir_all(&dir_amb).unwrap();
    let amb_actions = vec![
        Action {
            id: "amb_0".into(),
            kind: "bash".into(),
            effect_class: ActionEffectClass::Pragmatic,
            estimated_cost_picodollars: 0,
            params: serde_json::json!({ "command": "sleep 5", "timeout_ms": 80 }),
        },
        Action {
            id: "amb_1".into(),
            kind: "bash".into(),
            effect_class: ActionEffectClass::Pragmatic,
            estimated_cost_picodollars: 0,
            params: serde_json::json!({ "command": "printf bad > side.txt" }),
        },
    ];
    let (obs_amb, rep_amb) = execute_bash_batch_speculative(
        &dir_amb,
        &amb_actions,
        SpeculativeHsMode::StagingCow,
        Duration::from_secs(5),
        None,
    )
    .await;
    assert_eq!(rep_amb.speculative_committed, 0);
    assert_eq!(rep_amb.conflict_aborted_and_rerun, 0);
    assert_eq!(rep_amb.halted_on_ambiguous, 1);
    assert!(matches!(obs_amb[0], Observation::Ambiguous { .. }));
    assert!(matches!(obs_amb[1], Observation::Ambiguous { .. }));
    assert!(
        !dir_amb.join("side.txt").exists(),
        "fenced speculative command must NEVER merge side.txt after Head Ambiguous"
    );
    assert!(
        !dir_amb.join(".openma_hs_staging").exists(),
        "zero staging directory leaks after Ambiguous halt"
    );
    let _ = std::fs::remove_dir_all(&dir_amb);
}

#[tokio::test]
async fn ring4_hs_100_case_randomized_differential_oracle_matches_strict_serial() {
    use std::collections::BTreeMap;
    use std::path::Path;

    use openma_bond_env_local::{SpeculativeHsMode, execute_bash_batch_speculative};

    struct SplitMix64(u64);
    impl SplitMix64 {
        fn next_u64(&mut self) -> u64 {
            self.0 = self.0.wrapping_add(0x9e3779b97f4a7c15);
            let mut z = self.0;
            z = (z ^ (z >> 30)).wrapping_mul(0xbf58476d1ce4e5b9);
            z = (z ^ (z >> 27)).wrapping_mul(0x94d049bb133111eb);
            z ^ (z >> 31)
        }
        fn next_usize(&mut self, bound: usize) -> usize {
            (self.next_u64() as usize) % bound
        }
    }

    fn read_tree_exact(root: &Path) -> BTreeMap<String, Vec<u8>> {
        let mut out = BTreeMap::new();
        let mut stack = vec![root.to_path_buf()];
        while let Some(dir) = stack.pop() {
            let Ok(rd) = std::fs::read_dir(&dir) else {
                continue;
            };
            for entry in rd.flatten() {
                let p = entry.path();
                let Ok(meta) = entry.metadata() else {
                    continue;
                };
                if meta.is_dir() {
                    stack.push(p);
                } else if meta.is_file()
                    && let Ok(rel) = p.strip_prefix(root)
                {
                    out.insert(rel.to_string_lossy().to_string(), std::fs::read(&p).unwrap());
                }
            }
        }
        out
    }

    fn obs_signature(obs: &[Observation]) -> Vec<(i64, String, String)> {
        obs.iter()
            .map(|o| match o {
                Observation::Deterministic { payload, .. } => (
                    payload["exit_code"].as_i64().unwrap_or(-99),
                    payload["stdout"].as_str().unwrap_or("").to_string(),
                    payload["stderr"].as_str().unwrap_or("").to_string(),
                ),
                Observation::Ambiguous { reason, .. } => (-999, reason.clone(), String::new()),
                other => (-1000, format!("{other:?}"), String::new()),
            })
            .collect()
    }

    let files = ["f0.txt", "f1.txt", "f2.txt", "f3.txt"];
    let mut rng = SplitMix64(0x2026_0421_CAFE_BABEu64);
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let base_dir = std::env::temp_dir().join(format!("openma-v2-hs-oracle-{stamp}"));
    std::fs::create_dir_all(&base_dir).unwrap();

    let mut total_speculative_committed = 0usize;
    let mut total_conflict_reruns = 0usize;

    for case_id in 0..100usize {
        let oracle_dir = base_dir.join(format!("c{case_id}_oracle"));
        let sut_dir = base_dir.join(format!("c{case_id}_sut"));
        std::fs::create_dir_all(&oracle_dir).unwrap();
        std::fs::create_dir_all(&sut_dir).unwrap();

        // Seed identical random initial workspace files across Oracle and SUT
        for (fi, fname) in files.iter().enumerate() {
            if rng.next_usize(10) < 7 {
                let init_content = format!("init_{case_id}_{fi}_{}", rng.next_usize(100));
                std::fs::write(oracle_dir.join(fname), &init_content).unwrap();
                std::fs::write(sut_dir.join(fname), &init_content).unwrap();
            }
        }

        let batch_len = 2 + rng.next_usize(2); // 2 or 3 commands
        let mut actions = Vec::with_capacity(batch_len);
        let mut cmds = Vec::with_capacity(batch_len);
        for step in 0..batch_len {
            let a = files[rng.next_usize(files.len())];
            let b = files[rng.next_usize(files.len())];
            let val = format!("v{case_id}_{step}_{}", rng.next_usize(50));
            let cmd = match rng.next_usize(12) {
                0 => format!("printf {val} > {a}"),
                1 => format!("cat {a} > {b}"),
                2 => format!("cp {a} {b}"),
                3 => format!("mv {a} {b}"),
                4 => format!("printf {val} >> {a}"),
                5 => format!("touch {a}"),
                6 => format!("rm -f {a}"),
                7 => format!("rm {a}"),
                8 => format!("cat {a}"),
                9 => "ls".to_string(),
                10 => format!("ls > {a}"),
                _ => format!("echo hi_{case_id}_{step}"),
            };
            cmds.push(cmd.clone());
            actions.push(Action {
                id: format!("c{case_id}_s{step}"),
                kind: "bash".into(),
                effect_class: ActionEffectClass::Pragmatic,
                estimated_cost_picodollars: 0,
                params: serde_json::json!({ "command": cmd }),
            });
        }

        let (oracle_obs, _) = execute_bash_batch_speculative(
            &oracle_dir,
            &actions,
            SpeculativeHsMode::Disabled,
            Duration::from_secs(5),
            None,
        )
        .await;
        let (sut_obs, sut_rep) = execute_bash_batch_speculative(
            &sut_dir,
            &actions,
            SpeculativeHsMode::StagingCow,
            Duration::from_secs(5),
            None,
        )
        .await;

        assert!(
            !sut_dir.join(".openma_hs_staging").exists(),
            "case {case_id}: staging dir leaked for cmds={cmds:?}"
        );
        let oracle_fs = read_tree_exact(&oracle_dir);
        let sut_fs = read_tree_exact(&sut_dir);
        assert_eq!(
            sut_fs, oracle_fs,
            "case {case_id}: final workspace mismatch for cmds={cmds:?} (report={sut_rep:?})"
        );
        assert_eq!(
            obs_signature(&sut_obs),
            obs_signature(&oracle_obs),
            "case {case_id}: observation (exit_code, stdout, stderr) mismatch for cmds={cmds:?} (report={sut_rep:?})"
        );

        total_speculative_committed += sut_rep.speculative_committed;
        total_conflict_reruns += sut_rep.conflict_aborted_and_rerun;
    }

    let _ = std::fs::remove_dir_all(&base_dir);

    // Anti-vacuity: both fast-path speculative commits AND conflict rollbacks MUST fire!
    assert!(
        total_speculative_committed >= 15,
        "anti-vacuity: expected substantial speculative commits across 100 cases, got {total_speculative_committed}"
    );
    assert!(
        total_conflict_reruns >= 15,
        "anti-vacuity: expected substantial conflict reruns across 100 cases, got {total_conflict_reruns}"
    );
}
