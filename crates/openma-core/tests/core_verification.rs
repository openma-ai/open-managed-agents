use openma_core::generated::environment_bond_lease_v1 as ebl;
use openma_core::generated::mcp_bond_discovery_v1 as mcp_fsm;
use openma_core::generated::thread_event_log_v1 as tel;
use openma_core::mcp_bond::{
    DEFAULT_CONNECTION_COOLDOWN_MS, MCP_BOND_CORE_TABLES, McpDiscoveryState, McpPrefixWindow,
    McpToolDefinition, build_compact_catalog_index, render_mcp_bond_ddl, search_mcp_tools,
};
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
}

#[test]
fn mcp_bond_discovery_prefix_freeze_and_ambiguous_call_non_replay() {
    // 1. Drive ILVM-generated MCP Bond FSM through warmup -> lease -> tools/list -> Ambiguous tools/call -> reconcile
    let mut m = mcp_fsm::Machine::new();
    let mut ok_port = mcp_fsm::InMemoryPort::new();

    mcp_fsm::drive_with_port(&mut m, mcp_fsm::Input::StartEnqueueWarmup, &mut ok_port, 8)
        .unwrap()
        .unwrap()
        .unwrap();
    mcp_fsm::drive_with_port(&mut m, mcp_fsm::Input::StartAcquireMcpLease, &mut ok_port, 8)
        .unwrap()
        .unwrap()
        .unwrap();
    mcp_fsm::drive_with_port(&mut m, mcp_fsm::Input::StartRunToolsList, &mut ok_port, 8)
        .unwrap()
        .unwrap()
        .unwrap();
    assert_eq!(m.state.discovery, mcp_fsm::DiscoveryStatus::Ready);
    assert!(m.state.prefix_frozen);
    assert_eq!(m.state.lease_generation, 1);

    // Mutating tools/call hitting Ambiguous MUST park in AmbiguousOutcome (strict non-replay)
    let mut amb_port = mcp_fsm::InMemoryPort::with_outcomes(vec![mcp_fsm::EffectOutcome::Ambiguous]);
    let call_res = mcp_fsm::drive_with_port(&mut m, mcp_fsm::Input::StartExecuteToolsCall, &mut amb_port, 8)
        .unwrap()
        .unwrap();
    assert!(call_res.is_err());
    assert_eq!(m.state.call_state, mcp_fsm::CallState::AmbiguousOutcome);
    assert!(m.state.needs_reprobe);
    // Blind replay MUST be rejected by ILVM FSM guard
    assert!(m.step(mcp_fsm::Input::StartExecuteToolsCall).is_err());

    // Reconcile clears AmbiguousOutcome cleanly
    mcp_fsm::drive_with_port(&mut m, mcp_fsm::Input::StartReconcileAmbiguousCall, &mut ok_port, 8)
        .unwrap()
        .unwrap()
        .unwrap();
    assert_eq!(m.state.call_state, mcp_fsm::CallState::Idle);
    assert!(m.check_invariants().is_ok());

    // 2. Verify McpPrefixWindow Prompt Cache freeze + monotonic tool_search + Vault invalidation
    let mut win = McpPrefixWindow::new("github");
    let req1 = win.enqueue_warmup();
    assert!(win.apply_discovery_ready(req1, "sha256:v1"));
    assert_eq!(win.effective_tools_schema_sha256(), Some("sha256:v1"));
    assert!(win.should_skip_probe(1_000));

    // Monotonic tool_search deferred activation
    assert!(win.activate_tool_via_search("create_issue"));
    assert!(!win.activate_tool_via_search("create_issue"));
    assert!(win.activate_tool_via_search("list_prs"));
    assert_eq!(win.activated_tools, vec!["create_issue", "list_prs"]);

    // Transient failure preserves frozen_schema_sha256 for Prompt Cache + applies 30s cooldown
    assert!(win.apply_connection_failed(req1, 5_000, "ECONNRESET"));
    assert_eq!(win.status, McpDiscoveryState::ConnectionFailed);
    assert_eq!(win.effective_tools_schema_sha256(), Some("sha256:v1"));
    assert!(win.availability_notice.is_some());
    assert!(win.should_skip_probe(5_000 + DEFAULT_CONNECTION_COOLDOWN_MS - 1));
    assert!(!win.should_skip_probe(5_000 + DEFAULT_CONNECTION_COOLDOWN_MS));

    // Auth failure has ZERO cooldown
    assert!(win.apply_auth_failed(req1, "401 Unauthorized"));
    assert_eq!(win.status, McpDiscoveryState::AuthFailed);
    assert_eq!(win.cooldown_until_ms, None);
    assert!(!win.should_skip_probe(5_000));

    // Vault invalidation supersedes stale in-flight warmup request_seq
    let req2 = win.invalidate_credentials();
    assert!(!win.apply_discovery_ready(req1, "sha256:stale"));
    assert!(win.apply_discovery_ready(req2, "sha256:v2"));
    assert_eq!(win.effective_tools_schema_sha256(), Some("sha256:v2"));

    // Compaction window bump resets frozen prefix & deferred activations cleanly
    let req3 = win.advance_compaction_window();
    assert_eq!(win.window_generation, 2);
    assert_eq!(win.frozen_schema_sha256, None);
    assert!(win.activated_tools.is_empty());
    assert!(win.apply_discovery_ready(req3, "sha256:v3"));
    assert_eq!(win.effective_tools_schema_sha256(), Some("sha256:v3"));
}

#[test]
fn mcp_bond_discovery_anti_vacuity_catches_unleased_call_and_auth_cooldown() {
    let mut broken_auth = mcp_fsm::McpBondDiscovery::initial();
    broken_auth.initialized_rank = 1;
    broken_auth.pending_demand = 1;
    broken_auth.handled_demand = 1;
    broken_auth.request_seq = 1;
    broken_auth.active_request_seq = 1;
    broken_auth.discovery = mcp_fsm::DiscoveryStatus::AuthFailed;
    broken_auth.cooldown_active = true; // Forbidden!
    let err = mcp_fsm::check_state_invariants(&broken_auth).expect_err("must reject auth cooldown");
    assert_eq!(err.0, "INV_MCP_AUTH_FAILED_NO_COOLDOWN");

    let mut broken_call = mcp_fsm::McpBondDiscovery::initial();
    broken_call.initialized_rank = 1;
    broken_call.pending_demand = 1;
    broken_call.handled_demand = 1;
    broken_call.request_seq = 1;
    broken_call.active_request_seq = 1;
    broken_call.discovery = mcp_fsm::DiscoveryStatus::Ready;
    broken_call.prefix_frozen = true;
    broken_call.lease = mcp_fsm::LeaseState::Stopped;
    broken_call.call_state = mcp_fsm::CallState::InFlight; // Unleased in-flight call!
    let err2 = mcp_fsm::check_state_invariants(&broken_call).expect_err("must reject unleased call");
    assert_eq!(err2.0, "INV_MCP_CALL_REQUIRES_LEASE_AND_READY");
}

#[test]
fn mcp_bond_ddl_is_outside_pure_kernel_zero_fk_zero_json_zero_pk_index_across_4_dialects() {
    for dialect in [
        SqlDialect::Postgres,
        SqlDialect::Mysql,
        SqlDialect::Sqlite,
        SqlDialect::D1,
    ] {
        let kernel_sql = render_v2_kernel_ddl(dialect).join("\n");
        let mcp_stmts = render_mcp_bond_ddl(dialect);
        let mcp_sql = mcp_stmts.join("\n");

        // Zero FKs & zero native JSON columns
        assert!(!mcp_sql.to_uppercase().contains("FOREIGN KEY"));
        assert!(!mcp_sql.to_uppercase().contains("REFERENCES"));
        assert!(!mcp_sql.to_uppercase().contains(" JSON "));
        assert!(!mcp_sql.to_uppercase().contains(" JSONB"));

        // Strictly outside Pure Kernel DDL
        for tbl in MCP_BOND_CORE_TABLES {
            assert!(
                !kernel_sql.contains(&format!("CREATE TABLE IF NOT EXISTS {tbl} (")),
                "pure kernel leaked MCP Bond table {tbl}"
            );
            assert!(
                mcp_sql.contains(&format!("CREATE TABLE IF NOT EXISTS {tbl} (")),
                "MCP Bond DDL missing table {tbl} for {dialect:?}"
            );
        }

        // Physical pk never enters any CREATE INDEX
        for stmt in &mcp_stmts {
            if stmt.starts_with("CREATE INDEX") {
                assert!(!stmt.contains("(pk") && !stmt.contains(", pk") && !stmt.contains("pk)"));
            }
        }

        if dialect == SqlDialect::Mysql {
            assert!(mcp_sql.contains("MEDIUMTEXT"));
            assert!(mcp_sql.contains("VARCHAR(191) COLLATE utf8mb4_bin"));
        }
    }
}

#[test]
fn mcp_compact_catalog_and_tool_search_are_deterministic_and_bounded() {
    let servers = vec![(
        "docs".to_string(),
        vec![
            McpToolDefinition {
                name: "search_docs".to_string(),
                description: "Search internal architecture documentation".to_string(),
                input_schema: serde_json::json!({"type": "object", "properties": {"q": {"type": "string"}}}),
                read_only: true,
            },
            McpToolDefinition {
                name: "create_ticket".to_string(),
                description: "Create an incident ticket".to_string(),
                input_schema: serde_json::json!({"type": "object", "properties": {"title": {"type": "string"}}}),
                read_only: false,
            },
        ],
    )];

    let index = build_compact_catalog_index(&servers);
    assert_eq!(index.len(), 2);
    assert_eq!(index[0].tool_name, "create_ticket");
    assert_eq!(index[1].tool_name, "search_docs");

    let hits = search_mcp_tools(&servers, "search architecture", 1);
    assert_eq!(hits.len(), 1);
    assert_eq!(hits[0].0, "docs");
    assert_eq!(hits[0].1.name, "search_docs");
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

    // Pure stateless reconstruction catches prior Ambiguous and blocks blind mutating retry!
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

    // Subsequent Epistemic read clears ambiguity deterministically on next stateless reconstruction!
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
