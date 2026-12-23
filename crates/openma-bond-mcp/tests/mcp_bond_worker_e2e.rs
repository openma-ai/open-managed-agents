use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

use async_trait::async_trait;
use openma_bond_mcp::{
    McpBondStore, McpBondWorker, McpCallOutcome, McpListOutcome, McpTransport, McpWorkerConfig,
    SqlxSqliteMcpBondStore,
};
use openma_core::mcp_bond::{McpDiscoveryState, McpToolDefinition};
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
