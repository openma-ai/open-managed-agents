//! Decoupled Process / Sandbox Duplex Spawner boundary (`AcpProcessSpawner`).
//!
//! Isolates how an ACP child process is launched and reaped (local Tokio subprocess,
//! Mabox microVM duplex stream, remote E2B/Daytona sandbox, or in-memory test duplex)
//! from the ILVM-verified ACP client protocol engine (`runner.rs`).

use std::collections::BTreeMap;
use std::process::Stdio;
use std::time::Duration;

use async_trait::async_trait;
use tokio::io::{AsyncBufRead, AsyncWrite, BufReader};
use tokio::process::{Child, Command};

#[derive(Debug, Clone)]
pub struct AcpSpawnRequest {
    pub command: String,
    pub args: Vec<String>,
    pub cwd: String,
    pub env: BTreeMap<String, String>,
}

/// Handle responsible for deterministically terminating and reaping a spawned child process
/// (`INV_AHR_NO_ZOMBIE_CHILD`).
#[async_trait]
pub trait AcpChildReaper: Send + Sync {
    fn handle_label(&self) -> String;
    async fn terminate_and_reap(&mut self) -> Result<Option<i32>, String>;
}

/// Split full-duplex NDJSON stdio transport + deterministic reaper for an ACP child process.
pub struct SpawnedAcpChild {
    pub stdin: Box<dyn AsyncWrite + Unpin + Send>,
    pub stdout: Box<dyn AsyncBufRead + Unpin + Send>,
    pub reaper: Box<dyn AcpChildReaper>,
}

/// Pluggable host/sandbox spawner boundary.
#[async_trait]
pub trait AcpProcessSpawner: Send + Sync {
    async fn spawn(&self, req: &AcpSpawnRequest) -> Result<SpawnedAcpChild, String>;
}

struct TokioChildReaper {
    label: String,
    child: Option<Child>,
}

#[async_trait]
impl AcpChildReaper for TokioChildReaper {
    fn handle_label(&self) -> String {
        self.label.clone()
    }

    async fn terminate_and_reap(&mut self) -> Result<Option<i32>, String> {
        let Some(mut child) = self.child.take() else {
            return Ok(None);
        };
        if let Ok(Some(status)) = child.try_wait() {
            return Ok(status.code());
        }
        // Wait briefly for graceful EOF exit before force-killing.
        if let Ok(Ok(status)) = tokio::time::timeout(Duration::from_millis(250), child.wait()).await
        {
            return Ok(status.code());
        }
        let _ = child.start_kill();
        match tokio::time::timeout(Duration::from_secs(3), child.wait()).await {
            Ok(Ok(status)) => Ok(status.code()),
            Ok(Err(err)) => Err(format!("failed waiting on reaped ACP child: {err}")),
            Err(_) => Err("timed out reaping ACP child after kill".to_string()),
        }
    }
}

/// Default local OS / container subprocess spawner (`kill_on_drop(true)`).
#[derive(Debug, Default, Clone)]
pub struct LocalProcessSpawner;

#[async_trait]
impl AcpProcessSpawner for LocalProcessSpawner {
    async fn spawn(&self, req: &AcpSpawnRequest) -> Result<SpawnedAcpChild, String> {
        let mut cmd = Command::new(&req.command);
        cmd.args(&req.args)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true);
        if !req.cwd.trim().is_empty() {
            cmd.current_dir(&req.cwd);
        }
        for (k, v) in &req.env {
            cmd.env(k, v);
        }

        let mut child = cmd
            .spawn()
            .map_err(|e| format!("failed to spawn ACP child `{}`: {e}", req.command))?;
        let pid_label = child
            .id()
            .map(|p| format!("pid:{p}"))
            .unwrap_or_else(|| "pid:unknown".to_string());
        let stdin = child
            .stdin
            .take()
            .ok_or_else(|| "ACP child stdin pipe unavailable".to_string())?;
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| "ACP child stdout pipe unavailable".to_string())?;

        Ok(SpawnedAcpChild {
            stdin: Box::new(stdin),
            stdout: Box::new(BufReader::new(stdout)),
            reaper: Box::new(TokioChildReaper {
                label: pid_label,
                child: Some(child),
            }),
        })
    }
}
