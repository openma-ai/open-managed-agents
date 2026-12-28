//! End-to-End Verification of:
//! 1. True Critical-Path `u64` Scoreboard DAG Concurrency (read parallelism + read->edit overlap)
//! 2. Live SSE-Streaming `SpeculativePrefetch` 0ms Hit, Mid-Stream Disconnect Zero-Pollution, and Epoch Invalidation
//! 3. `McpBondWorker` `readOnlyHint` Concurrent Execution + Mutating Serialization + Micro-Batch Close (`open_calls_count -= k`)

use std::collections::BTreeMap;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::{Duration, Instant};

use async_trait::async_trait;
use openma_bond_mcp::{
    McpBondStore, McpBondWorker, McpCallOutcome, McpListOutcome, McpToolDefinition, McpTransport,
    McpWorkerConfig, SqlxSqliteMcpBondStore,
};
use openma_core::bonds::ModelDescriptor;
use openma_core::pomdp::{
    Action, ActionEffectClass, Belief, Observation, Proposal, SpeculativePrefetchKey,
    ToolHintProfile,
};
use openma_core::protocol::{AgentRecord, SessionRecord};
use openma_host::controller::{ControllerConfig, EpisodeController};
use openma_host::doorbell::SessionDoorbell;
use openma_host::model_port::{ModelDelta, ModelPort, ModelTurnOutput};
use openma_host::ports::{EnvironmentBondFactory, EnvironmentSession};
use openma_storage::memory::InMemoryStorage;
use openma_storage::prefetch::{
    DEFAULT_PREFETCH_TTL_MS, InMemoryPrefetchStore, PrefetchLookup, PrefetchStagingPort,
};
use openma_storage::{NewEventInput, StoragePort, ThreadKey};
use tokio::sync::Notify;

// ---------------------------------------------------------------------------
// 1. Mock Timing-Tracked Environment Session proving true critical-path DAG overlap
// ---------------------------------------------------------------------------

struct TimedEnvSession {
    call_counts: Arc<std::sync::Mutex<BTreeMap<String, usize>>>,
    start_times_ms: Arc<std::sync::Mutex<BTreeMap<String, u128>>>,
    end_times_ms: Arc<std::sync::Mutex<BTreeMap<String, u128>>>,
    t0: Instant,
}

#[async_trait]
impl EnvironmentSession for TimedEnvSession {
    fn root_display(&self) -> String {
        "/virtual/timed".to_string()
    }

    fn lease_epoch(&self) -> u64 {
        1
    }

    fn lease_state_label(&self) -> String {
        "Active".to_string()
    }

    async fn step_async(&self, action: &Action, _default_timeout: Duration) -> Observation {
        let key = format!("{}:{}", action.kind, action.params);
        {
            let mut m = self.call_counts.lock().unwrap();
            *m.entry(key).or_insert(0) += 1;
        }
        let start = self.t0.elapsed().as_millis();
        self.start_times_ms
            .lock()
            .unwrap()
            .insert(action.id.clone(), start);

        let delay_ms = action
            .params
            .get("delay_ms")
            .and_then(|v| v.as_u64())
            .unwrap_or(15);
        tokio::time::sleep(Duration::from_millis(delay_ms)).await;

        let end = self.t0.elapsed().as_millis();
        self.end_times_ms
            .lock()
            .unwrap()
            .insert(action.id.clone(), end);

        Observation::Deterministic {
            action_id: action.id.clone(),
            payload: serde_json::json!({ "ok": true, "id": action.id, "kind": action.kind }),
            cost_picodollars: 0,
        }
    }

    fn release_and_tombstone(&self) -> Result<(), String> {
        Ok(())
    }
}

struct TimedEnvFactory {
    call_counts: Arc<std::sync::Mutex<BTreeMap<String, usize>>>,
    start_times_ms: Arc<std::sync::Mutex<BTreeMap<String, u128>>>,
    end_times_ms: Arc<std::sync::Mutex<BTreeMap<String, u128>>>,
    t0: Instant,
}

impl EnvironmentBondFactory for TimedEnvFactory {
    fn provision_and_claim(
        &self,
        _session_id: &str,
        _thread_id: &str,
    ) -> Result<Arc<dyn EnvironmentSession>, String> {
        Ok(Arc::new(TimedEnvSession {
            call_counts: Arc::clone(&self.call_counts),
            start_times_ms: Arc::clone(&self.start_times_ms),
            end_times_ms: Arc::clone(&self.end_times_ms),
            t0: self.t0,
        }))
    }
}

struct BundleModelPort {
    actions: Vec<Action>,
    stream_emit_first_prefetch_delay_ms: Option<u64>,
    fail_mid_stream: bool,
}

#[async_trait]
impl ModelPort for BundleModelPort {
    async fn select_next(
        &self,
        _descriptor: &ModelDescriptor,
        _belief: &Belief,
        step_index: usize,
    ) -> Result<ModelTurnOutput, String> {
        let proposal = if step_index == 0 {
            Proposal::InvokeBundle(self.actions.clone())
        } else {
            Proposal::Terminate {
                output: serde_json::json!({ "text": "done" }),
            }
        };
        Ok(ModelTurnOutput {
            proposal,
            input_tokens: 50,
            output_tokens: 20,
            cache_read_input_tokens: 0,
            cache_creation_input_tokens: 0,
        })
    }

    async fn select_next_streaming(
        &self,
        descriptor: &ModelDescriptor,
        belief: &Belief,
        step_index: usize,
        on_delta: &mut (dyn FnMut(ModelDelta) + Send),
    ) -> Result<ModelTurnOutput, String> {
        if step_index == 0
            && let Some(stream_delay) = self.stream_emit_first_prefetch_delay_ms
        {
            if let Some(first) = self.actions.first() {
                on_delta(ModelDelta::ToolCallReady(first.clone()));
            }
            tokio::time::sleep(Duration::from_millis(stream_delay)).await;
            if self.fail_mid_stream {
                return Err("simulated SSE mid-stream TCP reset".to_string());
            }
        }
        self.select_next(descriptor, belief, step_index).await
    }
}

async fn setup_session(storage: &Arc<InMemoryStorage>, session_id: &str) -> ThreadKey {
    storage
        .create_agent(AgentRecord {
            workspace_id: "ws_1".into(),
            agent_id: "agt_1".into(),
            name: "test".into(),
            version: 1,
            provider: "local-demo".into(),
            model: "local-demo".into(),
            harness: "default".into(),
            spec: serde_json::json!({}),
            archived_at_ms: None,
            created_at_ms: 1_000,
            updated_at_ms: 1_000,
        })
        .await
        .unwrap();
    storage
        .create_session(SessionRecord {
            workspace_id: "ws_1".into(),
            session_id: session_id.into(),
            agent_id: "agt_1".into(),
            agent_version: 1,
            config: serde_json::json!({}),
            status: "active".into(),
            created_at_ms: 1_000,
            updated_at_ms: 1_000,
        })
        .await
        .unwrap();
    let key = ThreadKey::new("ws_1", session_id, "main");
    storage.ensure_thread(&key, 1_000).await.unwrap();
    storage
        .append_user_events(
            &key,
            0,
            &[NewEventInput {
                event_id: "ev_u1".into(),
                event_type: "user.message".into(),
                dedupe_key: Some("u1".into()),
                payload: serde_json::json!({ "text": "run bundle" }),
                is_user_input: true,
                created_at_ms: 1_001,
            }],
            1_001,
        )
        .await
        .unwrap();
    key
}

#[tokio::test]
async fn scoreboard_dag_executes_critical_path_concurrently_and_preserves_canonical_order() {
    let storage = Arc::new(InMemoryStorage::new());
    let key = setup_session(&storage, "sess_dag").await;
    let t0 = Instant::now();

    let call_counts = Arc::new(std::sync::Mutex::new(BTreeMap::new()));
    let start_times_ms = Arc::new(std::sync::Mutex::new(BTreeMap::new()));
    let end_times_ms = Arc::new(std::sync::Mutex::new(BTreeMap::new()));

    // Bundle:
    //  c0: Read(a.rs, 20ms)
    //  c1: Read(b.rs, 160ms)   <-- slow unrelated read
    //  c2: Read(c.rs, 160ms)   <-- slow unrelated read
    //  c3: Edit(a.rs, 20ms)    <-- depends ONLY on c0 (Read(a.rs)), MUST overlap with c1 & c2!
    //  c4: Edit(d.rs, 20ms)    <-- disjoint from everything, runs immediately!
    // Serial would take 380ms; Scoreboard DAG critical path is ~160ms!
    let actions = vec![
        Action {
            id: "c0_read_a".into(),
            kind: "read_file".into(),
            effect_class: ActionEffectClass::Epistemic,
            estimated_cost_picodollars: 10,
            params: serde_json::json!({ "path": "a.rs", "delay_ms": 20 }),
        },
        Action {
            id: "c1_read_b".into(),
            kind: "read_file".into(),
            effect_class: ActionEffectClass::Epistemic,
            estimated_cost_picodollars: 10,
            params: serde_json::json!({ "path": "b.rs", "delay_ms": 160 }),
        },
        Action {
            id: "c2_read_c".into(),
            kind: "read_file".into(),
            effect_class: ActionEffectClass::Epistemic,
            estimated_cost_picodollars: 10,
            params: serde_json::json!({ "path": "c.rs", "delay_ms": 160 }),
        },
        Action {
            id: "c3_edit_a".into(),
            kind: "edit_file".into(),
            effect_class: ActionEffectClass::Pragmatic,
            estimated_cost_picodollars: 10,
            params: serde_json::json!({ "path": "a.rs", "delay_ms": 20 }),
        },
        Action {
            id: "c4_edit_d".into(),
            kind: "edit_file".into(),
            effect_class: ActionEffectClass::Pragmatic,
            estimated_cost_picodollars: 10,
            params: serde_json::json!({ "path": "d.rs", "delay_ms": 20 }),
        },
    ];

    let controller = Arc::new(EpisodeController::new(
        storage.clone(),
        Arc::new(SessionDoorbell::new()),
        Arc::new(Notify::new()),
        Arc::new(BundleModelPort {
            actions,
            stream_emit_first_prefetch_delay_ms: None,
            fail_mid_stream: false,
        }),
        Arc::new(TimedEnvFactory {
            call_counts: Arc::clone(&call_counts),
            start_times_ms: Arc::clone(&start_times_ms),
            end_times_ms: Arc::clone(&end_times_ms),
            t0,
        }),
        ControllerConfig {
            enable_speculative_prefetch: false,
            ..ControllerConfig::default()
        },
    ));

    let started = Instant::now();
    assert_eq!(controller.tick_once().await, 1);

    // Wait for settlement
    for _ in 0..80 {
        let head = storage.read_head(&key).await.unwrap();
        if head.phase == "idle" && head.settled_seq > 1 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    let elapsed = started.elapsed();
    assert!(
        elapsed < Duration::from_millis(320),
        "expected Scoreboard DAG parallelism (<320ms vs 380ms serial), took {:?}",
        elapsed
    );

    // Critical-path proof: Edit(a) started AFTER Read(a) ended, AND finished BEFORE slow Read(b) ended!
    let starts = start_times_ms.lock().unwrap().clone();
    let ends = end_times_ms.lock().unwrap().clone();
    assert!(
        starts["c3_edit_a"] >= ends["c0_read_a"],
        "RAW dependency violated: edit_a started at {} before read_a ended at {}",
        starts["c3_edit_a"],
        ends["c0_read_a"]
    );
    assert!(
        ends["c3_edit_a"] < ends["c1_read_b"],
        "Critical-path overlap failed: edit_a ended at {} vs slow read_b at {}",
        ends["c3_edit_a"],
        ends["c1_read_b"]
    );

    // Canonical call_id order preserved in Canonical EventLog!
    let events = storage.list_thread_events(&key, 0).await.unwrap();
    let result_ids: Vec<&str> = events
        .iter()
        .filter(|e| e.event_type == "agent.tool_result")
        .filter_map(|e| e.payload.get("call_id").and_then(|v| v.as_str()))
        .collect();
    assert_eq!(
        result_ids,
        vec![
            "c0_read_a",
            "c1_read_b",
            "c2_read_c",
            "c3_edit_a",
            "c4_edit_d"
        ]
    );
}

#[tokio::test]
async fn streaming_speculative_prefetch_hits_zero_duplicate_and_aborts_cleanly_on_disconnect() {
    // Part A: Live SSE SpeculativePrefetch finishes during streaming -> canonical execution hits cache ONCE!
    let storage = Arc::new(InMemoryStorage::new());
    let key = setup_session(&storage, "sess_pf_hit").await;
    let call_counts = Arc::new(std::sync::Mutex::new(BTreeMap::new()));
    let prefetch = Arc::new(InMemoryPrefetchStore::new());

    let read_a = Action {
        id: "pf_r1".into(),
        kind: "read_file".into(),
        effect_class: ActionEffectClass::Epistemic,
        estimated_cost_picodollars: 10,
        params: serde_json::json!({ "path": "prefetched.rs", "delay_ms": 20 }),
    };
    let read_b = Action {
        id: "pf_r2".into(),
        kind: "read_file".into(),
        effect_class: ActionEffectClass::Epistemic,
        estimated_cost_picodollars: 10,
        params: serde_json::json!({ "path": "second.rs", "delay_ms": 20 }),
    };

    let controller = Arc::new(
        EpisodeController::new(
            storage.clone(),
            Arc::new(SessionDoorbell::new()),
            Arc::new(Notify::new()),
            Arc::new(BundleModelPort {
                actions: vec![read_a.clone(), read_b],
                stream_emit_first_prefetch_delay_ms: Some(80),
                fail_mid_stream: false,
            }),
            Arc::new(TimedEnvFactory {
                call_counts: Arc::clone(&call_counts),
                start_times_ms: Arc::new(std::sync::Mutex::new(BTreeMap::new())),
                end_times_ms: Arc::new(std::sync::Mutex::new(BTreeMap::new())),
                t0: Instant::now(),
            }),
            ControllerConfig::default(),
        )
        .with_prefetch_store(prefetch.clone()),
    );

    assert_eq!(controller.tick_once().await, 1);
    for _ in 0..80 {
        let head = storage.read_head(&key).await.unwrap();
        if head.phase == "idle" && head.settled_seq > 1 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }

    // `prefetched.rs` was executed EXACTLY ONCE (during SSE streaming) and served from cache on commit!
    let k = format!("{}:{}", read_a.kind, read_a.params);
    assert_eq!(
        call_counts.lock().unwrap().get(&k).copied(),
        Some(1),
        "prefetched read must execute once and hit cache on canonical commit"
    );

    // Epoch bump invalidates prior-epoch cache entry (`INV-S9`)
    let pf_key = SpeculativePrefetchKey::new("ws_1", "sess_pf_hit", 1, "env", "read_file", &read_a.params);
    assert!(matches!(
        prefetch.lookup(&pf_key, i64::MAX / 2).await,
        PrefetchLookup::Miss
    ));
    let _ = prefetch
        .try_claim_pending(&pf_key, "att_check", 100, DEFAULT_PREFETCH_TTL_MS)
        .await;
    let next_epoch = prefetch.bump_write_epoch("ws_1", "sess_pf_hit").await;
    assert_eq!(next_epoch, 2);
    assert_eq!(prefetch.lookup(&pf_key, 101).await, PrefetchLookup::Miss);

    // Part B: Mid-stream disconnect leaves ZERO `agent.tool_use` / `agent.tool_result` in Canonical EventLog!
    let storage2 = Arc::new(InMemoryStorage::new());
    let key2 = setup_session(&storage2, "sess_pf_abort").await;
    let controller2 = Arc::new(EpisodeController::new(
        storage2.clone(),
        Arc::new(SessionDoorbell::new()),
        Arc::new(Notify::new()),
        Arc::new(BundleModelPort {
            actions: vec![read_a],
            stream_emit_first_prefetch_delay_ms: Some(40),
            fail_mid_stream: true,
        }),
        Arc::new(TimedEnvFactory {
            call_counts: Arc::new(std::sync::Mutex::new(BTreeMap::new())),
            start_times_ms: Arc::new(std::sync::Mutex::new(BTreeMap::new())),
            end_times_ms: Arc::new(std::sync::Mutex::new(BTreeMap::new())),
            t0: Instant::now(),
        }),
        ControllerConfig::default(),
    ));
    assert_eq!(controller2.tick_once().await, 1);
    for _ in 0..80 {
        let head = storage2.read_head(&key2).await.unwrap();
        if head.phase == "idle" && head.settled_seq > 1 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    let evs2 = storage2.list_thread_events(&key2, 0).await.unwrap();
    assert!(
        !evs2
            .iter()
            .any(|e| e.event_type == "agent.tool_use" || e.event_type == "agent.tool_result"),
        "mid-stream disconnect must leave ZERO dirty tool events in Canonical EventLog"
    );
}

// ---------------------------------------------------------------------------
// 3. McpBondWorker concurrent `readOnlyHint` execution + mutating serialization + micro-batch close
// ---------------------------------------------------------------------------

struct TimedMcpTransport {
    in_flight_ro: AtomicUsize,
    max_ro: AtomicUsize,
    in_flight_mut: AtomicUsize,
    max_mut: AtomicUsize,
}

#[async_trait]
impl McpTransport for TimedMcpTransport {
    async fn list_tools(
        &self,
        _server_name: &str,
        _transport_config: &serde_json::Value,
    ) -> McpListOutcome {
        McpListOutcome::Ok(vec![
            McpToolDefinition {
                name: "ro_query".into(),
                description: "Read-only query".into(),
                input_schema: serde_json::json!({ "type": "object" }),
                read_only: true,
                annotations: Some(ToolHintProfile {
                    read_only_hint: Some(true),
                    destructive_hint: Some(false),
                    idempotent_hint: Some(true),
                    open_world_hint: Some(false),
                }),
            },
            McpToolDefinition {
                name: "mut_write".into(),
                description: "Mutating write".into(),
                input_schema: serde_json::json!({ "type": "object" }),
                read_only: false,
                annotations: Some(ToolHintProfile {
                    read_only_hint: Some(false),
                    destructive_hint: Some(true),
                    idempotent_hint: Some(false),
                    open_world_hint: Some(true),
                }),
            },
        ])
    }

    async fn call_tool(
        &self,
        _server_name: &str,
        _transport_config: &serde_json::Value,
        tool_name: &str,
        arguments: &serde_json::Value,
    ) -> McpCallOutcome {
        if tool_name == "ro_query" {
            let cur = self.in_flight_ro.fetch_add(1, Ordering::SeqCst) + 1;
            self.max_ro.fetch_max(cur, Ordering::SeqCst);
            tokio::time::sleep(Duration::from_millis(80)).await;
            self.in_flight_ro.fetch_sub(1, Ordering::SeqCst);
        } else {
            let cur = self.in_flight_mut.fetch_add(1, Ordering::SeqCst) + 1;
            self.max_mut.fetch_max(cur, Ordering::SeqCst);
            tokio::time::sleep(Duration::from_millis(40)).await;
            self.in_flight_mut.fetch_sub(1, Ordering::SeqCst);
        }
        McpCallOutcome::Ok {
            output: serde_json::json!({ "tool": tool_name, "args": arguments }),
        }
    }
}

#[tokio::test]
async fn mcp_worker_respects_readonly_hint_parallelism_serializes_mutations_and_closes_barrier() {
    let storage = Arc::new(InMemoryStorage::new());
    let mcp_store = Arc::new(
        SqlxSqliteMcpBondStore::connect("sqlite::memory:")
            .await
            .expect("sqlite mcp store"),
    );
    let transport = Arc::new(TimedMcpTransport {
        in_flight_ro: AtomicUsize::new(0),
        max_ro: AtomicUsize::new(0),
        in_flight_mut: AtomicUsize::new(0),
        max_mut: AtomicUsize::new(0),
    });

    let key = ThreadKey::new("ws_mcp", "sess_mcp_par", "main");
    storage.ensure_thread(&key, 1_000).await.unwrap();
    mcp_store
        .register_server_pending(&key, "cloud", "srv", &serde_json::json!({}), 1_000)
        .await
        .unwrap();

    // Park thread with 5 open MCP calls: 3 readOnlyHint=true + 2 readOnlyHint=false
    let lease = storage
        .acquire_lease(&key, 0, "controller_1", 1_000, 30_000)
        .await
        .unwrap();
    let call_evs = vec![
        NewEventInput {
            event_id: "e_ro_1".into(),
            event_type: "agent.mcp_tool_use".into(),
            dedupe_key: None,
            payload: serde_json::json!({
                "call_id": "ro1", "server_name": "srv", "tool_name": "ro_query", "arguments": {"i": 1}
            }),
            is_user_input: false,
            created_at_ms: 1_001,
        },
        NewEventInput {
            event_id: "e_ro_2".into(),
            event_type: "agent.mcp_tool_use".into(),
            dedupe_key: None,
            payload: serde_json::json!({
                "call_id": "ro2", "server_name": "srv", "tool_name": "ro_query", "arguments": {"i": 2}
            }),
            is_user_input: false,
            created_at_ms: 1_001,
        },
        NewEventInput {
            event_id: "e_ro_3".into(),
            event_type: "agent.mcp_tool_use".into(),
            dedupe_key: None,
            payload: serde_json::json!({
                "call_id": "ro3", "server_name": "srv", "tool_name": "ro_query", "arguments": {"i": 3}
            }),
            is_user_input: false,
            created_at_ms: 1_001,
        },
        NewEventInput {
            event_id: "e_mut_1".into(),
            event_type: "agent.mcp_tool_use".into(),
            dedupe_key: None,
            payload: serde_json::json!({
                "call_id": "mut1", "server_name": "srv", "tool_name": "mut_write", "arguments": {"i": 1}
            }),
            is_user_input: false,
            created_at_ms: 1_001,
        },
        NewEventInput {
            event_id: "e_mut_2".into(),
            event_type: "agent.mcp_tool_use".into(),
            dedupe_key: None,
            payload: serde_json::json!({
                "call_id": "mut2", "server_name": "srv", "tool_name": "mut_write", "arguments": {"i": 2}
            }),
            is_user_input: false,
            created_at_ms: 1_001,
        },
    ];
    let (h2, _) = storage
        .commit_runner_events(
            &key,
            "controller_1",
            lease.epoch,
            &call_evs,
            &openma_storage::ThreadHeadPatch {
                expected_applied_seq: 0,
                next_settled_seq: None,
                next_calls_settled_seq: None,
                next_consumed_input_seq: Some(0),
                next_phase: "waiting_tools".into(),
                next_ready_kind: "none".into(),
                next_wake_at_ms: None,
                next_open_calls_count: 5,
                next_active_turn_id: Some("t1".into()),
                now_ms: 1_002,
            },
        )
        .await
        .unwrap();
    storage
        .park_thread_for_calls(&key, "controller_1", lease.epoch, h2.applied_seq, 0, 5, 1_003)
        .await
        .unwrap();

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

    let t0 = Instant::now();
    assert_eq!(worker.tick_once().await, 1);
    let elapsed = t0.elapsed();

    // 3×80ms readOnly calls ran concurrently (max_ro >= 3!), while 2×40ms mutating calls serialized (max_mut == 1)!
    assert_eq!(
        transport.max_ro.load(Ordering::SeqCst),
        3,
        "expected all 3 readOnlyHint MCP calls to run concurrently"
    );
    assert_eq!(
        transport.max_mut.load(Ordering::SeqCst),
        1,
        "mutating MCP calls to the same server must strictly serialize"
    );
    // Serial would be 3*80 + 2*40 = 320ms; parallel read + serial write finishes ~160ms!
    assert!(
        elapsed < Duration::from_millis(260),
        "expected concurrent MCP speedup (<260ms vs 320ms serial), took {:?}",
        elapsed
    );

    // Worker coalesced write-back closed the 5-call barrier (`open_calls_count == 0`, phase == idle, ready == immediate)!
    let final_head = storage.read_head(&key).await.unwrap();
    assert_eq!(final_head.open_calls_count, 0);
    assert_eq!(final_head.phase, "idle");
    assert_eq!(final_head.ready_kind, "immediate");
}
