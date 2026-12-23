//! Universal WebAssembly Core-MVP ABI wrapper over `openma-core`.
//!
//! Keeps `crates/openma-core` 100% `#![forbid(unsafe_code)]` while exposing a single
//! JSON-over-linear-memory entrypoint (`openma_alloc`, `openma_dealloc`, `openma_dispatch`)
//! callable from TypeScript (Node/Bun/Browser/Cloudflare Workers), Python (`wasmtime`),
//! and Go (`wazero`) with zero language-specific glue.

use std::alloc::{Layout, alloc, dealloc};

use openma_core::generated::{
    environment_bond_lease_v1 as ebl, mcp_bond_discovery_v1 as mcp_fsm, thread_event_log_v1 as tel,
};
use openma_core::mcp_bond::{
    McpToolDefinition, build_compact_catalog_index, render_mcp_bond_ddl, search_mcp_tools,
};
use openma_core::pomdp::{Budget, History, Priors, Proposal, ShieldLevel, reduce_stateless_step};
use openma_core::schema::{SqlDialect, render_v2_kernel_ddl};
use serde::Deserialize;

#[derive(Debug, Deserialize)]
#[serde(tag = "op", rename_all = "snake_case")]
enum WasmRequest {
    ReduceStatelessStep {
        episode_id: String,
        lease_epoch: u64,
        shield_level: ShieldLevel,
        budget: Budget,
        history: History,
        #[serde(default)]
        priors: Priors,
        proposal: Proposal,
    },
    McpToolSearch {
        servers: Vec<(String, Vec<McpToolDefinition>)>,
        query: String,
        limit: usize,
    },
    RenderDdl {
        dialect: String,
        scope: String,
    },
    RunIlvmParitySuite,
}

fn parse_dialect(raw: &str) -> Result<SqlDialect, String> {
    match raw {
        "postgres" | "pg" => Ok(SqlDialect::Postgres),
        "mysql" => Ok(SqlDialect::Mysql),
        "sqlite" => Ok(SqlDialect::Sqlite),
        "d1" => Ok(SqlDialect::D1),
        other => Err(format!("unknown dialect `{other}`")),
    }
}

/// Canonical ILVM cross-language parity scenario executed identically in Rust/WASM,
/// TypeScript, Python 3, and Go 1.27.
fn run_ilvm_parity_suite() -> serde_json::Value {
    // 1. ThreadEventLog: concurrent steering prevents sleep deadlock + anti-vacuity rejection
    let mut t = tel::Machine::new();
    let mut t_port = tel::InMemoryPort::new();
    let _ = tel::drive_with_port(&mut t, tel::Input::StartAppendUserInput, &mut t_port, 8);
    let _ = tel::drive_with_port(&mut t, tel::Input::StartAcquireLease, &mut t_port, 8);
    let _ = tel::drive_with_port(&mut t, tel::Input::StartAppendUserInput, &mut t_port, 8);
    let _ = tel::drive_with_port(&mut t, tel::Input::StartSettleTurn, &mut t_port, 8);

    let mut broken_t = tel::ThreadEventLog::initial();
    broken_t.applied_seq = 2;
    broken_t.last_input_seq = 2;
    broken_t.consumed_input_seq = 1;
    broken_t.phase = tel::ThreadPhase::Idle;
    broken_t.lease = tel::LeaseState::Free;
    broken_t.ready_kind = tel::ReadyKind::NotReady;
    let tel_rejected = tel::check_state_invariants(&broken_t)
        .err()
        .map(|(id, _)| id)
        .unwrap_or("");

    // 2. EnvironmentBondLease: provision -> claim -> drift zero-grace revoke -> tombstone absorbing
    let mut e = ebl::Machine::new();
    let mut e_port = ebl::InMemoryPort::new();
    let _ = ebl::drive_with_port(&mut e, ebl::Input::StartBeginProvision, &mut e_port, 8);
    let _ = ebl::drive_with_port(&mut e, ebl::Input::StartClaimLease, &mut e_port, 8);
    let _ = e.step(ebl::Input::StartDriftOrExpireLease);
    let token_after_drift = format!("{:?}", e.state.token_state);
    let _ = ebl::drive_with_port(&mut e, ebl::Input::StartTombstone, &mut e_port, 8);
    let resurrect_blocked = e.step(ebl::Input::StartClaimLease).is_err();

    // 3. McpBondDiscovery: warmup -> lease -> tools/list -> Ambiguous tools/call (non-replay) -> reconcile
    let mut m = mcp_fsm::Machine::new();
    let mut m_ok = mcp_fsm::InMemoryPort::new();
    let _ = mcp_fsm::drive_with_port(&mut m, mcp_fsm::Input::StartEnqueueWarmup, &mut m_ok, 8);
    let _ = mcp_fsm::drive_with_port(&mut m, mcp_fsm::Input::StartAcquireMcpLease, &mut m_ok, 8);
    let _ = mcp_fsm::drive_with_port(&mut m, mcp_fsm::Input::StartRunToolsList, &mut m_ok, 8);
    let mut m_amb = mcp_fsm::InMemoryPort::with_outcomes(vec![mcp_fsm::EffectOutcome::Ambiguous]);
    let _ = mcp_fsm::drive_with_port(&mut m, mcp_fsm::Input::StartExecuteToolsCall, &mut m_amb, 8);
    let blind_replay_blocked = m.step(mcp_fsm::Input::StartExecuteToolsCall).is_err();
    let _ = mcp_fsm::drive_with_port(
        &mut m,
        mcp_fsm::Input::StartReconcileAmbiguousCall,
        &mut m_ok,
        8,
    );

    let mut broken_m = mcp_fsm::McpBondDiscovery::initial();
    broken_m.initialized_rank = 1;
    broken_m.pending_demand = 1;
    broken_m.handled_demand = 1;
    broken_m.request_seq = 1;
    broken_m.active_request_seq = 1;
    broken_m.discovery = mcp_fsm::DiscoveryStatus::AuthFailed;
    broken_m.cooldown_active = true;
    let mcp_rejected = mcp_fsm::check_state_invariants(&broken_m)
        .err()
        .map(|(id, _)| id)
        .unwrap_or("");

    serde_json::json!({
        "thread_event_log": {
            "phase": format!("{:?}", t.state.phase),
            "ready_kind": format!("{:?}", t.state.ready_kind),
            "applied_seq": t.state.applied_seq,
            "last_input_seq": t.state.last_input_seq,
            "consumed_input_seq": t.state.consumed_input_seq,
            "anti_vacuity_rejected": tel_rejected,
        },
        "environment_bond_lease": {
            "instance_state": format!("{:?}", e.state.instance_state),
            "tombstoned_rank": e.state.tombstoned_rank,
            "token_after_drift": token_after_drift,
            "resurrect_blocked": resurrect_blocked,
        },
        "mcp_bond_discovery": {
            "discovery": format!("{:?}", m.state.discovery),
            "prefix_frozen": m.state.prefix_frozen,
            "call_state": format!("{:?}", m.state.call_state),
            "reconciled_calls": m.state.reconciled_calls,
            "blind_replay_blocked": blind_replay_blocked,
            "anti_vacuity_rejected": mcp_rejected,
        }
    })
}

pub fn handle_json_request(input: &str) -> String {
    let req: WasmRequest = match serde_json::from_str(input) {
        Ok(r) => r,
        Err(e) => {
            return serde_json::json!({ "ok": false, "error": format!("invalid request: {e}") })
                .to_string();
        }
    };
    let result = match req {
        WasmRequest::ReduceStatelessStep {
            episode_id,
            lease_epoch,
            shield_level,
            budget,
            history,
            priors,
            proposal,
        } => {
            let transition = reduce_stateless_step(
                episode_id,
                lease_epoch,
                shield_level,
                budget,
                &history,
                &priors,
                proposal,
            );
            serde_json::json!({ "ok": true, "result": transition })
        }
        WasmRequest::McpToolSearch {
            servers,
            query,
            limit,
        } => {
            let index = build_compact_catalog_index(&servers);
            let matches = search_mcp_tools(&servers, &query, limit);
            serde_json::json!({
                "ok": true,
                "result": { "compact_index": index, "matches": matches }
            })
        }
        WasmRequest::RenderDdl { dialect, scope } => match parse_dialect(&dialect) {
            Ok(d) => {
                let stmts = match scope.as_str() {
                    "mcp_bond" => render_mcp_bond_ddl(d),
                    _ => render_v2_kernel_ddl(d),
                };
                serde_json::json!({ "ok": true, "result": { "statements": stmts } })
            }
            Err(err) => serde_json::json!({ "ok": false, "error": err }),
        },
        WasmRequest::RunIlvmParitySuite => {
            serde_json::json!({ "ok": true, "result": run_ilvm_parity_suite() })
        }
    };
    result.to_string()
}

/// Allocates `len` bytes in linear memory for host-to-WASM UTF-8 JSON writes.
#[unsafe(no_mangle)]
pub extern "C" fn openma_alloc(len: usize) -> *mut u8 {
    let layout = match Layout::from_size_align(len.max(1), 1) {
        Ok(l) => l,
        Err(_) => return std::ptr::null_mut(),
    };
    unsafe { alloc(layout) }
}

/// Frees a buffer previously allocated by `openma_alloc` or returned by `openma_dispatch`.
#[unsafe(no_mangle)]
pub extern "C" fn openma_dealloc(ptr: *mut u8, len: usize) {
    if ptr.is_null() {
        return;
    }
    if let Ok(layout) = Layout::from_size_align(len.max(1), 1) {
        unsafe { dealloc(ptr, layout) };
    }
}

/// Dispatches a UTF-8 JSON request at `(ptr, len)` and returns a packed `u64`:
/// high 32 bits = response pointer, low 32 bits = response byte length.
#[unsafe(no_mangle)]
pub extern "C" fn openma_dispatch(ptr: *const u8, len: usize) -> u64 {
    let slice = unsafe { std::slice::from_raw_parts(ptr, len) };
    let input = std::str::from_utf8(slice).unwrap_or("");
    let resp = handle_json_request(input);
    let bytes = resp.as_bytes();
    let out_ptr = openma_alloc(bytes.len());
    if out_ptr.is_null() {
        return 0;
    }
    unsafe {
        std::ptr::copy_nonoverlapping(bytes.as_ptr(), out_ptr, bytes.len());
    }
    ((out_ptr as u32 as u64) << 32) | (bytes.len() as u32 as u64)
}
