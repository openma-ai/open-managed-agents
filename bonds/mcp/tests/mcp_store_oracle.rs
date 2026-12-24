//! 4-Dialect Differential Conformance Oracle for `McpBondStore` (SQLite, Real PostgreSQL 16,
//! Real MySQL 8.0 `utf8mb4_bin`, and Cloudflare D1 atomic `db.batch()` builders).

use openma_bond_mcp::d1::{
    build_acquire_mcp_lease_d1_batch, build_advance_compaction_window_d1_batch,
    build_bump_call_demand_d1_batch, build_complete_discovery_ready_d1_batch,
    build_fail_discovery_d1_batch, build_invalidate_credentials_d1_batch,
    build_mcp_d1_ddl_statements, build_register_server_pending_d1_batch,
    build_release_mcp_lease_d1_batch,
};
use openma_bond_mcp::{
    McpBondError, McpBondStore, McpDiscoveryState, SqlxMysqlMcpBondStore,
    SqlxPostgresMcpBondStore, SqlxSqliteMcpBondStore,
};
use openma_storage::ThreadKey;
use openma_storage::d1::{D1Param, D1Statement};
use openma_storage::sqlx_store::SqlxSqliteStorage;

/// Full conformance oracle verifying identical CAS semantics, Prompt Cache prefix freeze,
/// 24h touch throttle, zero-cooldown 401 auth failure, monotonic lease generation & demand
/// guards, Compaction window advancement, and Vault credential invalidation across ALL engines.
async fn run_mcp_bond_store_tck(store: &dyn McpBondStore, ns: &str) {
    let ws = format!("ws_{ns}");
    let sess = format!("sess_{ns}");
    let route = format!("cloud_{ns}");
    let key = ThreadKey::new(&ws, &sess, "main");
    let srv_cfg = serde_json::json!({
        "type": "streamable_http",
        "url": "https://mcp.example.com/rpc",
        "__route": route
    });

    // 1. Register pending + verify initial lease demand & state
    let st1 = store
        .register_server_pending(&key, &route, "docs", &srv_cfg, 1_000)
        .await
        .expect("register_server_pending");
    assert_eq!(st1.status, McpDiscoveryState::Pending);
    assert_eq!(st1.request_seq, 1);
    assert_eq!(st1.window_generation, 1);
    assert_eq!(st1.frozen_schema_sha256, None);
    assert_eq!(st1.transport_json["type"], "streamable_http");

    // Re-registering bumps `request_seq` atomically
    let st2 = store
        .register_server_pending(&key, &route, "docs", &srv_cfg, 1_010)
        .await
        .expect("re-register pending");
    assert_eq!(st2.request_seq, 2);

    let listed_thread = store.list_thread_mcp_states(&key).await.unwrap();
    assert_eq!(listed_thread.len(), 1);
    let listed_sess = store.list_session_mcp_states(&ws, &sess).await.unwrap();
    assert_eq!(listed_sess.len(), 1);

    // 2. Lease discovery, CAS acquire, stale-generation rejection, & monotonic pending_demand guard
    let pending_leases = store.list_pending_leases(&route, 1_020, 16).await.unwrap();
    assert_eq!(pending_leases.len(), 1);
    assert_eq!(pending_leases[0].generation, 0);
    assert_eq!(pending_leases[0].pending_demand, 2);

    let lease1 = store
        .acquire_mcp_lease(&ws, &sess, &route, 0, "worker_1", 1_020, 30_000)
        .await
        .expect("acquire generation 0 -> 1");
    assert_eq!(lease1.generation, 1);
    assert_eq!(lease1.state, "active");
    assert_eq!(lease1.owner_id.as_deref(), Some("worker_1"));

    // Competing worker with stale generation 0 MUST fail CAS!
    let err = store
        .acquire_mcp_lease(&ws, &sess, &route, 0, "worker_2", 1_025, 30_000)
        .await
        .expect_err("stale generation must fail CAS");
    assert!(matches!(err, McpBondError::CasConflict(_)));

    // Mid-flight new call demand arrives BEFORE release -> release MUST preserve `pending_at_ms`!
    store
        .bump_call_demand(&ws, &sess, &route, 1_030)
        .await
        .expect("bump_call_demand");
    store
        .release_mcp_lease(
            &ws,
            &sess,
            &route,
            lease1.generation,
            "worker_1",
            lease1.pending_demand,
            1_040,
        )
        .await
        .expect("release lease preserving new demand");
    let still_pending = store.list_pending_leases(&route, 1_050, 16).await.unwrap();
    assert_eq!(
        still_pending.len(),
        1,
        "mid-flight demand MUST prevent release from clearing pending_at_ms"
    );
    assert_eq!(still_pending[0].pending_demand, 3);

    // Acquire generation 1 -> 2 and release with full `handled_demand == 3` -> clears `pending_at_ms`!
    let lease2 = store
        .acquire_mcp_lease(&ws, &sess, &route, 1, "worker_2", 1_050, 30_000)
        .await
        .expect("acquire generation 1 -> 2");
    assert_eq!(lease2.generation, 2);
    store
        .release_mcp_lease(&ws, &sess, &route, 2, "worker_2", lease2.pending_demand, 1_060)
        .await
        .expect("release lease clearing demand");
    assert!(
        store
            .list_pending_leases(&route, 1_070, 16)
            .await
            .unwrap()
            .is_empty(),
        "handled_demand >= pending_demand must clear pending_at_ms"
    );

    // 3. Content-addressed schema store + 24h touch throttle
    let s1 = store
        .put_tool_schema(&ws, "sha_v1", "[{\"name\":\"t1\"}]", 1, 10_000)
        .await
        .expect("put_tool_schema v1");
    assert_eq!(s1.tool_count, 1);
    assert_eq!(s1.last_used_at_ms, 10_000);
    // Touch within 24h MUST NOT bump `last_used_at_ms`
    let s1_throttled = store
        .put_tool_schema(&ws, "sha_v1", "[{\"name\":\"t1\"}]", 1, 20_000)
        .await
        .expect("throttled touch");
    assert_eq!(s1_throttled.last_used_at_ms, 10_000);
    // Touch after >24h MUST bump `last_used_at_ms`
    let later = 10_000 + 86_400_001;
    let s1_refreshed = store
        .put_tool_schema(&ws, "sha_v1", "[{\"name\":\"t1\"}]", 1, later)
        .await
        .expect("refreshed touch after 24h");
    assert_eq!(s1_refreshed.last_used_at_ms, later);

    let fetched = store
        .get_tool_schema(&ws, "sha_v1")
        .await
        .unwrap()
        .expect("get_tool_schema");
    assert_eq!(fetched.tools_json, "[{\"name\":\"t1\"}]");
    assert!(store.get_tool_schema(&ws, "sha_missing").await.unwrap().is_none());

    // 4. First-writer-wins CAS discovery ready + frozen_schema_sha256 pinning
    assert!(
        !store
            .cas_complete_discovery_ready(&key, "docs", 1, "sha_stale", 2_000)
            .await
            .unwrap(),
        "stale request_seq=1 must be rejected when current request_seq=2"
    );
    assert!(
        store
            .cas_complete_discovery_ready(&key, "docs", 2, "sha_v1", 2_000)
            .await
            .unwrap()
    );
    // Duplicate completion on non-pending row MUST return false
    assert!(
        !store
            .cas_complete_discovery_ready(&key, "docs", 2, "sha_v2", 2_001)
            .await
            .unwrap()
    );
    let ready_st = store.list_thread_mcp_states(&key).await.unwrap();
    assert_eq!(ready_st[0].status, McpDiscoveryState::Ready);
    assert_eq!(ready_st[0].schema_sha256.as_deref(), Some("sha_v1"));
    assert_eq!(ready_st[0].frozen_schema_sha256.as_deref(), Some("sha_v1"));

    // 5. Mark needs_reprobe + enqueue_reprobe + schema drift preserves `frozen_schema_sha256`!
    store.mark_needs_reprobe(&key, "docs", 2_100).await.unwrap();
    let marked = store.list_thread_mcp_states(&key).await.unwrap();
    assert!(marked[0].needs_reprobe);

    let reprobe = store
        .enqueue_reprobe(&key, &route, "docs", 2_200)
        .await
        .unwrap();
    assert_eq!(reprobe.status, McpDiscoveryState::Pending);
    assert_eq!(reprobe.request_seq, 3);
    assert_eq!(reprobe.frozen_schema_sha256.as_deref(), Some("sha_v1"));

    assert!(
        store
            .cas_complete_discovery_ready(&key, "docs", 3, "sha_v2_drift", 2_300)
            .await
            .unwrap()
    );
    let drifted = store.list_thread_mcp_states(&key).await.unwrap();
    assert_eq!(drifted[0].schema_sha256.as_deref(), Some("sha_v2_drift"));
    assert_eq!(
        drifted[0].frozen_schema_sha256.as_deref(),
        Some("sha_v1"),
        "Prompt Cache frozen hash MUST stay pinned to sha_v1 across reprobe drift"
    );

    // 6. Transient failure preserves frozen hash + sets cooldown; Auth failure sets ZERO cooldown!
    let rep_conn = store
        .enqueue_reprobe(&key, &route, "docs", 2_400)
        .await
        .unwrap();
    assert!(
        store
            .cas_fail_discovery(
                &key,
                "docs",
                rep_conn.request_seq,
                false,
                Some(32_400),
                "ECONNRESET",
                "tcp reset",
                2_410,
            )
            .await
            .unwrap()
    );
    let conn_st = store.list_thread_mcp_states(&key).await.unwrap();
    assert_eq!(conn_st[0].status, McpDiscoveryState::ConnectionFailed);
    assert_eq!(conn_st[0].cooldown_until_ms, Some(32_400));
    assert_eq!(conn_st[0].frozen_schema_sha256.as_deref(), Some("sha_v1"));

    let rep_auth = store
        .enqueue_reprobe(&key, &route, "docs", 2_500)
        .await
        .unwrap();
    assert!(
        store
            .cas_fail_discovery(
                &key,
                "docs",
                rep_auth.request_seq,
                true,
                Some(99_999), // MUST be ignored for auth errors!
                "401",
                "token expired",
                2_510,
            )
            .await
            .unwrap()
    );
    let auth_st = store.list_thread_mcp_states(&key).await.unwrap();
    assert_eq!(auth_st[0].status, McpDiscoveryState::AuthFailed);
    assert_eq!(auth_st[0].cooldown_until_ms, None);
    assert_eq!(auth_st[0].frozen_schema_sha256.as_deref(), Some("sha_v1"));

    // 7. Compaction advances `window_generation`, clears `frozen_schema_sha256`, & sets `compact_2`!
    store
        .advance_compaction_window(&key, &route, 3_000)
        .await
        .unwrap();
    let comp_st = store.list_thread_mcp_states(&key).await.unwrap();
    assert_eq!(comp_st[0].window_generation, 2);
    assert_eq!(comp_st[0].request_id, "compact_2");
    assert_eq!(comp_st[0].status, McpDiscoveryState::Pending);
    assert_eq!(comp_st[0].frozen_schema_sha256, None);
    assert!(
        store
            .cas_complete_discovery_ready(&key, "docs", comp_st[0].request_seq, "sha_v2_drift", 3_100)
            .await
            .unwrap()
    );
    let comp_ready = store.list_thread_mcp_states(&key).await.unwrap();
    assert_eq!(
        comp_ready[0].frozen_schema_sha256.as_deref(),
        Some("sha_v2_drift")
    );

    // 8. Vault credential invalidation clears BOTH schema & frozen hash and supersedes stale seq!
    let prev_seq = comp_ready[0].request_seq;
    store
        .invalidate_credentials(&ws, &sess, &route, "docs", 4_000)
        .await
        .unwrap();
    let inv_st = store.list_thread_mcp_states(&key).await.unwrap();
    assert_eq!(inv_st[0].status, McpDiscoveryState::Pending);
    assert_eq!(inv_st[0].schema_sha256, None);
    assert_eq!(inv_st[0].frozen_schema_sha256, None);
    assert_eq!(inv_st[0].request_seq, prev_seq + 1);
    assert!(
        !store
            .cas_complete_discovery_ready(&key, "docs", prev_seq, "sha_old", 4_010)
            .await
            .unwrap()
    );
}

#[tokio::test]
async fn mcp_store_tck_passes_on_real_sqlx_sqlite() {
    let store = SqlxSqliteMcpBondStore::connect("sqlite::memory:")
        .await
        .expect("connect sqlite");
    store.migrate().await.expect("idempotent sqlite migrate");
    run_mcp_bond_store_tck(&store, "sqlite").await;
}

#[tokio::test]
async fn mcp_store_tck_passes_on_real_sqlx_postgres() {
    let require = std::env::var("OPENMA_REQUIRE_PG_MYSQL").as_deref() == Ok("1");
    let Ok(url) = std::env::var("OPENMA_TEST_POSTGRES_URL") else {
        assert!(
            !require,
            "OPENMA_REQUIRE_PG_MYSQL=1 requires OPENMA_TEST_POSTGRES_URL to be set"
        );
        return;
    };
    let store = SqlxPostgresMcpBondStore::connect(&url)
        .await
        .expect("connect real PostgreSQL");
    store.migrate().await.expect("idempotent postgres migrate");
    let ns = format!(
        "pg_{}",
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos()
    );
    run_mcp_bond_store_tck(&store, &ns).await;
}

#[tokio::test]
async fn mcp_store_tck_passes_on_real_sqlx_mysql() {
    let require = std::env::var("OPENMA_REQUIRE_PG_MYSQL").as_deref() == Ok("1");
    let Ok(url) = std::env::var("OPENMA_TEST_MYSQL_URL") else {
        assert!(
            !require,
            "OPENMA_REQUIRE_PG_MYSQL=1 requires OPENMA_TEST_MYSQL_URL to be set"
        );
        return;
    };
    let store = SqlxMysqlMcpBondStore::connect(&url)
        .await
        .expect("connect real MySQL");
    store.migrate().await.expect("idempotent mysql migrate");
    let ns = format!(
        "my_{}",
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos()
    );
    run_mcp_bond_store_tck(&store, &ns).await;
}

async fn exec_d1_batch_on_sqlite(
    pool: &sqlx::SqlitePool,
    batch: &[D1Statement],
) -> Result<Vec<u64>, sqlx::Error> {
    let mut tx = pool.begin().await?;
    let mut rows = Vec::with_capacity(batch.len());
    for stmt in batch {
        let upper = stmt.sql.to_uppercase();
        assert!(!upper.contains("FOR UPDATE"), "D1 SQL must not use FOR UPDATE");
        assert!(!upper.contains("FOREIGN KEY"), "D1 SQL must not use FOREIGN KEY");
        let mut q = sqlx::query(&stmt.sql);
        for param in &stmt.params {
            q = match param {
                D1Param::Null => q.bind(Option::<String>::None),
                D1Param::Int(v) => q.bind(*v),
                D1Param::Text(s) => q.bind(s),
            };
        }
        let r = q.execute(&mut *tx).await?;
        rows.push(r.rows_affected());
    }
    tx.commit().await?;
    Ok(rows)
}

#[tokio::test]
async fn mcp_d1_batch_builders_execute_atomically_with_full_parity_on_sqlite() {
    let kernel = SqlxSqliteStorage::connect("sqlite::memory:").await.unwrap();
    let pool = kernel.pool();

    // 1. Apply D1 MCP Bond DDL statements (outside 16+2 kernel)
    let ddl = build_mcp_d1_ddl_statements();
    exec_d1_batch_on_sqlite(pool, &ddl).await.unwrap();
    // Re-running DDL is idempotent
    exec_d1_batch_on_sqlite(pool, &ddl).await.unwrap();

    let key = ThreadKey::new("ws_d1_mcp", "sess_d1_mcp", "main");
    let cfg = serde_json::json!({ "type": "streamable_http", "url": "https://mcp.example.com" });

    // 2. Register pending + acquire/release lease via D1 batches
    let b_reg = build_register_server_pending_d1_batch(&key, "cloud", "docs", &cfg, 1_000);
    exec_d1_batch_on_sqlite(pool, &b_reg).await.unwrap();

    let b_acq = build_acquire_mcp_lease_d1_batch("ws_d1_mcp", "sess_d1_mcp", "cloud", 0, "cf_w1", 1_010, 30_000);
    assert_eq!(exec_d1_batch_on_sqlite(pool, &b_acq).await.unwrap(), vec![1]);
    // Stale generation 0 CAS returns 0 rows affected!
    assert_eq!(exec_d1_batch_on_sqlite(pool, &b_acq).await.unwrap(), vec![0]);

    let b_bump = build_bump_call_demand_d1_batch("ws_d1_mcp", "sess_d1_mcp", "cloud", 1_020);
    exec_d1_batch_on_sqlite(pool, &b_bump).await.unwrap();
    let b_rel = build_release_mcp_lease_d1_batch("ws_d1_mcp", "sess_d1_mcp", "cloud", 1, "cf_w1", 1, 1_030);
    exec_d1_batch_on_sqlite(pool, &b_rel).await.unwrap();

    // 3. Complete discovery ready atomically (writes mcp_tool_schemas + thread_mcp_states)
    let b_ready = build_complete_discovery_ready_d1_batch(
        &key,
        "docs",
        1,
        "sha_d1_v1",
        "[{\"name\":\"d1_tool\"}]",
        1,
        1_100,
    );
    let r_ready = exec_d1_batch_on_sqlite(pool, &b_ready).await.unwrap();
    assert_eq!(r_ready[1], 1);

    // 4. Compaction window advancement -> clears frozen hash + bumps window_generation = 2
    let b_compact = build_advance_compaction_window_d1_batch(&key, "cloud", 2_000);
    exec_d1_batch_on_sqlite(pool, &b_compact).await.unwrap();

    // 5. Auth failure -> zero cooldown + fail-closed
    let b_fail = build_fail_discovery_d1_batch(&key, "docs", 2, true, Some(99_999), "401", "expired", 2_100);
    assert_eq!(exec_d1_batch_on_sqlite(pool, &b_fail).await.unwrap(), vec![1]);

    // 6. Vault credential invalidation -> clears schema & bumps request_seq = 3
    let b_inv = build_invalidate_credentials_d1_batch("ws_d1_mcp", "sess_d1_mcp", "cloud", "docs", 3_000);
    exec_d1_batch_on_sqlite(pool, &b_inv).await.unwrap();

    // Verify final state through `SqlxSqliteMcpBondStore` reader (proving exact table/schema parity!)
    let reader = SqlxSqliteMcpBondStore::from_pool(pool.clone()).await.unwrap();
    let states = reader.list_thread_mcp_states(&key).await.unwrap();
    assert_eq!(states.len(), 1);
    assert_eq!(states[0].window_generation, 2);
    assert_eq!(states[0].request_seq, 3);
    assert_eq!(states[0].status, McpDiscoveryState::Pending);
    assert_eq!(states[0].frozen_schema_sha256, None);
    let schema = reader
        .get_tool_schema("ws_d1_mcp", "sha_d1_v1")
        .await
        .unwrap()
        .expect("D1 batch must have persisted mcp_tool_schemas");
    assert_eq!(schema.tool_count, 1);
}
