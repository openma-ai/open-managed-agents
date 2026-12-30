//! Decoupled Workspace Port (`AcpWorkspacePort`) serving child-initiated ACP `fs/*`,
//! `terminal/*`, native session checkpoint state, and read-only MCP receipt files.
//!
//! Enforces strict workspace-root confinement (blocking `..` traversal escapes fail-closed)
//! and automatic reaping of any child-created terminals on turn teardown.

use std::collections::BTreeMap;
use std::path::{Component, Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use async_trait::async_trait;
use serde_json::Value;
use tokio::io::AsyncReadExt;
use tokio::process::{Child, Command};
use tokio::sync::Mutex;

#[derive(Debug, Clone)]
pub struct AcpTerminalResult {
    pub exit_code: i32,
    pub output: String,
}

/// Narrow workspace filesystem & terminal boundary plugged into `AcpHarnessRunnerService`.
#[async_trait]
pub trait AcpWorkspacePort: Send + Sync {
    fn root_display(&self) -> String;

    async fn read_text_file(
        &self,
        path: &str,
        line: Option<u64>,
        limit: Option<u64>,
    ) -> Result<String, String>;

    async fn write_text_file(&self, path: &str, content: &str) -> Result<usize, String>;

    async fn terminal_create(
        &self,
        command: &str,
        args: &[String],
        cwd: Option<&str>,
    ) -> Result<String, String>;

    async fn terminal_wait_for_exit(
        &self,
        terminal_id: &str,
        timeout: Duration,
    ) -> Result<i32, String>;

    async fn terminal_output(&self, terminal_id: &str) -> Result<String, String>;

    async fn terminal_kill(&self, terminal_id: &str) -> Result<(), String>;

    async fn terminal_release(&self, terminal_id: &str) -> Result<(), String>;

    async fn cleanup_all_terminals(&self);

    async fn read_state_json(&self, rel_path: &str) -> Result<Option<Value>, String>;

    async fn write_state_json(&self, rel_path: &str, value: &Value) -> Result<(), String>;

    async fn write_readonly_json(&self, rel_path: &str, value: &Value) -> Result<(), String>;
}

struct ManagedTerminal {
    child: Option<Child>,
    stdout_task: Option<tokio::task::JoinHandle<String>>,
    collected_output: String,
    exit_code: Option<i32>,
}

/// Default local filesystem & subprocess workspace port confined strictly inside `root`.
pub struct LocalWorkspacePort {
    root: PathBuf,
    next_term_id: AtomicU64,
    terminals: Mutex<BTreeMap<String, ManagedTerminal>>,
}

impl LocalWorkspacePort {
    pub fn new(root: PathBuf) -> Self {
        Self {
            root,
            next_term_id: AtomicU64::new(1),
            terminals: Mutex::new(BTreeMap::new()),
        }
    }

    fn resolve_confined_path(&self, raw_path: &str) -> Result<PathBuf, String> {
        let trimmed = raw_path.trim();
        if trimmed.is_empty() {
            return Err("workspace path cannot be empty".to_string());
        }
        let candidate = Path::new(trimmed);
        let root_canon = std::fs::canonicalize(&self.root).unwrap_or_else(|_| self.root.clone());

        let joined = if candidate.is_absolute() {
            if let Ok(stripped) = candidate.strip_prefix(&root_canon) {
                root_canon.join(stripped)
            } else if let Ok(stripped) = candidate.strip_prefix(&self.root) {
                root_canon.join(stripped)
            } else {
                return Err(format!(
                    "path `{raw_path}` escapes sandbox workspace root `{}`",
                    root_canon.display()
                ));
            }
        } else {
            root_canon.join(candidate)
        };

        // Normalize lexical components and reject any `..` escape outside `root_canon`.
        let mut normalized = PathBuf::new();
        for comp in joined.components() {
            match comp {
                Component::ParentDir => {
                    if !normalized.pop() || !normalized.starts_with(&root_canon) {
                        return Err(format!(
                            "path traversal `{raw_path}` escapes sandbox workspace root"
                        ));
                    }
                }
                Component::CurDir => {}
                other => normalized.push(other.as_os_str()),
            }
        }
        if !normalized.starts_with(&root_canon) {
            return Err(format!(
                "path `{raw_path}` escapes sandbox workspace root"
            ));
        }
        Ok(normalized)
    }
}

#[async_trait]
impl AcpWorkspacePort for LocalWorkspacePort {
    fn root_display(&self) -> String {
        self.root.display().to_string()
    }

    async fn read_text_file(
        &self,
        path: &str,
        line: Option<u64>,
        limit: Option<u64>,
    ) -> Result<String, String> {
        let target = self.resolve_confined_path(path)?;
        let content = tokio::fs::read_to_string(&target)
            .await
            .map_err(|e| format!("failed reading `{path}`: {e}"))?;
        if line.is_none() && limit.is_none() {
            return Ok(content);
        }
        let start_idx = line.unwrap_or(1).saturating_sub(1) as usize;
        let max_lines = limit.unwrap_or(u64::MAX) as usize;
        let sliced: Vec<&str> = content
            .lines()
            .skip(start_idx)
            .take(max_lines)
            .collect();
        Ok(sliced.join("\n"))
    }

    async fn write_text_file(&self, path: &str, content: &str) -> Result<usize, String> {
        let target = self.resolve_confined_path(path)?;
        if let Some(parent) = target.parent() {
            tokio::fs::create_dir_all(parent)
                .await
                .map_err(|e| format!("failed creating parent directory: {e}"))?;
        }
        tokio::fs::write(&target, content)
            .await
            .map_err(|e| format!("failed writing `{path}`: {e}"))?;
        Ok(content.len())
    }

    async fn terminal_create(
        &self,
        command: &str,
        args: &[String],
        cwd: Option<&str>,
    ) -> Result<String, String> {
        let work_dir = match cwd.map(str::trim).filter(|s| !s.is_empty()) {
            Some(c) => self.resolve_confined_path(c)?,
            None => self.root.clone(),
        };
        let mut cmd = Command::new(command);
        cmd.args(args)
            .current_dir(work_dir)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        let mut child = cmd
            .spawn()
            .map_err(|e| format!("failed to spawn terminal `{command}`: {e}"))?;
        let mut stdout = child.stdout.take();
        let mut stderr = child.stderr.take();
        let out_task = tokio::spawn(async move {
            let mut out = String::new();
            if let Some(mut s) = stdout.take() {
                let mut buf = Vec::new();
                let _ = s.read_to_end(&mut buf).await;
                out.push_str(&String::from_utf8_lossy(&buf));
            }
            if let Some(mut e) = stderr.take() {
                let mut buf = Vec::new();
                let _ = e.read_to_end(&mut buf).await;
                if !buf.is_empty() {
                    if !out.is_empty() && !out.ends_with('\n') {
                        out.push('\n');
                    }
                    out.push_str(&String::from_utf8_lossy(&buf));
                }
            }
            out
        });

        let id = format!(
            "term_{}",
            self.next_term_id.fetch_add(1, Ordering::Relaxed)
        );
        self.terminals.lock().await.insert(
            id.clone(),
            ManagedTerminal {
                child: Some(child),
                stdout_task: Some(out_task),
                collected_output: String::new(),
                exit_code: None,
            },
        );
        Ok(id)
    }

    async fn terminal_wait_for_exit(
        &self,
        terminal_id: &str,
        timeout: Duration,
    ) -> Result<i32, String> {
        let mut child_opt = {
            let mut guard = self.terminals.lock().await;
            let Some(term) = guard.get_mut(terminal_id) else {
                return Err(format!("unknown terminal `{terminal_id}`"));
            };
            if let Some(code) = term.exit_code {
                return Ok(code);
            }
            term.child.take()
        };

        let code = if let Some(ref mut child) = child_opt {
            match tokio::time::timeout(timeout, child.wait()).await {
                Ok(Ok(status)) => status.code().unwrap_or(0),
                Ok(Err(e)) => return Err(format!("terminal wait failed: {e}")),
                Err(_) => {
                    let _ = child.start_kill();
                    let _ = child.wait().await;
                    124
                }
            }
        } else {
            0
        };

        let mut guard = self.terminals.lock().await;
        if let Some(term) = guard.get_mut(terminal_id) {
            term.exit_code = Some(code);
            if let Some(task) = term.stdout_task.take()
                && let Ok(text) = task.await
            {
                term.collected_output = text;
            }
        }
        Ok(code)
    }

    async fn terminal_output(&self, terminal_id: &str) -> Result<String, String> {
        let mut guard = self.terminals.lock().await;
        let Some(term) = guard.get_mut(terminal_id) else {
            return Err(format!("unknown terminal `{terminal_id}`"));
        };
        if let Some(task) = term.stdout_task.take()
            && let Ok(Ok(text)) = tokio::time::timeout(Duration::from_millis(200), task).await
        {
            term.collected_output = text;
        }
        Ok(term.collected_output.clone())
    }

    async fn terminal_kill(&self, terminal_id: &str) -> Result<(), String> {
        let mut guard = self.terminals.lock().await;
        if let Some(term) = guard.get_mut(terminal_id)
            && let Some(ref mut child) = term.child
        {
            let _ = child.start_kill();
        }
        Ok(())
    }

    async fn terminal_release(&self, terminal_id: &str) -> Result<(), String> {
        let removed = self.terminals.lock().await.remove(terminal_id);
        if let Some(mut term) = removed {
            if let Some(mut child) = term.child.take() {
                let _ = child.start_kill();
                let _ = tokio::time::timeout(Duration::from_millis(250), child.wait()).await;
            }
            if let Some(task) = term.stdout_task.take() {
                task.abort();
            }
        }
        Ok(())
    }

    async fn cleanup_all_terminals(&self) {
        let drained: Vec<ManagedTerminal> = {
            let mut guard = self.terminals.lock().await;
            let keys: Vec<String> = guard.keys().cloned().collect();
            keys.into_iter().filter_map(|k| guard.remove(&k)).collect()
        };
        for mut term in drained {
            if let Some(mut child) = term.child.take() {
                let _ = child.start_kill();
                let _ = tokio::time::timeout(Duration::from_millis(250), child.wait()).await;
            }
            if let Some(task) = term.stdout_task.take() {
                task.abort();
            }
        }
    }

    async fn read_state_json(&self, rel_path: &str) -> Result<Option<Value>, String> {
        let target = self.resolve_confined_path(rel_path)?;
        match tokio::fs::read_to_string(&target).await {
            Ok(raw) => serde_json::from_str(&raw)
                .map(Some)
                .map_err(|e| format!("invalid state JSON `{rel_path}`: {e}")),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(e) => Err(format!("failed reading state `{rel_path}`: {e}")),
        }
    }

    async fn write_state_json(&self, rel_path: &str, value: &Value) -> Result<(), String> {
        let target = self.resolve_confined_path(rel_path)?;
        if let Some(parent) = target.parent() {
            tokio::fs::create_dir_all(parent)
                .await
                .map_err(|e| format!("failed creating state dir: {e}"))?;
        }
        let body = serde_json::to_string_pretty(value)
            .map_err(|e| format!("failed serializing state JSON: {e}"))?;
        tokio::fs::write(&target, body)
            .await
            .map_err(|e| format!("failed writing state `{rel_path}`: {e}"))
    }

    async fn write_readonly_json(&self, rel_path: &str, value: &Value) -> Result<(), String> {
        let target = self.resolve_confined_path(rel_path)?;
        if let Some(parent) = target.parent() {
            tokio::fs::create_dir_all(parent)
                .await
                .map_err(|e| format!("failed creating receipt dir: {e}"))?;
        }
        // If an older read-only receipt exists, remove it before writing the refreshed snapshot.
        if tokio::fs::metadata(&target).await.is_ok() {
            let _ = tokio::fs::remove_file(&target).await;
        }
        let body = serde_json::to_string_pretty(value)
            .map_err(|e| format!("failed serializing receipt JSON: {e}"))?;
        tokio::fs::write(&target, body)
            .await
            .map_err(|e| format!("failed writing receipt `{rel_path}`: {e}"))?;
        if let Ok(meta) = tokio::fs::metadata(&target).await {
            let mut perms = meta.permissions();
            perms.set_readonly(true);
            let _ = tokio::fs::set_permissions(&target, perms).await;
        }
        Ok(())
    }
}
