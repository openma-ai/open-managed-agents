//! Rust Native Local Environment Bond (`local` provider).
//!
//! Enforces:
//! - Online ILVM Runtime Verification (`environment_bond_lease_v1::Machine`, `FailFast`)
//!   across `Provision -> ClaimLease -> Exec/Read/Write -> ReleaseLease -> Tombstone`
//! - Strict sandbox root confinement (rejects absolute paths and `..` traversal escapes)
//! - Non-blocking `tokio::process::Command` with `kill_on_drop(true)` and hard timeout
//!   yielding fail-closed `Observation::Ambiguous` on timeout or unexpected I/O failure

#![forbid(unsafe_code)]

pub mod generated;
pub mod speculative_hs;

use std::path::{Component, Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::Mutex;
use std::time::Duration;

use openma_core::pomdp::{Action, ActionEffectClass, Environment, Observation};

use crate::generated::environment_bond_lease_v1 as ebl;
pub use speculative_hs::{
    HsCapabilities, SpeculativeBatchReport, SpeculativeHsMode, SpeculativeTrace,
    execute_bash_batch_speculative,
};

const MAX_OUTPUT_CHARS: usize = 4096;

pub struct LocalEnvironmentBond {
    root: PathBuf,
    lease: Mutex<(ebl::Machine, ebl::InMemoryPort)>,
}

impl LocalEnvironmentBond {
    pub fn provision_and_claim(root: PathBuf) -> Result<Self, String> {
        std::fs::create_dir_all(&root)
            .map_err(|e| format!("failed to create sandbox root {}: {e}", root.display()))?;
        let canonical = root
            .canonicalize()
            .map_err(|e| format!("failed to canonicalize {}: {e}", root.display()))?;

        let mut lease_fsm = ebl::Machine::new();
        let mut port = ebl::InMemoryPort::new();
        ebl::drive_with_port(&mut lease_fsm, ebl::Input::StartBeginProvision, &mut port, 8)
            .map_err(|e| format!("ILVM provision error: {e}"))?
            .ok_or_else(|| "ILVM provision unfinished".to_string())?
            .map_err(|e| format!("ILVM provision failed: {e}"))?;
        ebl::drive_with_port(&mut lease_fsm, ebl::Input::StartClaimLease, &mut port, 8)
            .map_err(|e| format!("ILVM claim_lease error: {e}"))?
            .ok_or_else(|| "ILVM claim_lease unfinished".to_string())?
            .map_err(|e| format!("ILVM claim_lease failed: {e}"))?;

        Ok(Self {
            root: canonical,
            lease: Mutex::new((lease_fsm, port)),
        })
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    pub fn lease_epoch(&self) -> u64 {
        self.lease
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .0
            .state
            .epoch
    }

    pub fn lease_state(&self) -> ebl::EnvironmentBondLease {
        self.lease
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .0
            .state
            .clone()
    }

    pub fn release_and_tombstone(&self) -> Result<(), String> {
        let mut guard = self.lease.lock().unwrap_or_else(|e| e.into_inner());
        let (lease_fsm, port) = &mut *guard;
        if lease_fsm.state.instance_state == ebl::InstanceState::Active {
            ebl::drive_with_port(lease_fsm, ebl::Input::StartReleaseLease, port, 8)
                .map_err(|e| format!("ILVM release error: {e}"))?;
        }
        if lease_fsm.state.instance_state != ebl::InstanceState::Tombstoned {
            ebl::drive_with_port(lease_fsm, ebl::Input::StartTombstone, port, 8)
                .map_err(|e| format!("ILVM tombstone error: {e}"))?;
        }
        Ok(())
    }

    fn resolve_confined(&self, rel: &str) -> Result<PathBuf, String> {
        let candidate = Path::new(rel);
        if candidate.is_absolute() {
            return Err(format!("absolute path `{rel}` forbidden inside sandbox"));
        }
        let mut out = self.root.clone();
        for comp in candidate.components() {
            match comp {
                Component::Normal(seg) => out.push(seg),
                Component::CurDir => {}
                Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                    return Err(format!("path escape `{rel}` forbidden inside sandbox"));
                }
            }
        }
        Ok(out)
    }

    fn check_active_token(&self) -> Result<(), String> {
        let guard = self.lease.lock().unwrap_or_else(|e| e.into_inner());
        if let Err((id, desc)) = guard.0.check_invariants() {
            return Err(format!("ILVM invariant violation {id}: {desc}"));
        }
        if guard.0.state.token_state != ebl::TokenState::Bound {
            return Err("environment lease token is not Bound".to_string());
        }
        Ok(())
    }

    fn format_cmd_output(action_id: String, out: std::process::Output) -> Observation {
        let stdout = String::from_utf8_lossy(&out.stdout);
        let stderr = String::from_utf8_lossy(&out.stderr);
        let truncated = stdout.len() > MAX_OUTPUT_CHARS || stderr.len() > MAX_OUTPUT_CHARS;
        let out_s: String = stdout.chars().take(MAX_OUTPUT_CHARS).collect();
        let err_s: String = stderr.chars().take(MAX_OUTPUT_CHARS).collect();
        Observation::Deterministic {
            action_id,
            payload: serde_json::json!({
                "exit_code": out.status.code().unwrap_or(-1),
                "stdout": out_s,
                "stderr": err_s,
                "truncated": truncated
            }),
            cost_picodollars: 0,
        }
    }

    /// Async non-blocking tool execution with hard timeout + `kill_on_drop(true)`.
    /// Takes `&self` so Scoreboard DAG ready actions execute concurrently with zero mutex lock.
    /// Never blocks the Tokio worker pool; timeouts fail-closed as `Observation::Ambiguous`.
    pub async fn step_async(&self, action: &Action, default_timeout: Duration) -> Observation {
        if let Err(reason) = self.check_active_token() {
            return Observation::Ambiguous {
                action_id: action.id.clone(),
                reason,
            };
        }

        match action.kind.as_str() {
            "list_dir" => {
                let rel = action
                    .params
                    .get("path")
                    .and_then(|v| v.as_str())
                    .unwrap_or(".");
                let dir = match self.resolve_confined(rel) {
                    Ok(p) => p,
                    Err(e) => {
                        return Observation::Deterministic {
                            action_id: action.id.clone(),
                            payload: serde_json::json!({ "error": e }),
                            cost_picodollars: 0,
                        };
                    }
                };
                match tokio::fs::read_dir(&dir).await {
                    Ok(mut rd) => {
                        let mut entries = Vec::new();
                        while let Ok(Some(entry)) = rd.next_entry().await {
                            entries.push(entry.file_name().to_string_lossy().to_string());
                        }
                        entries.sort();
                        Observation::Deterministic {
                            action_id: action.id.clone(),
                            payload: serde_json::json!({ "path": rel, "entries": entries }),
                            cost_picodollars: 0,
                        }
                    }
                    Err(e) => Observation::Deterministic {
                        action_id: action.id.clone(),
                        payload: serde_json::json!({ "error": e.to_string() }),
                        cost_picodollars: 0,
                    },
                }
            }
            "read_file" => {
                let rel = action
                    .params
                    .get("path")
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                let target = match self.resolve_confined(rel) {
                    Ok(p) => p,
                    Err(e) => {
                        return Observation::Deterministic {
                            action_id: action.id.clone(),
                            payload: serde_json::json!({ "error": e }),
                            cost_picodollars: 0,
                        };
                    }
                };
                match tokio::fs::read_to_string(&target).await {
                    Ok(content) => Observation::Deterministic {
                        action_id: action.id.clone(),
                        payload: serde_json::json!({ "path": rel, "content": content }),
                        cost_picodollars: 0,
                    },
                    Err(e) => Observation::Deterministic {
                        action_id: action.id.clone(),
                        payload: serde_json::json!({ "error": e.to_string() }),
                        cost_picodollars: 0,
                    },
                }
            }
            "write_file" => {
                let rel = action
                    .params
                    .get("path")
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                let content = action
                    .params
                    .get("content")
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                let target = match self.resolve_confined(rel) {
                    Ok(p) => p,
                    Err(e) => {
                        return Observation::Deterministic {
                            action_id: action.id.clone(),
                            payload: serde_json::json!({ "error": e }),
                            cost_picodollars: 0,
                        };
                    }
                };
                if let Some(parent) = target.parent() {
                    let _ = tokio::fs::create_dir_all(parent).await;
                }
                match tokio::fs::write(&target, content).await {
                    Ok(()) => Observation::Deterministic {
                        action_id: action.id.clone(),
                        payload: serde_json::json!({
                            "path": rel,
                            "bytes_written": content.len(),
                            "ok": true
                        }),
                        cost_picodollars: 0,
                    },
                    Err(e) => Observation::Ambiguous {
                        action_id: action.id.clone(),
                        reason: format!("write_file io error: {e}"),
                    },
                }
            }
            "edit_file" => {
                let rel = action
                    .params
                    .get("path")
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                let old_str = action
                    .params
                    .get("old_string")
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                let new_str = action
                    .params
                    .get("new_string")
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                let target = match self.resolve_confined(rel) {
                    Ok(p) => p,
                    Err(e) => {
                        return Observation::Deterministic {
                            action_id: action.id.clone(),
                            payload: serde_json::json!({ "error": e }),
                            cost_picodollars: 0,
                        };
                    }
                };
                match tokio::fs::read_to_string(&target).await {
                    Ok(content) => {
                        if !content.contains(old_str) {
                            return Observation::Deterministic {
                                action_id: action.id.clone(),
                                payload: serde_json::json!({
                                    "error": format!("old_string not found in `{rel}`")
                                }),
                                cost_picodollars: 0,
                            };
                        }
                        let updated = content.replacen(old_str, new_str, 1);
                        match tokio::fs::write(&target, &updated).await {
                            Ok(()) => Observation::Deterministic {
                                action_id: action.id.clone(),
                                payload: serde_json::json!({
                                    "path": rel,
                                    "bytes_written": updated.len(),
                                    "ok": true
                                }),
                                cost_picodollars: 0,
                            },
                            Err(e) => Observation::Ambiguous {
                                action_id: action.id.clone(),
                                reason: format!("edit_file write error: {e}"),
                            },
                        }
                    }
                    Err(e) => Observation::Deterministic {
                        action_id: action.id.clone(),
                        payload: serde_json::json!({ "error": e.to_string() }),
                        cost_picodollars: 0,
                    },
                }
            }
            "bash" => {
                let cmd = action
                    .params
                    .get("command")
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                let effective_timeout = action
                    .params
                    .get("timeout_ms")
                    .and_then(|v| v.as_u64())
                    .map(|ms| Duration::from_millis(ms.max(1)).min(default_timeout))
                    .unwrap_or(default_timeout);

                let mut command = tokio::process::Command::new("/bin/sh");
                command
                    .arg("-c")
                    .arg(cmd)
                    .current_dir(&self.root)
                    .stdout(Stdio::piped())
                    .stderr(Stdio::piped())
                    .kill_on_drop(true);
                if action.effect_class == ActionEffectClass::Epistemic {
                    // Prevent concurrent read-only `git status` / `git diff` from racing `.git/index.lock`.
                    command.env("GIT_OPTIONAL_LOCKS", "0");
                }
                let child = match command.spawn() {
                    Ok(c) => c,
                    Err(e) => {
                        return Observation::Ambiguous {
                            action_id: action.id.clone(),
                            reason: format!("bash spawn failed: {e}"),
                        };
                    }
                };

                match tokio::time::timeout(effective_timeout, child.wait_with_output()).await {
                    Ok(Ok(out)) => Self::format_cmd_output(action.id.clone(), out),
                    Ok(Err(e)) => Observation::Ambiguous {
                        action_id: action.id.clone(),
                        reason: format!("bash wait failed: {e}"),
                    },
                    Err(_) => Observation::Ambiguous {
                        action_id: action.id.clone(),
                        reason: format!(
                            "bash command timed out after {}ms",
                            effective_timeout.as_millis()
                        ),
                    },
                }
            }
            other => Observation::Deterministic {
                action_id: action.id.clone(),
                payload: serde_json::json!({ "error": format!("unknown tool `{other}`") }),
                cost_picodollars: 0,
            },
        }
    }
}

impl Environment for LocalEnvironmentBond {
    fn step(&mut self, action: &Action) -> Observation {
        if let Err(reason) = self.check_active_token() {
            return Observation::Ambiguous {
                action_id: action.id.clone(),
                reason,
            };
        }

        match action.kind.as_str() {
            "list_dir" => {
                let rel = action
                    .params
                    .get("path")
                    .and_then(|v| v.as_str())
                    .unwrap_or(".");
                let dir = match self.resolve_confined(rel) {
                    Ok(p) => p,
                    Err(e) => {
                        return Observation::Deterministic {
                            action_id: action.id.clone(),
                            payload: serde_json::json!({ "error": e }),
                            cost_picodollars: 0,
                        };
                    }
                };
                match std::fs::read_dir(&dir) {
                    Ok(rd) => {
                        let mut entries: Vec<String> = rd
                            .filter_map(|e| e.ok())
                            .map(|e| e.file_name().to_string_lossy().to_string())
                            .collect();
                        entries.sort();
                        Observation::Deterministic {
                            action_id: action.id.clone(),
                            payload: serde_json::json!({ "path": rel, "entries": entries }),
                            cost_picodollars: 0,
                        }
                    }
                    Err(e) => Observation::Deterministic {
                        action_id: action.id.clone(),
                        payload: serde_json::json!({ "error": e.to_string() }),
                        cost_picodollars: 0,
                    },
                }
            }
            "read_file" => {
                let rel = action
                    .params
                    .get("path")
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                let target = match self.resolve_confined(rel) {
                    Ok(p) => p,
                    Err(e) => {
                        return Observation::Deterministic {
                            action_id: action.id.clone(),
                            payload: serde_json::json!({ "error": e }),
                            cost_picodollars: 0,
                        };
                    }
                };
                match std::fs::read_to_string(&target) {
                    Ok(content) => Observation::Deterministic {
                        action_id: action.id.clone(),
                        payload: serde_json::json!({ "path": rel, "content": content }),
                        cost_picodollars: 0,
                    },
                    Err(e) => Observation::Deterministic {
                        action_id: action.id.clone(),
                        payload: serde_json::json!({ "error": e.to_string() }),
                        cost_picodollars: 0,
                    },
                }
            }
            "write_file" => {
                let rel = action
                    .params
                    .get("path")
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                let content = action
                    .params
                    .get("content")
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                let target = match self.resolve_confined(rel) {
                    Ok(p) => p,
                    Err(e) => {
                        return Observation::Deterministic {
                            action_id: action.id.clone(),
                            payload: serde_json::json!({ "error": e }),
                            cost_picodollars: 0,
                        };
                    }
                };
                if let Some(parent) = target.parent() {
                    let _ = std::fs::create_dir_all(parent);
                }
                match std::fs::write(&target, content) {
                    Ok(()) => Observation::Deterministic {
                        action_id: action.id.clone(),
                        payload: serde_json::json!({
                            "path": rel,
                            "bytes_written": content.len(),
                            "ok": true
                        }),
                        cost_picodollars: 0,
                    },
                    Err(e) => Observation::Ambiguous {
                        action_id: action.id.clone(),
                        reason: format!("write_file io error: {e}"),
                    },
                }
            }
            "bash" => {
                let cmd = action
                    .params
                    .get("command")
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                match Command::new("/bin/sh")
                    .arg("-c")
                    .arg(cmd)
                    .current_dir(&self.root)
                    .output()
                {
                    Ok(out) => Self::format_cmd_output(action.id.clone(), out),
                    Err(e) => Observation::Ambiguous {
                        action_id: action.id.clone(),
                        reason: format!("bash spawn failed: {e}"),
                    },
                }
            }
            other => Observation::Deterministic {
                action_id: action.id.clone(),
                payload: serde_json::json!({ "error": format!("unknown tool `{other}`") }),
                cost_picodollars: 0,
            },
        }
    }
}
