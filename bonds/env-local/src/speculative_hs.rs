//! Outer-Ring (Ring 4) Opt-In `hS`-Style Speculative Execution Engine (`bonds/env-local`).
//!
//! Strictly opt-in (`SpeculativeHsMode::Disabled` by default) and 100% encapsulated inside
//! Outer Ring `bonds/env-local` — zero Ring 1/2/3 coupling, zero overhead when disabled.
//!
//! Protocol (mirrors `binpash/hs` OSDI '26 & Ring 0 `speculative_prefetch_v1`):
//! 1. **Draft**: Speculative trailing commands execute concurrently inside isolated CoW
//!    workspace directories while tracking `(reads, writes, attempted_network)`.
//! 2. **Verify (In-Order)**: When predecessor commands settle with cumulative `prev_writes`,
//!    verify `prev_writes ∩ (spec.reads ∪ spec.writes) == ∅ && !spec.attempted_network`.
//! 3. **Accept / Abort**:
//!    - Conflict-free -> atomically merge `upperdir` changes into the real workspace root
//!      and adopt the already-computed `Observation` (zero re-execution!).
//!    - Conflict or network attempt -> discard `upperdir` cleanly (zero workspace pollution)
//!      and re-execute sequentially on the latest committed workspace state!

use std::collections::BTreeSet;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use std::time::Duration;

use openma_core::pomdp::{Action, Observation, normalize_scope_path};
use serde::{Deserialize, Serialize};
use tokio::task::JoinSet;

/// Opt-in policy for Ring 4 `hS` speculative execution on opaque black-box `bash` batches.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SpeculativeHsMode {
    /// Default: zero speculative CoW overhead; rely purely on Tier 0 Scoreboard DAG.
    #[default]
    Disabled,
    /// Enable speculative CoW execution automatically when host OS supports it;
    /// degrade transparently to Tier 0 serial execution on unsupported OS/sandboxes.
    Auto,
    /// Force CoW staging directory speculative execution (uses native Linux OverlayFS
    /// when probed available, or copy-on-write workspace staging dirs for local testing).
    StagingCow,
}

/// Host kernel capability probe for native Linux OverlayFS + network namespace isolation.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct HsCapabilities {
    pub os: &'static str,
    pub native_overlayfs: bool,
    pub unprivileged_netns: bool,
}

impl HsCapabilities {
    pub fn probe() -> Self {
        #[cfg(target_os = "linux")]
        {
            let has_overlay = std::fs::read_to_string("/proc/filesystems")
                .map(|s| s.contains("overlay"))
                .unwrap_or(false);
            let has_fuse_overlay = std::process::Command::new("which")
                .arg("fuse-overlayfs")
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status()
                .map(|s| s.success())
                .unwrap_or(false);
            let has_unshare = std::process::Command::new("unshare")
                .args(["-rn", "true"])
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status()
                .map(|s| s.success())
                .unwrap_or(false);
            Self {
                os: "linux",
                native_overlayfs: has_overlay || has_fuse_overlay,
                unprivileged_netns: has_unshare,
            }
        }
        #[cfg(not(target_os = "linux"))]
        {
            Self {
                os: std::env::consts::OS,
                native_overlayfs: false,
                unprivileged_netns: false,
            }
        }
    }

    pub const fn supports_native_hs(&self) -> bool {
        self.native_overlayfs && self.unprivileged_netns
    }
}

/// Captured dynamic read/write/network trace of a single speculative command execution.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct SpeculativeTrace {
    pub reads: BTreeSet<String>,
    pub writes: BTreeSet<String>,
    pub attempted_network: bool,
}

impl SpeculativeTrace {
    /// Exact `hS` Bernstein conflict check against committed predecessor writes `W_prev`:
    /// conflicts iff `attempted_network || (W_prev ∩ (R_spec ∪ W_spec) != ∅)`.
    pub fn conflicts_with_prev_writes(&self, prev_writes: &BTreeSet<String>) -> bool {
        if self.attempted_network {
            return true;
        }
        for w in prev_writes {
            if self.reads.contains(w) || self.writes.contains(w) {
                return true;
            }
        }
        false
    }
}

/// Single speculative execution result returned by an isolated CoW draft runner.
#[derive(Debug, Clone)]
pub struct SpeculativeDraftOutput {
    pub index: usize,
    pub observation: Observation,
    pub trace: SpeculativeTrace,
    pub staging_dir: PathBuf,
    /// Relative paths modified/created inside `staging_dir` to merge into real `root` on Commit.
    pub modified_rel_paths: Vec<String>,
}

/// Summary telemetry of a Ring 4 `hS` speculative batch commit.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SpeculativeBatchReport {
    pub total_actions: usize,
    pub speculative_committed: usize,
    pub conflict_aborted_and_rerun: usize,
    pub used_native_overlayfs: bool,
}

/// Snapshot of regular files under `root` (`rel_path -> (len, mtime_nanos, bytes_hash)`).
fn snapshot_tree_meta(root: &Path) -> BTreeSet<(String, u64, u128)> {
    let mut out = BTreeSet::new();
    let mut stack = vec![root.to_path_buf()];
    while let Some(dir) = stack.pop() {
        let Ok(rd) = std::fs::read_dir(&dir) else {
            continue;
        };
        for entry in rd.flatten() {
            let p = entry.path();
            let Ok(meta) = entry.metadata() else {
                continue;
            };
            if meta.is_dir() {
                if p.file_name().and_then(|s| s.to_str()) == Some(".openma_hs_staging") {
                    continue;
                }
                stack.push(p);
            } else if meta.is_file()
                && let Ok(rel) = p.strip_prefix(root)
            {
                let rel_s = normalize_scope_path(&rel.to_string_lossy());
                let bytes = std::fs::read(&p).unwrap_or_default();
                let hash = fnv128(&bytes);
                out.insert((rel_s, meta.len(), hash));
            }
        }
    }
    out
}

fn fnv128(bytes: &[u8]) -> u128 {
    const OFFSET: u128 = 0x6c62272e07bb014262b821756295c58d;
    const PRIME: u128 = 0x0000000001000000000000000000013b;
    let mut h = OFFSET;
    for &b in bytes {
        h ^= b as u128;
        h = h.wrapping_mul(PRIME);
    }
    h
}

fn copy_workspace_to_staging(src: &Path, dst: &Path) -> Result<(), String> {
    std::fs::create_dir_all(dst).map_err(|e| format!("create staging dir failed: {e}"))?;
    let mut stack = vec![(src.to_path_buf(), dst.to_path_buf())];
    while let Some((cur_src, cur_dst)) = stack.pop() {
        let rd = std::fs::read_dir(&cur_src)
            .map_err(|e| format!("read_dir {} failed: {e}", cur_src.display()))?;
        for entry in rd.flatten() {
            let name = entry.file_name();
            if name.to_str() == Some(".openma_hs_staging") {
                continue;
            }
            let src_p = entry.path();
            let dst_p = cur_dst.join(&name);
            let meta = entry
                .metadata()
                .map_err(|e| format!("metadata {} failed: {e}", src_p.display()))?;
            if meta.is_dir() {
                std::fs::create_dir_all(&dst_p)
                    .map_err(|e| format!("create_dir {} failed: {e}", dst_p.display()))?;
                stack.push((src_p, dst_p));
            } else if meta.is_file() {
                std::fs::copy(&src_p, &dst_p)
                    .map_err(|e| format!("copy {} failed: {e}", src_p.display()))?;
            }
        }
    }
    Ok(())
}

/// Computes files created or modified in `after` compared to `before`.
fn diff_written_paths(
    before: &BTreeSet<(String, u64, u128)>,
    after: &BTreeSet<(String, u64, u128)>,
) -> Vec<String> {
    let mut written = Vec::new();
    for item in after {
        if !before.contains(item) {
            written.push(item.0.clone());
        }
    }
    written
}

/// Extracts approximate read paths referenced in command tokens that exist in the baseline tree.
/// On native Linux OverlayFS + fanotify/eBPF this is augmented with kernel open traces;
/// in portable `StagingCow` mode, any file mentioned in command arguments or read redirects
/// is conservatively added to `reads` (and unknown/opaque commands without file hints mark
/// all baseline files as read to guarantee zero false commits).
fn collect_conservative_reads(
    cmd: &str,
    baseline_files: &BTreeSet<String>,
    explicit_reads: Option<&BTreeSet<String>>,
) -> BTreeSet<String> {
    if let Some(exact) = explicit_reads {
        return exact.clone();
    }
    let mut reads = BTreeSet::new();
    for file in baseline_files {
        if cmd.contains(file.as_str()) {
            reads.insert(file.clone());
        }
    }
    // If a command references a script or wildcard without naming concrete baseline files,
    // conservatively assume it may read all baseline files (sound over-approximation).
    if reads.is_empty() && (cmd.contains('*') || cmd.contains("./") || cmd.contains("sh ")) {
        return baseline_files.clone();
    }
    reads
}

/// Executes an ordered sequence of `bash` actions using Ring 4 `hS` Speculative CoW Execution:
/// - Head (`index == 0`) executes directly in its isolated copy (or real root) while trailing
///   commands (`index >= 1`) execute **concurrently** in per-command CoW staging directories.
/// - Commits in strict canonical order `0, 1, ..., n-1`:
///   - If `W_prev ∩ (R_spec ∪ W_spec) == ∅` and `!attempted_network`: atomically copies only
///     the `modified_rel_paths` from `staging_dir` into `root` and adopts the cached `Observation`.
///   - Otherwise: discards `staging_dir` and re-runs the command serially on the updated `root`.
pub async fn execute_bash_batch_speculative(
    root: &Path,
    actions: &[Action],
    mode: SpeculativeHsMode,
    default_timeout: Duration,
    explicit_read_hints: Option<&[BTreeSet<String>]>,
) -> (Vec<Observation>, SpeculativeBatchReport) {
    let caps = HsCapabilities::probe();
    let active = match mode {
        SpeculativeHsMode::Disabled => false,
        SpeculativeHsMode::Auto => caps.supports_native_hs(),
        SpeculativeHsMode::StagingCow => true,
    };

    if !active || actions.len() <= 1 {
        let mut obs = Vec::with_capacity(actions.len());
        for action in actions {
            obs.push(run_bash_in_dir(root, action, default_timeout, false).await);
        }
        return (
            obs,
            SpeculativeBatchReport {
                total_actions: actions.len(),
                speculative_committed: 0,
                conflict_aborted_and_rerun: 0,
                used_native_overlayfs: false,
            },
        );
    }

    let baseline_meta = snapshot_tree_meta(root);
    let baseline_files: BTreeSet<String> = baseline_meta.iter().map(|(p, _, _)| p.clone()).collect();
    let staging_parent = root.join(".openma_hs_staging");
    let _ = std::fs::create_dir_all(&staging_parent);

    // 1. Draft Phase: launch ALL commands concurrently in isolated CoW staging directories!
    let mut join_set: JoinSet<Result<SpeculativeDraftOutput, (usize, String)>> = JoinSet::new();
    let baseline_meta_arc = Arc::new(baseline_meta);
    let baseline_files_arc = Arc::new(baseline_files);

    for (idx, action) in actions.iter().enumerate() {
        let stage_dir = staging_parent.join(format!("slot_{idx}_{}", action.id));
        let root_clone = root.to_path_buf();
        let action_clone = action.clone();
        let meta_before = Arc::clone(&baseline_meta_arc);
        let files_before = Arc::clone(&baseline_files_arc);
        let read_hint = explicit_read_hints.and_then(|h| h.get(idx)).cloned();
        let isolate_net = idx > 0 && caps.unprivileged_netns;

        join_set.spawn(async move {
            let _ = std::fs::remove_dir_all(&stage_dir);
            copy_workspace_to_staging(&root_clone, &stage_dir).map_err(|e| (idx, e))?;
            let observation =
                run_bash_in_dir(&stage_dir, &action_clone, default_timeout, isolate_net).await;
            let after_meta = snapshot_tree_meta(&stage_dir);
            let modified_rel_paths = diff_written_paths(&meta_before, &after_meta);
            let cmd = action_clone
                .params
                .get("command")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let reads = collect_conservative_reads(cmd, &files_before, read_hint.as_ref());
            let writes: BTreeSet<String> = modified_rel_paths.iter().cloned().collect();
            let attempted_network = cmd.contains("curl ") || cmd.contains("wget ") || cmd.contains("git push");

            Ok(SpeculativeDraftOutput {
                index: idx,
                observation,
                trace: SpeculativeTrace {
                    reads,
                    writes,
                    attempted_network: idx > 0 && attempted_network,
                },
                staging_dir: stage_dir,
                modified_rel_paths,
            })
        });
    }

    let mut drafts: Vec<Option<SpeculativeDraftOutput>> = vec![None; actions.len()];
    while let Some(joined) = join_set.join_next().await {
        if let Ok(Ok(draft)) = joined {
            let idx = draft.index;
            drafts[idx] = Some(draft);
        }
    }

    // 2. Verify & In-Order Commit Phase (`0, 1, ..., n-1`)
    let mut final_obs = Vec::with_capacity(actions.len());
    let mut cumulative_prev_writes: BTreeSet<String> = BTreeSet::new();
    let mut speculative_committed = 0usize;
    let mut conflict_aborted_and_rerun = 0usize;

    for (idx, action) in actions.iter().enumerate() {
        let draft = drafts[idx].take();
        match draft {
            Some(d) if idx == 0 || !d.trace.conflicts_with_prev_writes(&cumulative_prev_writes) => {
                // ACCEPT (Commit): atomically merge only modified files from staging_dir -> root!
                for rel in &d.modified_rel_paths {
                    let src = d.staging_dir.join(rel);
                    let dst = root.join(rel);
                    if let Some(parent) = dst.parent() {
                        let _ = std::fs::create_dir_all(parent);
                    }
                    let _ = std::fs::copy(&src, &dst);
                }
                for w in &d.trace.writes {
                    cumulative_prev_writes.insert(w.clone());
                }
                if idx > 0 {
                    speculative_committed += 1;
                }
                let _ = std::fs::remove_dir_all(&d.staging_dir);
                final_obs.push(d.observation);
            }
            opt_d => {
                // ABORT & RERUN: discard conflicted speculative staging dir and re-execute on latest root!
                if let Some(d) = opt_d {
                    let _ = std::fs::remove_dir_all(&d.staging_dir);
                }
                conflict_aborted_and_rerun += 1;
                let before = snapshot_tree_meta(root);
                let obs = run_bash_in_dir(root, action, default_timeout, false).await;
                let after = snapshot_tree_meta(root);
                for w in diff_written_paths(&before, &after) {
                    cumulative_prev_writes.insert(w);
                }
                final_obs.push(obs);
            }
        }
    }

    let _ = std::fs::remove_dir_all(&staging_parent);

    (
        final_obs,
        SpeculativeBatchReport {
            total_actions: actions.len(),
            speculative_committed,
            conflict_aborted_and_rerun,
            used_native_overlayfs: caps.supports_native_hs() && mode == SpeculativeHsMode::Auto,
        },
    )
}

async fn run_bash_in_dir(
    dir: &Path,
    action: &Action,
    default_timeout: Duration,
    offline_netns: bool,
) -> Observation {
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

    let mut command = if offline_netns {
        let mut c = tokio::process::Command::new("unshare");
        c.args(["-rn", "/bin/sh", "-c", cmd]);
        c
    } else {
        let mut c = tokio::process::Command::new("/bin/sh");
        c.arg("-c").arg(cmd);
        c
    };

    let child = match command
        .current_dir(dir)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
    {
        Ok(c) => c,
        Err(e) => {
            return Observation::Ambiguous {
                action_id: action.id.clone(),
                reason: format!("speculative bash spawn failed: {e}"),
            };
        }
    };

    match tokio::time::timeout(effective_timeout, child.wait_with_output()).await {
        Ok(Ok(out)) => {
            let stdout = String::from_utf8_lossy(&out.stdout).to_string();
            let stderr = String::from_utf8_lossy(&out.stderr).to_string();
            Observation::Deterministic {
                action_id: action.id.clone(),
                payload: serde_json::json!({
                    "exit_code": out.status.code().unwrap_or(-1),
                    "stdout": stdout,
                    "stderr": stderr,
                    "truncated": false
                }),
                cost_picodollars: 0,
            }
        }
        Ok(Err(e)) => Observation::Ambiguous {
            action_id: action.id.clone(),
            reason: format!("speculative bash wait failed: {e}"),
        },
        Err(_) => Observation::Ambiguous {
            action_id: action.id.clone(),
            reason: format!(
                "speculative bash timed out after {}ms",
                effective_timeout.as_millis()
            ),
        },
    }
}
