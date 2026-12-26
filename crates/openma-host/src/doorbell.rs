//! Optional volatile Pub/Sub fast-path doorbell for live SSE delivery.
//!
//! Truth ALWAYS lives in `session_events` and `session_threads`. Dropping or missing
//! any broadcast message is 100% safe because clients catch up via per-thread watermark vectors.
//!
//! Both canonical committed `SessionEventRecord`s and best-effort ephemeral CMA preview frames
//! (`event_start` / `event_delta`, fenced by monotonic `lease epoch`) share a single FIFO
//! broadcast channel per `(workspace_id, session_id)` so `event_start` -> `event_delta` ->
//! canonical `agent.message` -> `span.model_request_end` never invert order.
//! Idle session channels with zero active subscribers are pruned automatically to prevent OOM.

use std::collections::BTreeMap;
use std::sync::RwLock;

#[cfg(feature = "bond-mcp")]
use async_trait::async_trait;
#[cfg(feature = "bond-mcp")]
use openma_bond_mcp::McpEventSink;
use openma_core::protocol::SessionEventRecord;
use tokio::sync::broadcast;

const DEFAULT_CHANNEL_CAPACITY: usize = 1024;
const AUTO_PRUNE_THRESHOLD: usize = 128;

/// Official CMA `event_deltas[]` stream kinds (`@anthropic-ai/sdk@1.17.0`, `managed-agents-2026-04-01`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum CmaDeltaStreamKind {
    AgentMessage,
    AgentThinking,
}

impl CmaDeltaStreamKind {
    pub fn parse(raw: &str) -> Option<Self> {
        match raw.trim() {
            "agent.message" => Some(Self::AgentMessage),
            "agent.thinking" => Some(Self::AgentThinking),
            _ => None,
        }
    }

    pub const fn as_str(self) -> &'static str {
        match self {
            Self::AgentMessage => "agent.message",
            Self::AgentThinking => "agent.thinking",
        }
    }
}

/// Best-effort ephemeral CMA preview frame (`event_start` or `event_delta`).
/// NEVER written to SQL `session_events`; fenced by monotonic `epoch` so stale/evicted
/// controllers cannot inject preview tokens into a newer turn.
#[derive(Debug, Clone)]
pub struct EphemeralPreviewFrame {
    pub workspace_id: String,
    pub session_id: String,
    pub thread_id: String,
    pub epoch: u64,
    pub stream_kind: CmaDeltaStreamKind,
    /// SSE `event:` line (`"event_start"` or `"event_delta"`).
    pub sse_event: &'static str,
    /// Official CMA JSON body for `event_start` / `event_delta`.
    pub payload: serde_json::Value,
}

/// Single FIFO broadcast unit delivered over `SessionDoorbell`.
#[derive(Debug, Clone)]
pub enum DoorbellFrame {
    Canonical(SessionEventRecord),
    Ephemeral(EphemeralPreviewFrame),
}

#[derive(Debug)]
pub struct SessionDoorbell {
    channels: RwLock<BTreeMap<(String, String), broadcast::Sender<DoorbellFrame>>>,
    capacity: usize,
}

impl Default for SessionDoorbell {
    fn default() -> Self {
        Self::with_capacity(DEFAULT_CHANNEL_CAPACITY)
    }
}

impl SessionDoorbell {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn with_capacity(capacity: usize) -> Self {
        Self {
            channels: RwLock::new(BTreeMap::new()),
            capacity: capacity.max(8),
        }
    }

    pub async fn subscribe(
        &self,
        workspace_id: &str,
        session_id: &str,
    ) -> broadcast::Receiver<DoorbellFrame> {
        let key = (workspace_id.to_string(), session_id.to_string());
        {
            let guard = self.channels.read().unwrap_or_else(|e| e.into_inner());
            if let Some(tx) = guard.get(&key) {
                return tx.subscribe();
            }
        }
        let mut guard = self.channels.write().unwrap_or_else(|e| e.into_inner());
        if guard.len() >= AUTO_PRUNE_THRESHOLD {
            guard.retain(|_, tx| tx.receiver_count() > 0);
        }
        let cap = self.capacity;
        let tx = guard
            .entry(key)
            .or_insert_with(|| broadcast::channel(cap).0);
        tx.subscribe()
    }

    fn send_frames_sync(&self, workspace_id: &str, session_id: &str, frames: &[DoorbellFrame]) {
        if frames.is_empty() {
            return;
        }
        let key = (workspace_id.to_string(), session_id.to_string());
        let should_prune = {
            let guard = self.channels.read().unwrap_or_else(|e| e.into_inner());
            match guard.get(&key) {
                Some(tx) if tx.receiver_count() == 0 => true,
                Some(tx) => {
                    for frame in frames {
                        let _ = tx.send(frame.clone());
                    }
                    false
                }
                None => false,
            }
        };
        if should_prune {
            let mut guard = self.channels.write().unwrap_or_else(|e| e.into_inner());
            if guard
                .get(&key)
                .map(|tx| tx.receiver_count() == 0)
                .unwrap_or(false)
            {
                guard.remove(&key);
            }
        }
    }

    /// Publishes committed canonical EventLog records in strict FIFO order.
    pub async fn publish(&self, events: &[SessionEventRecord]) {
        if events.is_empty() {
            return;
        }
        let frames: Vec<DoorbellFrame> = events
            .iter()
            .cloned()
            .map(DoorbellFrame::Canonical)
            .collect();
        self.send_frames_sync(&events[0].workspace_id, &events[0].session_id, &frames);
    }

    /// Synchronously publishes an epoch-fenced ephemeral CMA preview frame (`event_start` /
    /// `event_delta`) directly from synchronous streaming callbacks (`on_delta`), preserving
    /// strict total FIFO order relative to subsequent canonical commits.
    pub fn publish_ephemeral(&self, frame: EphemeralPreviewFrame) {
        let ws = frame.workspace_id.clone();
        let sid = frame.session_id.clone();
        self.send_frames_sync(&ws, &sid, &[DoorbellFrame::Ephemeral(frame)]);
    }

    /// Removes all session channels that currently have zero active subscribers.
    pub async fn prune_idle(&self) -> usize {
        let mut guard = self.channels.write().unwrap_or_else(|e| e.into_inner());
        let before = guard.len();
        guard.retain(|_, tx| tx.receiver_count() > 0);
        before.saturating_sub(guard.len())
    }

    pub async fn active_channel_count(&self) -> usize {
        self.channels.read().unwrap_or_else(|e| e.into_inner()).len()
    }
}

#[cfg(feature = "bond-mcp")]
#[async_trait]
impl McpEventSink for SessionDoorbell {
    async fn on_events_committed(&self, events: &[SessionEventRecord]) {
        self.publish(events).await;
    }
}
