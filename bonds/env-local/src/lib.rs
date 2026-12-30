//! Rust Native Local Environment Bond (`local` provider).
//!
//! Enforces:
//! - Online ILVM Runtime Verification (`environment_bond_lease_v1::Machine`, `FailFast`)
//!   across `Provision -> ClaimLease -> Exec/Read/Write -> ReleaseLease -> Tombstone`
//! - Strict sandbox root confinement (rejects absolute paths and `..` traversal escapes)
//! - Non-blocking `tokio::process::Command` with `kill_on_drop(true)` and hard timeout
//!   yielding fail-closed `Observation::Ambiguous` on timeout or unexpected I/O failure

#![forbid(unsafe_code)]

pub mod build_cache;
pub mod generated;
pub mod speculative_hs;

use std::collections::BTreeMap;
use std::path::{Component, Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::Mutex;
use std::time::Duration;

use openma_core::env_layers::{EnvLayerStackPlan, EnvPrepBackend};
use openma_core::pomdp::{Action, ActionEffectClass, Environment, Observation};
use openma_core::tools::{
    PatchFileOp, ToolOutputSpillDecision, ToolOutputSpillPolicy, apply_exact_edit,
    apply_patch_to_files, evaluate_tool_output_spill, parse_patch, slice_file_lines,
};

pub use build_cache::{
    BuildKitAndSnapshotExecutor, BuildKitCliConfig, BuildKitImageStore, BuildKitMode, CacheOpaques,
    CachedLayerArtifact, DefaultLocalLayerExecutor, LayerMaterializer, LocalLayerCache,
    ResolvedLayerStack,
};
use crate::generated::environment_bond_lease_v1 as ebl;
use crate::generated::environment_bond_lease_v1_tokio as ebl_tokio;
pub use speculative_hs::{
    HsCapabilities, SpeculativeBatchReport, SpeculativeHsMode, SpeculativeTrace,
    execute_bash_batch_speculative, execute_readonly_staging_command,
};

#[cfg(test)]
const MAX_OUTPUT_CHARS: usize = 4096;
const SPILL_OUTPUT_REL_DIR: &str = ".openma/tool-outputs";
const IGNORED_SEARCH_DIRS: &[&str] = &[".git", ".openma", "node_modules", "target", "__pycache__"];

#[derive(Debug, Clone, Default)]
pub struct LocalLeaseOpaques;

impl ebl::OpaqueTypes for LocalLeaseOpaques {
    type ResolvedArtifact = ResolvedLayerStack;
}

pub struct LocalEnvironmentBond {
    root: PathBuf,
    prep_backend: EnvPrepBackend,
    resolved_layers: Option<ResolvedLayerStack>,
    egress_env: BTreeMap<String, String>,
    lease: Mutex<ebl::Machine<LocalLeaseOpaques>>,
}

struct SyncLocalLeasePort;

impl ebl::EnvironmentBondLeasePort<LocalLeaseOpaques> for SyncLocalLeasePort {
    fn execute(
        &mut self,
        effect: ebl::Effect<LocalLeaseOpaques>,
        _state: &mut ebl::EnvironmentBondLease<LocalLeaseOpaques>,
    ) -> ebl::EffectOutcome<LocalLeaseOpaques> {
        match effect {
            ebl::Effect::ResolveLayerStack => ebl::EffectOutcome::Rejected,
            ebl::Effect::ProvisionInstance { .. } => ebl::EffectOutcome::ProvisionInstanceOk(true),
            ebl::Effect::CasClaimEnvLease => ebl::EffectOutcome::CasClaimEnvLeaseOk(true),
            ebl::Effect::CasRenewEnvLease => ebl::EffectOutcome::CasRenewEnvLeaseOk(true),
            ebl::Effect::RotateTokenRevoked => ebl::EffectOutcome::RotateTokenRevokedOk(true),
            ebl::Effect::SnapshotWorkspace => ebl::EffectOutcome::SnapshotWorkspaceOk(true),
            ebl::Effect::HydrateWorkspace => ebl::EffectOutcome::HydrateWorkspaceOk(true),
            ebl::Effect::DestroyInstance => ebl::EffectOutcome::DestroyInstanceOk(true),
            ebl::Effect::ProbeInstanceHealth => ebl::EffectOutcome::ProbeInstanceHealthOk(true),
        }
    }
}

struct AsyncLocalLeasePort<'a> {
    root: PathBuf,
    cache: Option<&'a LocalLayerCache>,
    plan: Option<&'a EnvLayerStackPlan>,
    last_resolved: Mutex<Option<ResolvedLayerStack>>,
    last_error: Mutex<Option<String>>,
}

impl<'a> ebl_tokio::EnvironmentBondLeaseAsyncPort<LocalLeaseOpaques> for AsyncLocalLeasePort<'a> {
    async fn execute<'b>(
        &'b self,
        effect: ebl::Effect<LocalLeaseOpaques>,
        _state: &'b ebl::EnvironmentBondLease<LocalLeaseOpaques>,
    ) -> ebl::EffectOutcome<LocalLeaseOpaques> {
        match effect {
                ebl::Effect::ResolveLayerStack => {
                    let (Some(cache), Some(plan)) = (self.cache, self.plan) else {
                        return ebl::EffectOutcome::Rejected;
                    };
                    match cache.resolve_layer_stack(plan).await {
                        Ok(resolved) => {
                            *self.last_resolved.lock().unwrap_or_else(|e| e.into_inner()) =
                                Some(resolved.clone());
                            ebl::EffectOutcome::ResolveLayerStackOk(resolved)
                        }
                        Err(err) => {
                            *self.last_error.lock().unwrap_or_else(|e| e.into_inner()) = Some(err);
                            ebl::EffectOutcome::Rejected
                        }
                    }
                }
                ebl::Effect::ProvisionInstance { artifact } => {
                    if let Err(e) = tokio::fs::create_dir_all(&self.root).await {
                        *self.last_error.lock().unwrap_or_else(|e| e.into_inner()) =
                            Some(format!("create_dir_all failed: {e}"));
                        return ebl::EffectOutcome::Rejected;
                    }
                    if let Some(resolved) = artifact {
                        let src = resolved.top_artifact.layer_dir;
                        let dst = self.root.clone();
                        match tokio::task::spawn_blocking(move || {
                            DefaultLocalLayerExecutor::copy_dir_recursive(&src, &dst)
                        })
                        .await
                        {
                            Ok(Ok(())) => ebl::EffectOutcome::ProvisionInstanceOk(true),
                            Ok(Err(err)) => {
                                *self.last_error.lock().unwrap_or_else(|e| e.into_inner()) =
                                    Some(err);
                                ebl::EffectOutcome::Rejected
                            }
                            Err(e) => {
                                *self.last_error.lock().unwrap_or_else(|e| e.into_inner()) =
                                    Some(format!("provision copy join error: {e}"));
                                ebl::EffectOutcome::Rejected
                            }
                        }
                    } else {
                        ebl::EffectOutcome::ProvisionInstanceOk(true)
                    }
                }
                ebl::Effect::CasClaimEnvLease => ebl::EffectOutcome::CasClaimEnvLeaseOk(true),
                ebl::Effect::CasRenewEnvLease => ebl::EffectOutcome::CasRenewEnvLeaseOk(true),
                ebl::Effect::RotateTokenRevoked => ebl::EffectOutcome::RotateTokenRevokedOk(true),
                ebl::Effect::SnapshotWorkspace => ebl::EffectOutcome::SnapshotWorkspaceOk(true),
                ebl::Effect::HydrateWorkspace => ebl::EffectOutcome::HydrateWorkspaceOk(true),
                ebl::Effect::DestroyInstance => ebl::EffectOutcome::DestroyInstanceOk(true),
                ebl::Effect::ProbeInstanceHealth => ebl::EffectOutcome::ProbeInstanceHealthOk(true),
        }
    }
}

impl LocalEnvironmentBond {
    /// DirectLive zero-cache startup (preserves existing synchronous single-call API).
    pub fn provision_and_claim(root: PathBuf) -> Result<Self, String> {
        std::fs::create_dir_all(&root)
            .map_err(|e| format!("failed to create sandbox root {}: {e}", root.display()))?;
        let canonical = root
            .canonicalize()
            .map_err(|e| format!("failed to canonicalize {}: {e}", root.display()))?;

        let mut lease_fsm = ebl::Machine::<LocalLeaseOpaques>::with_opaques();
        let mut port = SyncLocalLeasePort;
        ebl::drive_with_port(
            &mut lease_fsm,
            ebl::Input::StartBeginProvisionDirect,
            &mut port,
            8,
        )
        .map_err(|e| format!("ILVM provision error: {e}"))?
        .ok_or_else(|| "ILVM provision unfinished".to_string())?
        .map_err(|e| format!("ILVM provision failed: {e}"))?;
        ebl::drive_with_port(&mut lease_fsm, ebl::Input::StartClaimLease, &mut port, 8)
            .map_err(|e| format!("ILVM claim_lease error: {e}"))?
            .ok_or_else(|| "ILVM claim_lease unfinished".to_string())?
            .map_err(|e| format!("ILVM claim_lease failed: {e}"))?;

        Ok(Self {
            root: canonical,
            prep_backend: EnvPrepBackend::DirectLive,
            resolved_layers: None,
            egress_env: BTreeMap::new(),
            lease: Mutex::new(lease_fsm),
        })
    }

    /// Strategy-driven BuildKit-first / Snapshot-fallback / DirectLive startup driven end-to-end
    /// by ILVM `environment_build_cache_v1_tokio` + `environment_bond_lease_v1_tokio` (`INV-S3`, `INV-S19`).
    pub async fn provision_with_layer_plan(
        root: PathBuf,
        cache: &LocalLayerCache,
        plan: &EnvLayerStackPlan,
    ) -> Result<Self, String> {
        let mut lease_fsm = ebl::Machine::<LocalLeaseOpaques>::with_opaques();
        let port = AsyncLocalLeasePort {
            root: root.clone(),
            cache: Some(cache),
            plan: Some(plan),
            last_resolved: Mutex::new(None),
            last_error: Mutex::new(None),
        };

        if plan.skip_layer_cache {
            let prov = ebl_tokio::drive_tokio(
                &mut lease_fsm,
                ebl::Input::StartBeginProvisionDirect,
                &port,
                8,
                ebl::OnViolation::FailFast,
            )
            .await
            .map_err(|e| format!("ILVM direct provision error: {e}"))?;
            if let Some(Err(code)) = prov.finished {
                return Err(port
                    .last_error
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .clone()
                    .unwrap_or_else(|| format!("direct provision failed: {code}")));
            }
        } else {
            let prep = ebl_tokio::drive_tokio(
                &mut lease_fsm,
                ebl::Input::StartPrepareLayers,
                &port,
                8,
                ebl::OnViolation::FailFast,
            )
            .await
            .map_err(|e| format!("ILVM prepare_layers error: {e}"))?;
            if let Some(Err(code)) = prep.finished {
                return Err(port
                    .last_error
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .clone()
                    .unwrap_or_else(|| format!("layer preparation failed: {code}")));
            }
            let prov = ebl_tokio::drive_tokio(
                &mut lease_fsm,
                ebl::Input::StartBeginProvisionLayered,
                &port,
                8,
                ebl::OnViolation::FailFast,
            )
            .await
            .map_err(|e| format!("ILVM layered provision error: {e}"))?;
            if let Some(Err(code)) = prov.finished {
                return Err(port
                    .last_error
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .clone()
                    .unwrap_or_else(|| format!("layered provision failed: {code}")));
            }
        }

        let claim = ebl_tokio::drive_tokio(
            &mut lease_fsm,
            ebl::Input::StartClaimLease,
            &port,
            8,
            ebl::OnViolation::FailFast,
        )
        .await
        .map_err(|e| format!("ILVM claim_lease error: {e}"))?;
        if let Some(Err(code)) = claim.finished {
            return Err(format!("claim_lease failed: {code}"));
        }

        let canonical = root
            .canonicalize()
            .map_err(|e| format!("failed to canonicalize {}: {e}", root.display()))?;
        let resolved_layers = port
            .last_resolved
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone();
        let prep_backend = resolved_layers
            .as_ref()
            .map(|r| r.backend_used)
            .unwrap_or(EnvPrepBackend::DirectLive);

        Ok(Self {
            root: canonical,
            prep_backend,
            resolved_layers,
            egress_env: BTreeMap::new(),
            lease: Mutex::new(lease_fsm),
        })
    }

    /// Attaches zero-secret host-side Egress Proxy environment variables (`HTTP_PROXY`,
    /// `HTTPS_PROXY`, `OPENMA_EGRESS_GATEWAY_URL`, `OPENMA_EGRESS_TOKEN`) injected into
    /// sandbox shell commands (`INV-SEC4`).
    pub fn with_egress_env(mut self, egress_env: BTreeMap<String, String>) -> Self {
        self.egress_env = egress_env;
        self
    }

    pub fn egress_env(&self) -> &BTreeMap<String, String> {
        &self.egress_env
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    pub fn prep_backend(&self) -> EnvPrepBackend {
        self.prep_backend
    }

    pub fn resolved_layers(&self) -> Option<&ResolvedLayerStack> {
        self.resolved_layers.as_ref()
    }

    pub fn lease_epoch(&self) -> u64 {
        self.lease
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .state
            .epoch
    }

    pub fn lease_state(&self) -> ebl::EnvironmentBondLease<LocalLeaseOpaques> {
        self.lease
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .state
            .clone()
    }

    pub fn renew_lease(&self) -> Result<(), String> {
        let mut lease_fsm = self.lease.lock().unwrap_or_else(|e| e.into_inner());
        let mut port = SyncLocalLeasePort;
        ebl::drive_with_port(&mut lease_fsm, ebl::Input::StartRenewLease, &mut port, 8)
            .map_err(|e| format!("ILVM renew_lease error: {e}"))?
            .ok_or_else(|| "ILVM renew_lease unfinished".to_string())?
            .map_err(|e| format!("ILVM renew_lease failed: {e}"))
    }

    pub fn hibernate_and_wake_cycle(&self) -> Result<(), String> {
        let mut lease_fsm = self.lease.lock().unwrap_or_else(|e| e.into_inner());
        let mut port = SyncLocalLeasePort;
        if lease_fsm.state.instance_state == ebl::InstanceState::Active {
            ebl::drive_with_port(&mut lease_fsm, ebl::Input::StartReleaseLease, &mut port, 8)
                .map_err(|e| format!("ILVM release error: {e}"))?;
        }
        ebl::drive_with_port(&mut lease_fsm, ebl::Input::StartBeginSnapshot, &mut port, 8)
            .map_err(|e| format!("ILVM hibernate snapshot error: {e}"))?;
        ebl::drive_with_port(
            &mut lease_fsm,
            ebl::Input::StartHydrateFromSnapshot,
            &mut port,
            8,
        )
        .map_err(|e| format!("ILVM hydrate error: {e}"))?;
        Ok(())
    }

    pub fn release_and_tombstone(&self) -> Result<(), String> {
        let mut lease_fsm = self.lease.lock().unwrap_or_else(|e| e.into_inner());
        let mut port = SyncLocalLeasePort;
        if lease_fsm.state.instance_state == ebl::InstanceState::Active {
            ebl::drive_with_port(&mut lease_fsm, ebl::Input::StartReleaseLease, &mut port, 8)
                .map_err(|e| format!("ILVM release error: {e}"))?;
        }
        if lease_fsm.state.instance_state != ebl::InstanceState::Tombstoned {
            ebl::drive_with_port(&mut lease_fsm, ebl::Input::StartTombstone, &mut port, 8)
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
        let lease_fsm = self.lease.lock().unwrap_or_else(|e| e.into_inner());
        if let Err((id, desc)) = lease_fsm.check_invariants() {
            return Err(format!("ILVM invariant violation {id}: {desc}"));
        }
        if lease_fsm.state.token_state != ebl::TokenState::Bound {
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

    fn spill_output_sync(&self, spill_id: &str, raw: &str) -> (String, bool, Option<String>, usize, usize, bool) {
        let policy = ToolOutputSpillPolicy::default();
        match evaluate_tool_output_spill(raw, spill_id, SPILL_OUTPUT_REL_DIR, &policy) {
            ToolOutputSpillDecision::Inline {
                text,
                nul_sanitized,
                total_bytes,
                total_lines,
                ..
            } => (text, false, None, total_bytes, total_lines, nul_sanitized),
            ToolOutputSpillDecision::SpillToFile {
                output_file,
                full_content,
                preview,
                nul_sanitized,
                total_bytes,
                total_lines,
                ..
            } => {
                let abs = self.root.join(&output_file);
                if let Some(parent) = abs.parent() {
                    let _ = std::fs::create_dir_all(parent);
                }
                if std::fs::write(&abs, &full_content).is_ok() {
                    (
                        preview,
                        true,
                        Some(output_file),
                        total_bytes,
                        total_lines,
                        nul_sanitized,
                    )
                } else {
                    (preview, true, None, total_bytes, total_lines, nul_sanitized)
                }
            }
        }
    }

    fn format_cmd_output_with_spill(&self, action_id: String, out: std::process::Output) -> Observation {
        let stdout_raw = String::from_utf8_lossy(&out.stdout);
        let stderr_raw = String::from_utf8_lossy(&out.stderr);
        let (out_s, out_spilled, out_file, out_bytes, out_lines, out_nul) =
            self.spill_output_sync(&action_id, &stdout_raw);
        let (err_s, err_spilled, err_file, err_bytes, err_lines, err_nul) =
            self.spill_output_sync(&format!("{action_id}_stderr"), &stderr_raw);

        let mut payload = serde_json::json!({
            "exit_code": out.status.code().unwrap_or(-1),
            "stdout": out_s,
            "stderr": err_s,
            "truncated": out_spilled || err_spilled,
            "offloaded_to_file": out_spilled || err_spilled,
            "nul_sanitized": out_nul || err_nul,
            "total_bytes": out_bytes + err_bytes,
            "total_lines": out_lines + err_lines,
        });
        if let Some(ref f) = out_file {
            payload["output_file"] = serde_json::Value::String(f.clone());
        } else if let Some(ref f) = err_file {
            payload["output_file"] = serde_json::Value::String(f.clone());
        }
        if let Some(ref f) = err_file {
            payload["stderr_output_file"] = serde_json::Value::String(f.clone());
        }
        Observation::Deterministic {
            action_id,
            payload,
            cost_picodollars: 0,
        }
    }

    fn collect_confined_files_sync(&self, base_rel: &str) -> Result<Vec<String>, String> {
        let start = self.resolve_confined(base_rel)?;
        let mut results = Vec::new();
        if start.is_file() {
            let rel = start
                .strip_prefix(&self.root)
                .unwrap_or(&start)
                .to_string_lossy()
                .replace('\\', "/");
            results.push(rel);
            return Ok(results);
        }
        if !start.is_dir() {
            return Err(format!("path `{base_rel}` does not exist"));
        }
        let mut stack = vec![start];
        while let Some(dir) = stack.pop() {
            let Ok(rd) = std::fs::read_dir(&dir) else {
                continue;
            };
            let mut entries: Vec<PathBuf> = rd.filter_map(|e| e.ok().map(|x| x.path())).collect();
            entries.sort();
            for p in entries {
                let name = p
                    .file_name()
                    .and_then(|s| s.to_str())
                    .unwrap_or("");
                if p.is_dir() {
                    if IGNORED_SEARCH_DIRS.contains(&name) {
                        continue;
                    }
                    stack.push(p);
                } else if p.is_file() {
                    let rel = p
                        .strip_prefix(&self.root)
                        .unwrap_or(&p)
                        .to_string_lossy()
                        .replace('\\', "/");
                    results.push(rel);
                }
            }
        }
        results.sort();
        Ok(results)
    }

    fn execute_glob_files_sync(&self, action: &Action) -> Observation {
        let pattern = action
            .params
            .get("pattern")
            .and_then(|v| v.as_str())
            .unwrap_or("*")
            .trim();
        let base_rel = action
            .params
            .get("path")
            .and_then(|v| v.as_str())
            .unwrap_or(".");
        let max_results = action
            .params
            .get("max_results")
            .and_then(|v| v.as_u64())
            .unwrap_or(200)
            .clamp(1, 2000) as usize;
        let all_files = match self.collect_confined_files_sync(base_rel) {
            Ok(f) => f,
            Err(e) => {
                return Observation::Deterministic {
                    action_id: action.id.clone(),
                    payload: serde_json::json!({ "ok": false, "error": e }),
                    cost_picodollars: 0,
                };
            }
        };
        let matched: Vec<String> = all_files
            .into_iter()
            .filter(|rel| {
                glob_pattern_matches(pattern, rel)
                    || rel
                        .rsplit('/')
                        .next()
                        .is_some_and(|fname| !pattern.contains('/') && glob_pattern_matches(pattern, fname))
            })
            .collect();
        let total_matches = matched.len();
        let truncated_count = total_matches > max_results;
        let shown: Vec<String> = matched.iter().take(max_results).cloned().collect();
        let joined = matched.join("\n");
        let (preview, spilled, out_file, total_bytes, total_lines, _) =
            self.spill_output_sync(&action.id, &joined);

        let mut payload = serde_json::json!({
            "ok": true,
            "pattern": pattern,
            "path": base_rel,
            "total_matches": total_matches,
            "truncated": truncated_count || spilled,
            "offloaded_to_file": spilled,
        });
        if spilled {
            payload["preview"] = serde_json::Value::String(preview);
            payload["total_bytes"] = serde_json::json!(total_bytes);
            payload["total_lines"] = serde_json::json!(total_lines);
            if let Some(f) = out_file {
                payload["output_file"] = serde_json::Value::String(f);
            }
        } else {
            payload["files"] = serde_json::json!(shown);
        }
        Observation::Deterministic {
            action_id: action.id.clone(),
            payload,
            cost_picodollars: 0,
        }
    }

    fn execute_grep_search_sync(&self, action: &Action) -> Observation {
        let pattern = action
            .params
            .get("pattern")
            .and_then(|v| v.as_str())
            .unwrap_or("");
        if pattern.is_empty() {
            return Observation::Deterministic {
                action_id: action.id.clone(),
                payload: serde_json::json!({ "ok": false, "error": "pattern must not be empty" }),
                cost_picodollars: 0,
            };
        }
        let base_rel = action
            .params
            .get("path")
            .and_then(|v| v.as_str())
            .unwrap_or(".");
        let glob_filter = action
            .params
            .get("glob")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let case_insensitive = action
            .params
            .get("case_insensitive")
            .and_then(|v| v.as_bool())
            .unwrap_or(false);
        let context_lines = action
            .params
            .get("context_lines")
            .and_then(|v| v.as_u64())
            .unwrap_or(0)
            .min(5) as usize;
        let max_results = action
            .params
            .get("max_results")
            .and_then(|v| v.as_u64())
            .unwrap_or(100)
            .clamp(1, 2000) as usize;

        let target = match self.resolve_confined(base_rel) {
            Ok(p) => p,
            Err(e) => {
                return Observation::Deterministic {
                    action_id: action.id.clone(),
                    payload: serde_json::json!({ "ok": false, "error": e }),
                    cost_picodollars: 0,
                };
            }
        };
        let rel_target = target
            .strip_prefix(&self.root)
            .map(|p| {
                let s = p.to_string_lossy().replace('\\', "/");
                if s.is_empty() { ".".to_string() } else { s }
            })
            .unwrap_or_else(|_| ".".to_string());

        // Fast path: ripgrep (`rg`) when installed on PATH for full regex fidelity.
        let mut rg_cmd = Command::new("rg");
        rg_cmd
            .current_dir(&self.root)
            .args([
                "--no-heading",
                "--line-number",
                "--color=never",
                "--glob",
                "!.git/**",
                "--glob",
                "!.openma/**",
                "--glob",
                "!node_modules/**",
                "--glob",
                "!target/**",
            ]);
        if case_insensitive {
            rg_cmd.arg("-i");
        }
        if context_lines > 0 {
            rg_cmd.arg("-C").arg(context_lines.to_string());
        }
        if let Some(g) = glob_filter {
            rg_cmd.arg("--glob").arg(g);
        }
        rg_cmd.arg("-e").arg(pattern).arg("--").arg(&rel_target);

        let raw_output = match rg_cmd.output() {
            Ok(out) if matches!(out.status.code(), Some(0) | Some(1)) => {
                let stdout = String::from_utf8_lossy(&out.stdout).to_string();
                let lines: Vec<&str> = stdout.lines().collect();
                let total_matches = lines.len();
                let capped = lines
                    .iter()
                    .take(max_results)
                    .copied()
                    .collect::<Vec<_>>()
                    .join("\n");
                (capped, total_matches, total_matches > max_results)
            }
            _ => {
                // Portable zero-dependency pure-Rust fallback (literal / case-insensitive).
                let files = match self.collect_confined_files_sync(base_rel) {
                    Ok(f) => f,
                    Err(e) => {
                        return Observation::Deterministic {
                            action_id: action.id.clone(),
                            payload: serde_json::json!({ "ok": false, "error": e }),
                            cost_picodollars: 0,
                        };
                    }
                };
                let needle = if case_insensitive {
                    pattern.to_ascii_lowercase()
                } else {
                    pattern.to_string()
                };
                let mut hit_lines = Vec::new();
                let mut total_matches = 0usize;
                for rel in files {
                    if let Some(g) = glob_filter {
                        let fname = rel.rsplit('/').next().unwrap_or(&rel);
                        if !glob_pattern_matches(g, &rel) && !glob_pattern_matches(g, fname) {
                            continue;
                        }
                    }
                    let Ok(bytes) = std::fs::read(self.root.join(&rel)) else {
                        continue;
                    };
                    if bytes.contains(&0) {
                        continue;
                    }
                    let Ok(text) = std::str::from_utf8(&bytes) else {
                        continue;
                    };
                    let lines: Vec<&str> = text.split('\n').collect();
                    for (idx, line) in lines.iter().enumerate() {
                        let matched = if case_insensitive {
                            line.to_ascii_lowercase().contains(&needle)
                        } else {
                            line.contains(&needle)
                        };
                        if matched {
                            total_matches += 1;
                            if hit_lines.len() < max_results {
                                let lo = idx.saturating_sub(context_lines);
                                let hi = (idx + context_lines).min(lines.len().saturating_sub(1));
                                for (offset, ctx_line) in lines[lo..=hi].iter().enumerate() {
                                    let j = lo + offset;
                                    let sep = if j == idx { ':' } else { '-' };
                                    hit_lines.push(format!("{rel}:{}{sep}{ctx_line}", j + 1));
                                }
                            }
                        }
                    }
                }
                (hit_lines.join("\n"), total_matches, total_matches > max_results)
            }
        };

        let (text, total_matches, result_capped) = raw_output;
        let (rendered, spilled, out_file, total_bytes, total_lines, nul_sanitized) =
            self.spill_output_sync(&action.id, &text);
        let mut payload = serde_json::json!({
            "ok": true,
            "pattern": pattern,
            "path": base_rel,
            "matches": rendered,
            "total_matches": total_matches,
            "truncated": result_capped || spilled,
            "offloaded_to_file": spilled,
            "nul_sanitized": nul_sanitized,
            "total_bytes": total_bytes,
            "total_lines": total_lines,
        });
        if let Some(f) = out_file {
            payload["output_file"] = serde_json::Value::String(f);
        }
        Observation::Deterministic {
            action_id: action.id.clone(),
            payload,
            cost_picodollars: 0,
        }
    }

    fn execute_apply_patch_sync(&self, action: &Action) -> Observation {
        let patch_text = action
            .params
            .get("patch")
            .and_then(|v| v.as_str())
            .unwrap_or("");
        let ops = match parse_patch(patch_text) {
            Ok(o) => o,
            Err(e) => {
                return Observation::Deterministic {
                    action_id: action.id.clone(),
                    payload: serde_json::json!({ "ok": false, "error": e }),
                    cost_picodollars: 0,
                };
            }
        };

        // Validate confinement of ALL paths before reading/writing any file.
        let mut resolved_targets: BTreeMap<String, PathBuf> = BTreeMap::new();
        let mut existing_files: BTreeMap<String, String> = BTreeMap::new();
        for op in &ops {
            let paths_to_check: Vec<&str> = match op {
                PatchFileOp::AddFile { path, .. } | PatchFileOp::DeleteFile { path } => vec![path],
                PatchFileOp::UpdateFile { path, move_to, .. } => {
                    let mut v = vec![path.as_str()];
                    if let Some(dst) = move_to {
                        v.push(dst.as_str());
                    }
                    v
                }
            };
            for p in paths_to_check {
                match self.resolve_confined(p) {
                    Ok(abs) => {
                        resolved_targets.insert(p.to_string(), abs);
                    }
                    Err(e) => {
                        return Observation::Deterministic {
                            action_id: action.id.clone(),
                            payload: serde_json::json!({ "ok": false, "error": e }),
                            cost_picodollars: 0,
                        };
                    }
                }
            }
            match op {
                PatchFileOp::UpdateFile { path, .. } | PatchFileOp::DeleteFile { path } => {
                    if !existing_files.contains_key(path)
                        && let Some(abs) = resolved_targets.get(path)
                        && let Ok(content) = std::fs::read_to_string(abs)
                    {
                        existing_files.insert(path.clone(), content);
                    }
                }
                PatchFileOp::AddFile { .. } => {}
            }
        }

        let plan = match apply_patch_to_files(patch_text, &existing_files) {
            Ok(p) => p,
            Err(e) => {
                return Observation::Deterministic {
                    action_id: action.id.clone(),
                    payload: serde_json::json!({ "ok": false, "error": e }),
                    cost_picodollars: 0,
                };
            }
        };

        let mut files_written = Vec::new();
        for (rel, content) in &plan.writes {
            let Some(abs) = resolved_targets.get(rel) else {
                continue;
            };
            if let Some(parent) = abs.parent() {
                let _ = std::fs::create_dir_all(parent);
            }
            if let Err(e) = std::fs::write(abs, content) {
                return Observation::Ambiguous {
                    action_id: action.id.clone(),
                    reason: format!("apply_patch write `{rel}` failed: {e}"),
                };
            }
            files_written.push(rel.clone());
        }
        let mut files_deleted = Vec::new();
        for rel in &plan.deletes {
            if let Some(abs) = resolved_targets.get(rel)
                && abs.exists()
            {
                if let Err(e) = std::fs::remove_file(abs) {
                    return Observation::Ambiguous {
                        action_id: action.id.clone(),
                        reason: format!("apply_patch delete `{rel}` failed: {e}"),
                    };
                }
                files_deleted.push(rel.clone());
            }
        }

        Observation::Deterministic {
            action_id: action.id.clone(),
            payload: serde_json::json!({
                "ok": true,
                "files_written": files_written,
                "files_deleted": files_deleted,
                "summary": plan.summary,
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
                let start_line = action
                    .params
                    .get("start_line")
                    .and_then(|v| v.as_u64())
                    .map(|n| n as usize);
                let end_line = action
                    .params
                    .get("end_line")
                    .and_then(|v| v.as_u64())
                    .map(|n| n as usize);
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
                        let slice = slice_file_lines(
                            &content,
                            rel,
                            start_line,
                            end_line,
                            &ToolOutputSpillPolicy::default(),
                        );
                        let mut payload = serde_json::json!({
                            "path": rel,
                            "content": slice.content,
                            "total_lines": slice.total_lines,
                            "total_bytes": slice.total_bytes,
                            "start_line": slice.start_line,
                            "end_line": slice.end_line,
                            "truncated": slice.truncated,
                            "nul_sanitized": slice.nul_sanitized,
                        });
                        if let Some(hint) = slice.hint {
                            payload["hint"] = serde_json::Value::String(hint);
                        }
                        Observation::Deterministic {
                            action_id: action.id.clone(),
                            payload,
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
            "grep_search" => self.execute_grep_search_sync(action),
            "glob_files" => self.execute_glob_files_sync(action),
            "apply_patch" => self.execute_apply_patch_sync(action),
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
                let replace_all = action
                    .params
                    .get("replace_all")
                    .and_then(|v| v.as_bool())
                    .unwrap_or(false);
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
                    Ok(content) => match apply_exact_edit(&content, old_str, new_str, replace_all) {
                        Ok(outcome) => match tokio::fs::write(&target, &outcome.updated_content).await
                        {
                            Ok(()) => Observation::Deterministic {
                                action_id: action.id.clone(),
                                payload: serde_json::json!({
                                    "path": rel,
                                    "replacements": outcome.replacements,
                                    "match_lines": outcome.match_lines,
                                    "bytes_written": outcome.bytes_after,
                                    "ok": true
                                }),
                                cost_picodollars: 0,
                            },
                            Err(e) => Observation::Ambiguous {
                                action_id: action.id.clone(),
                                reason: format!("edit_file write error: {e}"),
                            },
                        },
                        Err(err) => Observation::Deterministic {
                            action_id: action.id.clone(),
                            payload: serde_json::json!({
                                "ok": false,
                                "path": rel,
                                "error": err.to_string(),
                                "detail": err,
                            }),
                            cost_picodollars: 0,
                        },
                    },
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
                let cwd = match action.params.get("cwd").and_then(|v| v.as_str()) {
                    Some(rel) if !rel.trim().is_empty() => match self.resolve_confined(rel) {
                        Ok(p) => p,
                        Err(e) => {
                            return Observation::Deterministic {
                                action_id: action.id.clone(),
                                payload: serde_json::json!({ "error": e }),
                                cost_picodollars: 0,
                            };
                        }
                    },
                    _ => self.root.clone(),
                };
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
                    .current_dir(&cwd)
                    .envs(&self.egress_env)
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
                    Ok(Ok(out)) => self.format_cmd_output_with_spill(action.id.clone(), out),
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
                let start_line = action
                    .params
                    .get("start_line")
                    .and_then(|v| v.as_u64())
                    .map(|n| n as usize);
                let end_line = action
                    .params
                    .get("end_line")
                    .and_then(|v| v.as_u64())
                    .map(|n| n as usize);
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
                        let slice = slice_file_lines(
                            &content,
                            rel,
                            start_line,
                            end_line,
                            &ToolOutputSpillPolicy::default(),
                        );
                        let mut payload = serde_json::json!({
                            "path": rel,
                            "content": slice.content,
                            "total_lines": slice.total_lines,
                            "total_bytes": slice.total_bytes,
                            "start_line": slice.start_line,
                            "end_line": slice.end_line,
                            "truncated": slice.truncated,
                            "nul_sanitized": slice.nul_sanitized,
                        });
                        if let Some(hint) = slice.hint {
                            payload["hint"] = serde_json::Value::String(hint);
                        }
                        Observation::Deterministic {
                            action_id: action.id.clone(),
                            payload,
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
            "grep_search" => self.execute_grep_search_sync(action),
            "glob_files" => self.execute_glob_files_sync(action),
            "apply_patch" => self.execute_apply_patch_sync(action),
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
                let replace_all = action
                    .params
                    .get("replace_all")
                    .and_then(|v| v.as_bool())
                    .unwrap_or(false);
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
                    Ok(content) => match apply_exact_edit(&content, old_str, new_str, replace_all) {
                        Ok(outcome) => match std::fs::write(&target, &outcome.updated_content) {
                            Ok(()) => Observation::Deterministic {
                                action_id: action.id.clone(),
                                payload: serde_json::json!({
                                    "path": rel,
                                    "replacements": outcome.replacements,
                                    "match_lines": outcome.match_lines,
                                    "bytes_written": outcome.bytes_after,
                                    "ok": true
                                }),
                                cost_picodollars: 0,
                            },
                            Err(e) => Observation::Ambiguous {
                                action_id: action.id.clone(),
                                reason: format!("edit_file write error: {e}"),
                            },
                        },
                        Err(err) => Observation::Deterministic {
                            action_id: action.id.clone(),
                            payload: serde_json::json!({
                                "ok": false,
                                "path": rel,
                                "error": err.to_string(),
                                "detail": err,
                            }),
                            cost_picodollars: 0,
                        },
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
                let cwd = match action.params.get("cwd").and_then(|v| v.as_str()) {
                    Some(rel) if !rel.trim().is_empty() => match self.resolve_confined(rel) {
                        Ok(p) => p,
                        Err(e) => {
                            return Observation::Deterministic {
                                action_id: action.id.clone(),
                                payload: serde_json::json!({ "error": e }),
                                cost_picodollars: 0,
                            };
                        }
                    },
                    _ => self.root.clone(),
                };
                match Command::new("/bin/sh")
                    .arg("-c")
                    .arg(cmd)
                    .current_dir(&cwd)
                    .envs(&self.egress_env)
                    .output()
                {
                    Ok(out) => self.format_cmd_output_with_spill(action.id.clone(), out),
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

/// Zero-dependency glob matcher supporting `**`, `*`, and `?` over POSIX-style relative paths.
fn glob_pattern_matches(pattern: &str, text: &str) -> bool {
    let p: Vec<char> = pattern.chars().collect();
    let t: Vec<char> = text.chars().collect();
    fn rec(p: &[char], t: &[char], pi: usize, ti: usize) -> bool {
        if pi == p.len() {
            return ti == t.len();
        }
        if pi + 1 < p.len() && p[pi] == '*' && p[pi + 1] == '*' {
            // `**/` matches zero or more directory prefixes
            let mut next_pi = pi + 2;
            if next_pi < p.len() && p[next_pi] == '/' {
                next_pi += 1;
            }
            for k in ti..=t.len() {
                if rec(p, t, next_pi, k) {
                    return true;
                }
            }
            return false;
        }
        match p[pi] {
            '*' => {
                for k in ti..=t.len() {
                    if k > ti && t[k - 1] == '/' {
                        break;
                    }
                    if rec(p, t, pi + 1, k) {
                        return true;
                    }
                }
                false
            }
            '?' => ti < t.len() && t[ti] != '/' && rec(p, t, pi + 1, ti + 1),
            c => ti < t.len() && t[ti] == c && rec(p, t, pi + 1, ti + 1),
        }
    }
    rec(&p, &t, 0, 0)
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

    #[tokio::test]
    async fn sota_tools_spill_read_slice_edit_patch_grep_and_glob() {
        let dir = std::env::temp_dir().join(format!(
            "openma_sota_tools_test_{}_{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let bond = LocalEnvironmentBond::provision_and_claim(dir.clone()).expect("provision");
        let timeout = Duration::from_secs(5);

        // 1. Short bash stays inline and NEVER creates `.openma/`
        let short_obs = bond
            .step_async(
                &Action {
                    id: "call_short".into(),
                    kind: "bash".into(),
                    effect_class: ActionEffectClass::Epistemic,
                    estimated_cost_picodollars: 0,
                    params: serde_json::json!({ "command": "echo quick_ok" }),
                },
                timeout,
            )
            .await;
        match short_obs {
            Observation::Deterministic { payload, .. } => {
                assert_eq!(payload["offloaded_to_file"].as_bool(), Some(false));
                assert!(payload["stdout"].as_str().unwrap().contains("quick_ok"));
            }
            other => panic!("expected deterministic, got {other:?}"),
        }
        assert!(!bond.root().join(".openma").exists());

        // 2. Oversized bash output spills losslessly to `.openma/tool-outputs/call_long.txt`
        //    and can be inspected with `read_file(start_line, end_line)`
        let long_obs = bond
            .step_async(
                &Action {
                    id: "call_long".into(),
                    kind: "bash".into(),
                    effect_class: ActionEffectClass::Epistemic,
                    estimated_cost_picodollars: 0,
                    params: serde_json::json!({ "command": "seq 1 350 | awk '{printf \"row-%03d: payload-data-block\\n\", $1}'" }),
                },
                timeout,
            )
            .await;
        let output_file = match long_obs {
            Observation::Deterministic { payload, .. } => {
                assert_eq!(payload["offloaded_to_file"].as_bool(), Some(true));
                assert_eq!(payload["truncated"].as_bool(), Some(true));
                let f = payload["output_file"].as_str().unwrap().to_string();
                assert_eq!(f, ".openma/tool-outputs/call_long.txt");
                assert!(payload["stdout"].as_str().unwrap().contains("row-001"));
                assert!(payload["stdout"].as_str().unwrap().contains("row-350"));
                f
            }
            other => panic!("expected deterministic spill, got {other:?}"),
        };

        let slice_obs = bond
            .step_async(
                &Action {
                    id: "call_slice".into(),
                    kind: "read_file".into(),
                    effect_class: ActionEffectClass::Epistemic,
                    estimated_cost_picodollars: 0,
                    params: serde_json::json!({
                        "path": output_file,
                        "start_line": 150,
                        "end_line": 152
                    }),
                },
                timeout,
            )
            .await;
        match slice_obs {
            Observation::Deterministic { payload, .. } => {
                let text = payload["content"].as_str().unwrap();
                assert!(text.contains(" 150| row-150: payload-data-block"));
                assert!(text.contains(" 152| row-152: payload-data-block"));
                assert!(!text.contains("row-153"));
            }
            other => panic!("expected slice read, got {other:?}"),
        }

        // 3. `edit_file` ambiguity guard + `replace_all`
        std::fs::create_dir_all(bond.root().join("src")).unwrap();
        std::fs::write(bond.root().join("src/app.py"), "x = 1\ny = 2\nx = 1\n").unwrap();
        let ambig_obs = bond
            .step_async(
                &Action {
                    id: "call_edit_ambig".into(),
                    kind: "edit_file".into(),
                    effect_class: ActionEffectClass::Pragmatic,
                    estimated_cost_picodollars: 0,
                    params: serde_json::json!({
                        "path": "src/app.py",
                        "old_string": "x = 1",
                        "new_string": "x = 9"
                    }),
                },
                timeout,
            )
            .await;
        match ambig_obs {
            Observation::Deterministic { payload, .. } => {
                assert_eq!(payload["ok"].as_bool(), Some(false));
                assert_eq!(payload["detail"]["code"].as_str(), Some("ambiguous"));
                assert_eq!(payload["detail"]["match_lines"], serde_json::json!([1, 3]));
            }
            other => panic!("expected ambiguous edit rejection, got {other:?}"),
        }

        let replace_all_obs = bond
            .step_async(
                &Action {
                    id: "call_edit_all".into(),
                    kind: "edit_file".into(),
                    effect_class: ActionEffectClass::Pragmatic,
                    estimated_cost_picodollars: 0,
                    params: serde_json::json!({
                        "path": "src/app.py",
                        "old_string": "x = 1",
                        "new_string": "x = 9",
                        "replace_all": true
                    }),
                },
                timeout,
            )
            .await;
        match replace_all_obs {
            Observation::Deterministic { payload, .. } => {
                assert_eq!(payload["ok"].as_bool(), Some(true));
                assert_eq!(payload["replacements"].as_u64(), Some(2));
            }
            other => panic!("expected replace_all ok, got {other:?}"),
        }

        // 4. `apply_patch` multi-file atomic update + add
        let patch_obs = bond
            .step_async(
                &Action {
                    id: "call_patch".into(),
                    kind: "apply_patch".into(),
                    effect_class: ActionEffectClass::Pragmatic,
                    estimated_cost_picodollars: 0,
                    params: serde_json::json!({
                        "patch": "*** Begin Patch\n*** Update File: src/app.py\n@@\n x = 9\n-y = 2\n+y = 42\n x = 9\n*** Add File: src/helper.py\n+def answer():\n+    return 42\n*** End Patch"
                    }),
                },
                timeout,
            )
            .await;
        match patch_obs {
            Observation::Deterministic { payload, .. } => {
                assert_eq!(payload["ok"].as_bool(), Some(true));
            }
            other => panic!("expected patch ok, got {other:?}"),
        }
        assert_eq!(
            std::fs::read_to_string(bond.root().join("src/app.py")).unwrap(),
            "x = 9\ny = 42\nx = 9\n"
        );
        assert_eq!(
            std::fs::read_to_string(bond.root().join("src/helper.py")).unwrap(),
            "def answer():\n    return 42\n"
        );

        // 5. `glob_files` + `grep_search` skip `.openma/` and locate `src/*.py`
        let glob_obs = bond
            .step_async(
                &Action {
                    id: "call_glob".into(),
                    kind: "glob_files".into(),
                    effect_class: ActionEffectClass::Epistemic,
                    estimated_cost_picodollars: 0,
                    params: serde_json::json!({ "pattern": "**/*.py" }),
                },
                timeout,
            )
            .await;
        match glob_obs {
            Observation::Deterministic { payload, .. } => {
                assert_eq!(
                    payload["files"],
                    serde_json::json!(["src/app.py", "src/helper.py"])
                );
            }
            other => panic!("expected glob ok, got {other:?}"),
        }

        let grep_obs = bond
            .step_async(
                &Action {
                    id: "call_grep".into(),
                    kind: "grep_search".into(),
                    effect_class: ActionEffectClass::Epistemic,
                    estimated_cost_picodollars: 0,
                    params: serde_json::json!({ "pattern": "return 42", "glob": "*.py" }),
                },
                timeout,
            )
            .await;
        match grep_obs {
            Observation::Deterministic { payload, .. } => {
                assert_eq!(payload["ok"].as_bool(), Some(true));
                assert!(payload["matches"].as_str().unwrap().contains("src/helper.py:2:"));
            }
            other => panic!("expected grep ok, got {other:?}"),
        }

        let _ = bond.release_and_tombstone();
        let _ = std::fs::remove_dir_all(&dir);
    }
}
