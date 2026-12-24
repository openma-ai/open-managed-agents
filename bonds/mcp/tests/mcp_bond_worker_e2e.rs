use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

use async_trait::async_trait;
use openma_bond_mcp::generated::mcp_bond_discovery_v1 as mcp_fsm;
use openma_bond_mcp::{
    DEFAULT_CONNECTION_COOLDOWN_MS, MCP_BOND_CORE_TABLES, McpBondStore, McpBondWorker,
    McpCallOutcome, McpDiscoveryState, McpListOutcome, McpPrefixWindow, McpToolDefinition,
    McpTransport, McpWorkerConfig, SqlxSqliteMcpBondStore, build_compact_catalog_index,
    render_mcp_bond_ddl, search_mcp_tools,
};
use openma_core::schema::{SqlDialect, render_v2_kernel_ddl};
use openma_storage::sqlx_store::SqlxSqliteStorage;
use openma_storage::{NewEventInput, StoragePort, ThreadKey};
use tokio::sync::Notify;

struct FlakyDiscoveryTransport {
    list_calls: AtomicUsize,
    mode: AtomicUsize, // 0 = fail twice then ok; 1 = always transient fail; 2 = auth fail
}

#[async_trait]
impl McpTransport for FlakyDiscoveryTransport {
    async fn list_tools(
        &self,
        _server_name: &str,
        _transport_config: &serde_json::Value,
    ) -> McpListOutcome {
        let n = self.list_calls.fetch_add(1, Ordering::SeqCst) + 1;
        match self.mode.load(Ordering::SeqCst) {
            0 => {
                if n < 3 {
                    McpListOutcome::TransientError {
                        code: "ECONNRESET".to_string(),
                        message: format!("transient reset attempt {n}"),
                    }
                } else {
                    McpListOutcome::Ok(vec![McpToolDefinition {
                        name: "lookup_doc".to_string(),
                        description: "Read doc".to_string(),
                        input_schema: serde_json::json!({ "type": "object" }),
                        read_only: true,
                        annotations: None,
                    }])
                }
            }
            1 => McpListOutcome::TransientError {
                code: "ETIMEDOUT".to_string(),
                message: "upstream timeout".to_string(),
            },
            _ => McpListOutcome::AuthFailed {
                code: "401".to_string(),
                message: "token expired".to_string(),
            },
        }
    }

    async fn call_tool(
        &self,
        _server_name: &str,
        _transport_config: &serde_json::Value,
        _tool_name: &str,
        _arguments: &serde_json::Value,
    ) -> McpCallOutcome {
        McpCallOutcome::Ok {
            output: serde_json::json!({ "ok": true }),
        }
    }
}

struct AmbiguousCallTransport {
    call_count: AtomicUsize,
}

#[async_trait]
impl McpTransport for AmbiguousCallTransport {
    async fn list_tools(
        &self,
        _server_name: &str,
        _transport_config: &serde_json::Value,
    ) -> McpListOutcome {
        McpListOutcome::Ok(vec![])
    }

    async fn call_tool(
        &self,
        _server_name: &str,
        _transport_config: &serde_json::Value,
        _tool_name: &str,
        _arguments: &serde_json::Value,
    ) -> McpCallOutcome {
        self.call_count.fetch_add(1, Ordering::SeqCst);
        McpCallOutcome::Ambiguous {
            reason: "tcp reset after request transmitted".to_string(),
        }
    }
}

#[tokio::test]
async fn mcp_worker_retries_transient_list_preserves_frozen_prefix_and_fast_fails_auth() {
    let storage = Arc::new(SqlxSqliteStorage::connect("sqlite::memory:").await.unwrap());
    let mcp_store = Arc::new(
        SqlxSqliteMcpBondStore::from_pool(storage.pool().clone())
            .await
            .unwrap(),
    );
    let key = ThreadKey::new("ws_1", "sess_1", "main");
    storage.ensure_thread(&key, 1000).await.unwrap();

    let transport = Arc::new(FlakyDiscoveryTransport {
        list_calls: AtomicUsize::new(0),
        mode: AtomicUsize::new(0),
    });

    let worker = McpBondWorker::new(
        storage.clone(),
        mcp_store.clone(),
        transport.clone(),
        Arc::new(Notify::new()),
        Arc::new(Notify::new()),
        Arc::new(Notify::new()),
        None,
        McpWorkerConfig {
            retry_backoff: Duration::from_millis(1),
            ..McpWorkerConfig::default()
        },
    );

    // 1. Register pending warmup -> 2 transient resets + 3rd succeeds
    mcp_store
        .register_server_pending(&key, "cloud", "docs", &serde_json::json!({}), 1000)
        .await
        .unwrap();
    assert_eq!(worker.tick_once().await, 1);
    assert_eq!(transport.list_calls.load(Ordering::SeqCst), 3);

    let states = mcp_store.list_thread_mcp_states(&key).await.unwrap();
    assert_eq!(states.len(), 1);
    assert_eq!(states[0].status, McpDiscoveryState::Ready);
    let frozen = states[0]
        .frozen_schema_sha256
        .clone()
        .expect("frozen_schema_sha256 must be pinned");
    let schema = mcp_store
        .get_tool_schema("ws_1", &frozen)
        .await
        .unwrap()
        .expect("schema deduplicated in mcp_tool_schemas");
    assert_eq!(schema.tool_count, 1);

    // 2. Subsequent transient outage sets ConnectionFailed + 30s cooldown, preserving `frozen_schema_sha256`!
    transport.mode.store(1, Ordering::SeqCst);
    mcp_store
        .enqueue_reprobe(&key, "cloud", "docs", 2000)
        .await
        .unwrap();
    assert_eq!(worker.tick_once().await, 1);

    let states2 = mcp_store.list_thread_mcp_states(&key).await.unwrap();
    assert_eq!(states2[0].status, McpDiscoveryState::ConnectionFailed);
    assert!(states2[0].cooldown_until_ms.is_some());
    assert_eq!(
        states2[0].frozen_schema_sha256.as_deref(),
        Some(frozen.as_str()),
        "transient failure MUST preserve frozen_schema_sha256 for Prompt Cache"
    );

    // 3. 401 AuthFailed fast-fails with ZERO retry and ZERO cooldown
    transport.mode.store(2, Ordering::SeqCst);
    let before_auth_calls = transport.list_calls.load(Ordering::SeqCst);
    let pending_auth = mcp_store
        .enqueue_reprobe(&key, "cloud", "docs", 3000)
        .await
        .unwrap();
    assert_eq!(worker.tick_once().await, 1);
    assert_eq!(
        transport.list_calls.load(Ordering::SeqCst) - before_auth_calls,
        1,
        "401 AuthFailed must NOT retry"
    );
    let states3 = mcp_store.list_thread_mcp_states(&key).await.unwrap();
    assert_eq!(states3[0].status, McpDiscoveryState::AuthFailed);
    assert_eq!(states3[0].cooldown_until_ms, None);

    // 4. Vault invalidation clears frozen hash & supersedes stale in-flight request_seq
    mcp_store
        .invalidate_credentials("ws_1", "sess_1", "cloud", "docs", 4000)
        .await
        .unwrap();
    let stale_applied = mcp_store
        .cas_complete_discovery_ready(&key, "docs", pending_auth.request_seq, "sha_stale", 4001)
        .await
        .unwrap();
    assert!(!stale_applied, "stale request_seq MUST be rejected by CAS");
    let states4 = mcp_store.list_thread_mcp_states(&key).await.unwrap();
    assert_eq!(states4[0].status, McpDiscoveryState::Pending);
    assert_eq!(states4[0].frozen_schema_sha256, None);
}

#[tokio::test]
async fn mcp_worker_executes_eventlog_call_once_and_forbids_ambiguous_replay() {
    let storage = Arc::new(SqlxSqliteStorage::connect("sqlite::memory:").await.unwrap());
    let mcp_store = Arc::new(
        SqlxSqliteMcpBondStore::from_pool(storage.pool().clone())
            .await
            .unwrap(),
    );
    let key = ThreadKey::new("ws_amb", "sess_amb", "main");
    storage.ensure_thread(&key, 1000).await.unwrap();

    // Register server state (already ready) & write `agent.mcp_tool_use` directly to EventLog
    let st = mcp_store
        .register_server_pending(&key, "cloud", "payments", &serde_json::json!({}), 1000)
        .await
        .unwrap();
    mcp_store
        .cas_complete_discovery_ready(&key, "payments", st.request_seq, "sha_pay", 1001)
        .await
        .unwrap();

    let call_ev = NewEventInput {
        event_id: "ev_mcp_use_1".to_string(),
        event_type: "agent.mcp_tool_use".to_string(),
        dedupe_key: None,
        payload: serde_json::json!({
            "call_id": "call_pay_1",
            "server_name": "payments",
            "tool_name": "charge_card",
            "arguments": { "amount": 500 }
        }),
        is_user_input: false,
        created_at_ms: 1002,
    };
    storage.append_user_events(&key, 0, &[call_ev], 1002).await.unwrap();
    mcp_store
        .bump_call_demand("ws_amb", "sess_amb", "cloud", 1003)
        .await
        .unwrap();

    let transport = Arc::new(AmbiguousCallTransport {
        call_count: AtomicUsize::new(0),
    });
    let worker = McpBondWorker::new(
        storage.clone(),
        mcp_store.clone(),
        transport.clone(),
        Arc::new(Notify::new()),
        Arc::new(Notify::new()),
        Arc::new(Notify::new()),
        None,
        McpWorkerConfig::default(),
    );

    // Tick 1 executes call ONCE, records `session.mcp_delivered` + `user.mcp_tool_result(ambiguous)`
    assert_eq!(worker.tick_once().await, 1);
    assert_eq!(transport.call_count.load(Ordering::SeqCst), 1);

    // Tick 2 after spurious demand bump MUST NOT replay the mutating MCP call!
    mcp_store
        .bump_call_demand("ws_amb", "sess_amb", "cloud", 2000)
        .await
        .unwrap();
    assert_eq!(worker.tick_once().await, 1);
    assert_eq!(
        transport.call_count.load(Ordering::SeqCst),
        1,
        "mutating tools/call MUST NEVER replay after session.mcp_delivered"
    );

    let events = storage.list_thread_events(&key, 0).await.unwrap();
    let types: Vec<&str> = events.iter().map(|e| e.event_type.as_str()).collect();
    assert_eq!(
        types,
        vec![
            "agent.mcp_tool_use",
            "session.mcp_delivered",
            "user.mcp_tool_result"
        ]
    );
    assert_eq!(events[2].payload["status"], "ambiguous");

    let states = mcp_store.list_thread_mcp_states(&key).await.unwrap();
    assert!(states[0].needs_reprobe);
    assert_eq!(states[0].frozen_schema_sha256.as_deref(), Some("sha_pay"));
}

#[test]
fn mcp_bond_discovery_prefix_freeze_and_ambiguous_call_non_replay() {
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

    let mut amb_port = mcp_fsm::InMemoryPort::with_outcomes(vec![mcp_fsm::EffectOutcome::Ambiguous]);
    let call_res = mcp_fsm::drive_with_port(&mut m, mcp_fsm::Input::StartExecuteToolsCall, &mut amb_port, 8)
        .unwrap()
        .unwrap();
    assert!(call_res.is_err());
    assert_eq!(m.state.call_state, mcp_fsm::CallState::AmbiguousOutcome);
    assert!(m.state.needs_reprobe);
    assert!(m.step(mcp_fsm::Input::StartExecuteToolsCall).is_err());

    mcp_fsm::drive_with_port(&mut m, mcp_fsm::Input::StartReconcileAmbiguousCall, &mut ok_port, 8)
        .unwrap()
        .unwrap()
        .unwrap();
    assert_eq!(m.state.call_state, mcp_fsm::CallState::Idle);
    assert!(m.check_invariants().is_ok());

    let mut win = McpPrefixWindow::new("github");
    let req1 = win.enqueue_warmup();
    assert!(win.apply_discovery_ready(req1, "sha256:v1"));
    assert_eq!(win.effective_tools_schema_sha256(), Some("sha256:v1"));
    assert!(win.should_skip_probe(1_000));

    assert!(win.activate_tool_via_search("create_issue"));
    assert!(!win.activate_tool_via_search("create_issue"));
    assert!(win.activate_tool_via_search("list_prs"));
    assert_eq!(win.activated_tools, vec!["create_issue", "list_prs"]);

    assert!(win.apply_connection_failed(req1, 5_000, "ECONNRESET"));
    assert_eq!(win.status, McpDiscoveryState::ConnectionFailed);
    assert_eq!(win.effective_tools_schema_sha256(), Some("sha256:v1"));
    assert!(win.availability_notice.is_some());
    assert!(win.should_skip_probe(5_000 + DEFAULT_CONNECTION_COOLDOWN_MS - 1));
    assert!(!win.should_skip_probe(5_000 + DEFAULT_CONNECTION_COOLDOWN_MS));

    assert!(win.apply_auth_failed(req1, "401 Unauthorized"));
    assert_eq!(win.status, McpDiscoveryState::AuthFailed);
    assert_eq!(win.cooldown_until_ms, None);
    assert!(!win.should_skip_probe(5_000));

    let req2 = win.invalidate_credentials();
    assert!(!win.apply_discovery_ready(req1, "sha256:stale"));
    assert!(win.apply_discovery_ready(req2, "sha256:v2"));
    assert_eq!(win.effective_tools_schema_sha256(), Some("sha256:v2"));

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
    broken_auth.cooldown_active = true;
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
    broken_call.call_state = mcp_fsm::CallState::InFlight;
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

        assert!(!mcp_sql.to_uppercase().contains("FOREIGN KEY"));
        assert!(!mcp_sql.to_uppercase().contains("REFERENCES"));
        assert!(!mcp_sql.to_uppercase().contains(" JSON "));
        assert!(!mcp_sql.to_uppercase().contains(" JSONB"));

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
                annotations: None,
            },
            McpToolDefinition {
                name: "create_ticket".to_string(),
                description: "Create an incident ticket".to_string(),
                input_schema: serde_json::json!({"type": "object", "properties": {"title": {"type": "string"}}}),
                read_only: false,
                annotations: None,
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
