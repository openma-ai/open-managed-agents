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
    execute_bash_batch_speculative, execute_readonly_staging_command,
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

    /// Sanitizes text for PostgreSQL/SQLite/D1 EventLog persistence (Issue #776):
    /// strips literal NUL (`\0`) bytes (rejected by PostgreSQL UTF-8 TEXT / JSONB `22P05`/`22021`)
    /// and truncates strictly on Unicode scalar (`char`) boundaries so multibyte emojis are never split.
    fn sanitize_event_text(raw: &str, max_chars: Option<usize>) -> (String, bool, bool) {
        let mut had_nul = false;
        let mut out = String::with_capacity(raw.len().min(max_chars.unwrap_or(raw.len())));
        let mut count = 0usize;
        let mut truncated = false;
        for ch in raw.chars() {
            if ch == '\0' {
                had_nul = true;
                continue;
            }
            if let Some(limit) = max_chars
                && count >= limit
            {
                truncated = true;
                break;
            }
            out.push(ch);
            count += 1;
        }
        (out, truncated, had_nul)
    }

    fn format_cmd_output(action_id: String, out: std::process::Output) -> Observation {
        let stdout_raw = String::from_utf8_lossy(&out.stdout);
        let stderr_raw = String::from_utf8_lossy(&out.stderr);
        let (out_s, out_trunc, out_nul) =
            Self::sanitize_event_text(&stdout_raw, Some(MAX_OUTPUT_CHARS));
        let (err_s, err_trunc, err_nul) =
            Self::sanitize_event_text(&stderr_raw, Some(MAX_OUTPUT_CHARS));
        Observation::Deterministic {
            action_id,
            payload: serde_json::json!({
                "exit_code": out.status.code().unwrap_or(-1),
                "stdout": out_s,
                "stderr": err_s,
                "truncated": out_trunc || err_trunc,
                "nul_sanitized": out_nul || err_nul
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
                    Ok(content) => {
                        let (clean, _, _) = Self::sanitize_event_text(&content, None);
                        Observation::Deterministic {
                            action_id: action.id.clone(),
                            payload: serde_json::json!({ "path": rel, "content": clean }),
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
                    Ok(content) => {
                        let (clean, _, _) = Self::sanitize_event_text(&content, None);
                        Observation::Deterministic {
                            action_id: action.id.clone(),
                            payload: serde_json::json!({ "path": rel, "content": clean }),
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

#[cfg(test)]
mod tests {
    use super::*;
    use openma_core::pomdp::ActionEffectClass;

    #[test]
    fn issue_776_sanitizes_nul_bytes_and_truncates_on_unicode_scalar_boundary() {
        let dir = std::env::temp_dir().join(format!(
            "openma_env_local_nul_{}_{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let mut bond = LocalEnvironmentBond::provision_and_claim(dir.clone()).expect("provision");

        let obs = bond.step(&Action {
            id: "act_nul".into(),
            kind: "bash".into(),
            effect_class: ActionEffectClass::Pragmatic,
            estimated_cost_picodollars: 0,
            params: serde_json::json!({ "command": "printf 'foo\\000bar😀'" }),
        });
        match obs {
            Observation::Deterministic { payload, .. } => {
                assert_eq!(payload["stdout"].as_str(), Some("foobar😀"));
                assert_eq!(payload["nul_sanitized"].as_bool(), Some(true));
                assert!(!payload["stdout"].as_str().unwrap().contains('\0'));
            }
            other => panic!("expected deterministic obs, got {other:?}"),
        }

        let boundary_input = format!("{}😀end", "a".repeat(MAX_OUTPUT_CHARS - 1));
        let (clean, truncated, had_nul) =
            LocalEnvironmentBond::sanitize_event_text(&boundary_input, Some(MAX_OUTPUT_CHARS));
        assert!(truncated);
        assert!(!had_nul);
        assert_eq!(clean.chars().count(), MAX_OUTPUT_CHARS);
        assert!(clean.ends_with('😀'));

        let _ = bond.release_and_tombstone();
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn readonly_staging_verify_command_never_mutates_primary_workspace() {
        let dir = std::env::temp_dir().join(format!(
            "openma_grader_cow_test_{}_{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let bond = LocalEnvironmentBond::provision_and_claim(dir.clone()).expect("provision");
        std::fs::write(bond.root().join("keep.txt"), "original-truth").unwrap();

        let obs = execute_readonly_staging_command(
            bond.root(),
            &Action {
                id: "verify_1".into(),
                kind: "verify_command".into(),
                effect_class: ActionEffectClass::Epistemic,
                estimated_cost_picodollars: 0,
                params: serde_json::json!({
                    "command": "cat keep.txt && echo hacked > keep.txt && echo junk > new_junk.txt"
                }),
            },
            Duration::from_secs(5),
        )
        .await;

        match obs {
            Observation::Deterministic { payload, .. } => {
                assert_eq!(payload["exit_code"].as_i64(), Some(0));
                assert_eq!(payload["stdout"].as_str(), Some("original-truth"));
                assert_eq!(payload["cow_staging_discarded"].as_bool(), Some(true));
            }
            other => panic!("expected deterministic obs, got {other:?}"),
        }

        // Real workspace MUST be 100% untouched (`INV-S16`)!
        assert_eq!(
            std::fs::read_to_string(bond.root().join("keep.txt")).unwrap(),
            "original-truth"
        );
        assert!(!bond.root().join("new_junk.txt").exists());

        let _ = bond.release_and_tombstone();
        let _ = std::fs::remove_dir_all(&dir);
    }
}
