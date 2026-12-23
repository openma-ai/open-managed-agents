//! Universal WebAssembly Core-MVP ABI wrapper over the pure Ring 1 `openma-core` kernel.
//!
//! Keeps `crates/openma-core` 100% `#![forbid(unsafe_code)]` and strictly free of outer Bond
//! private tables, while exposing a single JSON-over-linear-memory entrypoint
//! (`openma_alloc`, `openma_dealloc`, `openma_dispatch`) callable from TypeScript
//! (Node/Bun/Browser/Cloudflare Workers), Python (`wasmtime`), and Go (`wazero`).

use std::alloc::{Layout, alloc, dealloc};

use openma_core::generated::thread_event_log_v1 as tel;
use openma_core::pomdp::{Budget, History, Priors, Proposal, ShieldLevel, reduce_stateless_step};
use openma_core::protocol::SessionWatermarkVector;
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
    RenderKernelDdl {
        dialect: String,
    },
    AdvanceWatermark {
        watermarks: SessionWatermarkVector,
        thread_id: String,
        seq: u64,
    },
    RunKernelIlvmParitySuite,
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

/// Canonical Ring 1 `thread_event_log` ILVM cross-language parity scenario executed
/// identically in Rust/WASM, TypeScript, Python 3, and Go 1.27.
fn run_kernel_ilvm_parity_suite() -> serde_json::Value {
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

    serde_json::json!({
        "phase": format!("{:?}", t.state.phase),
        "ready_kind": format!("{:?}", t.state.ready_kind),
        "applied_seq": t.state.applied_seq,
        "last_input_seq": t.state.last_input_seq,
        "consumed_input_seq": t.state.consumed_input_seq,
        "anti_vacuity_rejected": tel_rejected,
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
        WasmRequest::RenderKernelDdl { dialect } => match parse_dialect(&dialect) {
            Ok(d) => {
                let stmts = render_v2_kernel_ddl(d);
                serde_json::json!({ "ok": true, "result": { "statements": stmts } })
            }
            Err(err) => serde_json::json!({ "ok": false, "error": err }),
        },
        WasmRequest::AdvanceWatermark {
            mut watermarks,
            thread_id,
            seq,
        } => match watermarks.advance(&thread_id, seq) {
            Ok(()) => serde_json::json!({ "ok": true, "result": watermarks }),
            Err(err) => serde_json::json!({ "ok": false, "error": err }),
        },
        WasmRequest::RunKernelIlvmParitySuite => {
            serde_json::json!({ "ok": true, "result": run_kernel_ilvm_parity_suite() })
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
