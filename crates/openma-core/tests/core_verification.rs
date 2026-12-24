use openma_core::generated::thread_event_log_v1 as tel;
use openma_core::pomdp::{
    Action, ActionEffectClass, Belief, BeliefEstimator, Budget, DeterministicShield, Environment,
    Episode, EpisodeOutcome, GoalCriterion, GoalVerdict, History, Observation, Policy, Priors,
    Proposal, ShieldLevel, ShieldViolation, StatelessTransition, SuspendReason,
    reconstruct_episode, reduce_stateless_step, run_episode,
};
use openma_core::protocol::SessionWatermarkVector;
use openma_core::schema::{
    OPTIONAL_INFRA_TABLES, PURE_KERNEL_BUSINESS_TABLES, SqlDialect, render_v2_kernel_ddl,
};

#[test]
fn thread_event_log_ilvm_concurrent_steering_prevents_sleep_deadlock() {
    let mut m = tel::Machine::new();
    let mut port = tel::InMemoryPort::new();

    // 1. User appends input #1 -> Idle + Immediate wakeup
    tel::drive_with_port(&mut m, tel::Input::StartAppendUserInput, &mut port, 8)
        .expect("append input #1")
        .expect("finished")
        .expect("ok");
    assert_eq!(m.state.applied_seq, 1);
    assert_eq!(m.state.last_input_seq, 1);
    assert_eq!(m.state.consumed_input_seq, 0);
    assert_eq!(m.state.ready_kind, tel::ReadyKind::Immediate);

    // 2. Runner acquires lease -> epoch 1, Running, consumed_input_seq catches up to 1
    tel::drive_with_port(&mut m, tel::Input::StartAcquireLease, &mut port, 8)
        .expect("acquire lease")
        .expect("finished")
        .expect("ok");
    assert_eq!(m.state.phase, tel::ThreadPhase::Running);
    assert_eq!(m.state.epoch, 1);
    assert_eq!(m.state.consumed_input_seq, 1);

    // 3. Concurrent steering message #2 arrives while Running!
    tel::drive_with_port(&mut m, tel::Input::StartAppendUserInput, &mut port, 8)
        .expect("append steering input #2")
        .expect("finished")
        .expect("ok");
    assert_eq!(m.state.applied_seq, 2);
    assert_eq!(m.state.last_input_seq, 2);
    assert_eq!(m.state.consumed_input_seq, 1);

    // 4. Runner settles turn #1 -> MUST keep ready_kind == Immediate because last_input_seq > consumed_input_seq!
    tel::drive_with_port(&mut m, tel::Input::StartSettleTurn, &mut port, 8)
        .expect("settle turn #1")
        .expect("finished")
        .expect("ok");
    assert_eq!(m.state.phase, tel::ThreadPhase::Idle);
    assert_eq!(m.state.lease, tel::LeaseState::Free);
    assert_eq!(m.state.ready_kind, tel::ReadyKind::Immediate);
    assert!(m.check_invariants().is_ok());
}

#[test]
fn thread_event_log_ilvm_ambiguous_commit_fences_lease_and_reconciles() {
    let mut m = tel::Machine::new();
    let mut amb_port = tel::InMemoryPort::with_outcomes(vec![tel::EffectOutcome::Ambiguous]);

    let res = tel::drive_with_port(&mut m, tel::Input::StartAppendUserInput, &mut amb_port, 8)
        .expect("step ok")
        .expect("finished");
    assert!(res.is_err());
    assert!(m.state.ambiguous_pending);
    assert_eq!(m.state.lease, tel::LeaseState::Free);
    assert_eq!(m.state.ready_kind, tel::ReadyKind::Immediate);

    // Anti-vacuity: cannot acquire lease while ambiguous_pending == true
    assert!(m.step(tel::Input::StartAcquireLease).is_err());

    // Reconcile clears ambiguity cleanly
    let mut ok_port = tel::InMemoryPort::new();
    tel::drive_with_port(&mut m, tel::Input::StartReconcile, &mut ok_port, 8)
        .expect("reconcile")
        .expect("finished")
        .expect("ok");
    assert!(!m.state.ambiguous_pending);
    assert!(m.check_invariants().is_ok());
}

#[test]
fn thread_event_log_anti_vacuity_detects_sleep_deadlock_state() {
    let mut broken = tel::ThreadEventLog::initial();
    broken.applied_seq = 2;
    broken.last_input_seq = 2;
    broken.consumed_input_seq = 1;
    broken.phase = tel::ThreadPhase::Idle;
    broken.lease = tel::LeaseState::Free;
    broken.ready_kind = tel::ReadyKind::NotReady;

    let err = tel::check_state_invariants(&broken).expect_err("must reject sleep deadlock");
    assert_eq!(err.0, "INV_TEL_NO_SLEEP_DEADLOCK");
}

struct IdentityEstimator;
impl BeliefEstimator for IdentityEstimator {
    fn estimate(&self, history: &History, _priors: &Priors, episode: &Episode) -> Belief {
        Belief {
            thread_id: history.thread_id.clone(),
            history_watermark: history.last_seq(),
            active_options: Vec::new(),
            ambiguous_unreconciled: episode.ambiguous_action_id.is_some(),
            projected_context: serde_json::json!({ "entries": history.entries.len() }),
            remaining_budget: episode.budget,
        }
    }
}

struct ScriptedPolicy {
    proposals: Vec<Proposal>,
    cursor: usize,
}
impl Policy for ScriptedPolicy {
    fn id(&self) -> &str {
        "scripted-test"
    }
    fn select(&mut self, _belief: &Belief) -> Proposal {
        let p = self.proposals[self.cursor].clone();
        self.cursor += 1;
        p
    }
}

struct ScriptedWorld {
    observations: Vec<Observation>,
    cursor: usize,
}
impl Environment for ScriptedWorld {
    fn step(&mut self, _action: &Action) -> Observation {
        let o = self.observations[self.cursor].clone();
        self.cursor += 1;
        o
    }
}

struct AlwaysSatisfiedGoal;
impl GoalCriterion for AlwaysSatisfiedGoal {
    fn evaluate(&mut self, _history: &History) -> GoalVerdict {
        GoalVerdict::Satisfied
    }
}

#[test]
fn pomdp_shield_forbids_escalation_and_blind_retry_after_ambiguous() {
    let shield = DeterministicShield;

    // 1. Shield lattice monotonicity: ReadOnly parent rejects Standard child Option
    let ep_ro = Episode::new("ep_1", 1, ShieldLevel::ReadOnly, Budget::new(10, 1_000));
    let escalation = shield.admit(
        &ep_ro,
        Proposal::ActivateOption {
            option_id: "writer-skill".to_string(),
            child_shield: ShieldLevel::Standard,
            child_budget: Budget::new(2, 100),
        },
    );
    assert_eq!(
        escalation,
        openma_core::pomdp::ShieldVerdict::Deny(ShieldViolation::ShieldEscalation {
            parent: ShieldLevel::ReadOnly,
            child: ShieldLevel::Standard,
        })
    );

    // 2. Fail-closed Ambiguous suspends episode, and blocks blind mutating retry until epistemic read
    let mut ep = Episode::new("ep_2", 1, ShieldLevel::Standard, Budget::new(10, 1_000));
    let mut history = History::new("main");
    let priors = Priors::default();
    let mut policy = ScriptedPolicy {
        proposals: vec![
            Proposal::InvokeAction(Action {
                id: "act_1".to_string(),
                kind: "write".to_string(),
                effect_class: ActionEffectClass::ExternalMutating,
                estimated_cost_picodollars: 10,
                params: serde_json::json!({"path": "a.txt"}),
            }),
            Proposal::InvokeAction(Action {
                id: "act_1_retry".to_string(),
                kind: "write".to_string(),
                effect_class: ActionEffectClass::ExternalMutating,
                estimated_cost_picodollars: 10,
                params: serde_json::json!({"path": "a.txt"}),
            }),
        ],
        cursor: 0,
    };
    let mut world = ScriptedWorld {
        observations: vec![Observation::Ambiguous {
            action_id: "act_1".to_string(),
            reason: "network timeout".to_string(),
        }],
        cursor: 0,
    };
    let mut goal = AlwaysSatisfiedGoal;

    let out1 = run_episode(
        &mut ep,
        &mut history,
        &priors,
        &IdentityEstimator,
        &mut policy,
        &shield,
        &mut world,
        Some(&mut goal),
    );
    assert_eq!(
        out1,
        EpisodeOutcome::Suspended {
            reason: SuspendReason::AwaitAmbiguousDisambiguation {
                action_id: "act_1".to_string()
            }
        }
    );

    // Resuming with a blind mutating retry MUST be denied by the shield
    let out2 = run_episode(
        &mut ep,
        &mut history,
        &priors,
        &IdentityEstimator,
        &mut policy,
        &shield,
        &mut world,
        Some(&mut goal),
    );
    assert_eq!(
        out2,
        EpisodeOutcome::Halted {
            violation: ShieldViolation::BlindRetryAfterAmbiguous {
                action_id: "act_1_retry".to_string()
            }
        }
    );
}

#[test]
fn v2_kernel_ddl_enforces_16_plus_2_zero_fk_and_zero_pk_logic_across_all_dialects() {
    for dialect in [
        SqlDialect::Postgres,
        SqlDialect::Mysql,
        SqlDialect::Sqlite,
        SqlDialect::D1,
    ] {
        let stmts = render_v2_kernel_ddl(dialect);
        let full_sql = stmts.join("\n");

        // Zero foreign keys anywhere
        assert!(
            !full_sql.to_uppercase().contains("FOREIGN KEY")
                && !full_sql.to_uppercase().contains("REFERENCES"),
            "dialect {dialect:?} violated zero-FK rule"
        );

        // Every pure kernel business & optional infra table exists
        for tbl in PURE_KERNEL_BUSINESS_TABLES
            .iter()
            .chain(OPTIONAL_INFRA_TABLES.iter())
        {
            assert!(
                full_sql.contains(&format!("CREATE TABLE IF NOT EXISTS {tbl} (")),
                "dialect {dialect:?} missing table {tbl}"
            );
        }

        // Physical pk MUST NOT appear in any CREATE INDEX statement
        for stmt in &stmts {
            if stmt.starts_with("CREATE INDEX") {
                assert!(
                    !stmt.contains("(pk") && !stmt.contains(", pk") && !stmt.contains("pk)"),
                    "dialect {dialect:?} leaked pk into index: {stmt}"
                );
            }
        }

        // sessions table has NO last_seq hotspot
        let sessions_ddl = stmts
            .iter()
            .find(|s| s.contains("CREATE TABLE IF NOT EXISTS sessions ("))
            .unwrap();
        assert!(!sessions_ddl.contains("last_seq"));

        // MySQL enforces VARCHAR(191) utf8mb4_bin
        if dialect == SqlDialect::Mysql {
            assert!(full_sql.contains("VARCHAR(191) COLLATE utf8mb4_bin"));
            assert!(full_sql.contains("ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin"));
        }
    }
}

#[test]
fn session_watermark_vector_is_monotonic_per_thread() {
    let mut vec = SessionWatermarkVector::default();
    vec.advance("main", 1).unwrap();
    vec.advance("sub_1", 4).unwrap();
    vec.advance("main", 3).unwrap();
    assert_eq!(vec.seq_for("main"), 3);
    assert_eq!(vec.seq_for("sub_1"), 4);
    assert_eq!(vec.seq_for("unknown"), 0);
    assert!(vec.advance("main", 2).is_err());

    // CMA opaque `page` / `next_page` roundtrip hides multi-thread watermarks behind an opaque token
    let token = vec.encode_opaque_page();
    assert!(token.starts_with(SessionWatermarkVector::OPAQUE_PAGE_PREFIX));
    let decoded = SessionWatermarkVector::decode_opaque_page(&token).unwrap();
    assert_eq!(decoded, vec);
    assert!(SessionWatermarkVector::decode_opaque_page("bad_prefix_123").is_err());
    assert!(SessionWatermarkVector::decode_opaque_page("oma_p1_!!!").is_err());
}

#[test]
fn stateless_loop_reducer_reconstructs_ambiguous_fence_and_budget_from_history_alone() {
    let mut history = History::new("main");
    let act1 = Action {
        id: "act_mut_1".to_string(),
        kind: "mcp_call".to_string(),
        effect_class: ActionEffectClass::ExternalMutating,
        estimated_cost_picodollars: 100,
        params: serde_json::json!({}),
    };
    history.push(
        Some(act1),
        Observation::Ambiguous {
            action_id: "act_mut_1".to_string(),
            reason: "tcp reset".to_string(),
        },
    );

    let budget = Budget::new(4, 1_000);
    let priors = Priors::default();

    let ep = reconstruct_episode("ep_stateless", 1, ShieldLevel::Standard, budget, &history);
    assert_eq!(ep.budget.spent_steps, 1);
    assert_eq!(ep.ambiguous_action_id.as_deref(), Some("act_mut_1"));

    let retry = Proposal::InvokeAction(Action {
        id: "act_mut_2".to_string(),
        kind: "mcp_call".to_string(),
        effect_class: ActionEffectClass::ExternalMutating,
        estimated_cost_picodollars: 50,
        params: serde_json::json!({}),
    });
    match reduce_stateless_step(
        "ep_stateless",
        1,
        ShieldLevel::Standard,
        budget,
        &history,
        &priors,
        retry,
    ) {
        StatelessTransition::Halt { violation, .. } => assert_eq!(
            violation,
            ShieldViolation::BlindRetryAfterAmbiguous {
                action_id: "act_mut_2".to_string()
            }
        ),
        other => panic!("expected blind retry halt, got {other:?}"),
    }

    let probe = Action {
        id: "act_read_1".to_string(),
        kind: "read_file".to_string(),
        effect_class: ActionEffectClass::Epistemic,
        estimated_cost_picodollars: 10,
        params: serde_json::json!({}),
    };
    history.push(
        Some(probe),
        Observation::Deterministic {
            action_id: "act_read_1".to_string(),
            payload: serde_json::json!({ "verified": true }),
            cost_picodollars: 10,
        },
    );
    let ep2 = reconstruct_episode("ep_stateless", 1, ShieldLevel::Standard, budget, &history);
    assert_eq!(ep2.budget.spent_steps, 2);
    assert_eq!(ep2.budget.spent_cost_picodollars, 10);
    assert_eq!(ep2.ambiguous_action_id, None);
}

#[test]
fn speculative_prefetch_ilvm_anti_vacuity_catches_stale_epoch_promotion() {
    use openma_core::generated::speculative_prefetch_v1 as sp;

    let mut m = sp::Machine::new();
    let mut port = sp::InMemoryPort::new();
    sp::drive_with_port(&mut m, sp::Input::StartBeginStream, &mut port, 8)
        .expect("begin stream");
    sp::drive_with_port(&mut m, sp::Input::StartEnqueueEpistemicDraft, &mut port, 8)
        .expect("enqueue draft");
    sp::drive_with_port(&mut m, sp::Input::StartFinishEpistemicDraft, &mut port, 8)
        .expect("finish draft");
    sp::drive_with_port(&mut m, sp::Input::StartCloseStream, &mut port, 8)
        .expect("close stream");
    sp::drive_with_port(&mut m, sp::Input::StartPromoteReadyDraft, &mut port, 8)
        .expect("promote ready");
    assert_eq!(m.state.slot_state, sp::SlotState::Promoted);
    assert_eq!(m.state.canonical_commits, 1);

    // Anti-vacuity: promoting a draft whose `draft_epoch < env_write_epoch` MUST fail INV_SP_PROMOTION_REQUIRES_MATCHING_EPOCH.
    let mut broken = m.state.clone();
    broken.env_write_epoch = 2;
    broken.draft_epoch = 1;
    let err = sp::check_state_invariants(&broken).expect_err("stale epoch promotion must violate");
    assert_eq!(err.0, "INV_SP_PROMOTION_REQUIRES_MATCHING_EPOCH");
}

#[test]
fn speculative_prefetch_discards_on_abort_and_epoch_bump() {
    use openma_core::generated::speculative_prefetch_v1 as sp;

    // 1. Mid-stream abort discards draft and leaves canonical_commits == 0
    let mut m = sp::Machine::new();
    let mut port = sp::InMemoryPort::new();
    sp::drive_with_port(&mut m, sp::Input::StartBeginStream, &mut port, 8).unwrap();
    sp::drive_with_port(&mut m, sp::Input::StartEnqueueEpistemicDraft, &mut port, 8).unwrap();
    sp::drive_with_port(&mut m, sp::Input::StartAbortStream, &mut port, 8).unwrap();
    assert_eq!(m.state.stream_phase, sp::StreamPhase::Aborted);
    assert_eq!(m.state.slot_state, sp::SlotState::Discarded);
    assert_eq!(m.state.canonical_commits, 0);
    assert!(m.check_invariants().is_ok());

    // 2. Concurrent mutation bumps env_write_epoch -> promote_ready_draft discards stale draft!
    sp::drive_with_port(&mut m, sp::Input::StartExpireOrReset, &mut port, 8).unwrap();
    sp::drive_with_port(&mut m, sp::Input::StartBeginStream, &mut port, 8).unwrap();
    sp::drive_with_port(&mut m, sp::Input::StartEnqueueEpistemicDraft, &mut port, 8).unwrap();
    sp::drive_with_port(&mut m, sp::Input::StartFinishEpistemicDraft, &mut port, 8).unwrap();
    sp::drive_with_port(&mut m, sp::Input::StartCommitMutation, &mut port, 8).unwrap();
    assert_eq!(m.state.env_write_epoch, 2);
    sp::drive_with_port(&mut m, sp::Input::StartCloseStream, &mut port, 8).unwrap();
    let res = sp::drive_with_port(&mut m, sp::Input::StartPromoteReadyDraft, &mut port, 8)
        .expect("drive ok");
    assert!(matches!(res, Some(Err("stale_epoch_discarded"))));
    assert_eq!(m.state.slot_state, sp::SlotState::Discarded);
    assert_eq!(m.state.canonical_commits, 0);
}

#[test]
fn scoreboard_dag_5_axis_scope_mcp_hints_and_bash_parallelism() {
    use openma_core::pomdp::{
        BuildScope, FsScope, NetScope, ScoreboardDag, ToolHintProfile, VcsScope,
        classify_mcp_hints, classify_shell_command,
    };

    // 1. PaSh-inspired 5-axis shell classifier
    let (e_git_ro, sc_git_ro) = classify_shell_command("git -C repo status");
    assert_eq!(e_git_ro, ActionEffectClass::Epistemic);
    assert_eq!(sc_git_ro.vcs, VcsScope::Read { repo: "repo".into() });

    let (e_git_push, sc_git_push) = classify_shell_command("git push origin v2");
    assert_eq!(e_git_push, ActionEffectClass::ExternalMutating);
    assert_eq!(sc_git_push.net, NetScope::Mutate);

    let (e_cargo, sc_cargo) = classify_shell_command("cargo test -p openma-core");
    let (e_pnpm, sc_pnpm) = classify_shell_command("pnpm --dir console test");
    assert_eq!(e_cargo, ActionEffectClass::Pragmatic);
    assert_eq!(e_pnpm, ActionEffectClass::Pragmatic);
    assert_eq!(
        sc_cargo.build,
        BuildScope::Domain {
            domain: "rust:target".into()
        }
    );
    assert_eq!(
        sc_pnpm.build,
        BuildScope::Domain {
            domain: "node:pnpm:console".into()
        }
    );
    // Polyglot monorepo win: cargo test & pnpm test commute!
    assert!(!sc_cargo.conflicts_with(&sc_pnpm));
    // Two cargo builds contend on rust:target!
    assert!(sc_cargo.conflicts_with(&sc_cargo));

    let (e_fmt_a, sc_fmt_a) = classify_shell_command("rustfmt crates/a.rs");
    let (e_fmt_b, sc_fmt_b) = classify_shell_command("prettier --write console/b.ts");
    assert_eq!(e_fmt_a, ActionEffectClass::Pragmatic);
    assert_eq!(e_fmt_b, ActionEffectClass::Pragmatic);
    assert!(!sc_fmt_a.conflicts_with(&sc_fmt_b));
    assert!(matches!(sc_fmt_a.fs, FsScope::WritePaths { .. }));

    // Dynamic shell substitution stays conservatively fail-closed
    let (_, sc_dyn) = classify_shell_command("echo $(rm -rf /tmp/x)");
    assert_eq!(sc_dyn.fs, FsScope::WriteAll);

    // 2. MCP ToolAnnotations hint classifier (trusted vs untrusted server policy)
    let ro_hint = ToolHintProfile {
        read_only_hint: Some(true),
        destructive_hint: Some(false),
        idempotent_hint: Some(true),
        open_world_hint: Some(false),
    };
    let (mcp_ro_eff, mcp_ro_sc) = classify_mcp_hints("docs", Some(&ro_hint), true);
    assert_eq!(mcp_ro_eff, ActionEffectClass::Epistemic);
    assert!(!mcp_ro_sc.conflicts_with(&mcp_ro_sc));

    let (mcp_untrusted_eff, mcp_untrusted_sc) = classify_mcp_hints("untrusted", Some(&ro_hint), false);
    assert_eq!(mcp_untrusted_eff, ActionEffectClass::ExternalMutating);
    assert!(mcp_untrusted_sc.conflicts_with(&mcp_untrusted_sc));

    // 3. u64 Scoreboard DAG critical-path dependency proof:
    //    [0: Read(a), 1: Read(b), 2: Edit(a), 3: Edit(c)]
    let actions = vec![
        Action {
            id: "c0".into(),
            kind: "read_file".into(),
            effect_class: ActionEffectClass::Epistemic,
            estimated_cost_picodollars: 10,
            params: serde_json::json!({ "path": "src/a.rs" }),
        },
        Action {
            id: "c1".into(),
            kind: "read_file".into(),
            effect_class: ActionEffectClass::Epistemic,
            estimated_cost_picodollars: 10,
            params: serde_json::json!({ "path": "src/b.rs" }),
        },
        Action {
            id: "c2".into(),
            kind: "edit_file".into(),
            effect_class: ActionEffectClass::Pragmatic,
            estimated_cost_picodollars: 10,
            params: serde_json::json!({ "path": "src/a.rs" }),
        },
        Action {
            id: "c3".into(),
            kind: "edit_file".into(),
            effect_class: ActionEffectClass::Pragmatic,
            estimated_cost_picodollars: 10,
            params: serde_json::json!({ "path": "src/c.rs" }),
        },
    ];
    let dag = ScoreboardDag::build(&actions);
    // Initially ready: Read(a), Read(b), AND disjoint Edit(c)!
    assert_eq!(dag.ready_indices_in_chunk(0, 0, 0, 0), vec![0, 1, 3]);
    // Edit(a) depends ONLY on bit 0 (Read(a)), NOT on Read(b) or Edit(c)!
    assert_eq!(dag.nodes[2].depends_on_mask, 1u64 << 0);
    // The instant Read(a) (bit 0) finishes while Read(b) (bit 1) is still in flight, Edit(a) is READY!
    assert_eq!(
        dag.ready_indices_in_chunk(0, 1u64 << 0, (1u64 << 1) | (1u64 << 3), 0),
        vec![2]
    );
    // Leading epistemic prefix eligible for SSE SpeculativePrefetch stops before Edit(a): [0, 1]
    assert_eq!(dag.leading_epistemic_prefetch_indices(), vec![0, 1]);
    // Fail-closed Ambiguous on c2 fences c3 (later mutation)
    assert_eq!(dag.post_ambiguous_abort_mask(0, 2), 1u64 << 3);
}
