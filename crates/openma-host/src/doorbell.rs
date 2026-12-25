//! Optional volatile Pub/Sub fast-path doorbell for live SSE delivery.
//!
//! Truth ALWAYS lives in `session_events` and `session_threads`. Dropping or missing
//! any broadcast message is 100% safe because clients catch up via per-thread watermark vectors.
//! Idle session channels with zero active subscribers are pruned automatically to prevent OOM.

use std::collections::BTreeMap;

#[cfg(feature = "bond-mcp")]
use async_trait::async_trait;
#[cfg(feature = "bond-mcp")]
use openma_bond_mcp::McpEventSink;
use openma_core::protocol::SessionEventRecord;
use tokio::sync::{RwLock, broadcast};

const DEFAULT_CHANNEL_CAPACITY: usize = 256;
const AUTO_PRUNE_THRESHOLD: usize = 128;

#[derive(Debug)]
pub struct SessionDoorbell {
    channels: RwLock<BTreeMap<(String, String), broadcast::Sender<SessionEventRecord>>>,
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
    ) -> broadcast::Receiver<SessionEventRecord> {
        let key = (workspace_id.to_string(), session_id.to_string());
        {
            let guard = self.channels.read().await;
            if let Some(tx) = guard.get(&key) {
                return tx.subscribe();
            }
        }
        let mut guard = self.channels.write().await;
        if guard.len() >= AUTO_PRUNE_THRESHOLD {
            guard.retain(|_, tx| tx.receiver_count() > 0);
        }
        let cap = self.capacity;
        let tx = guard
            .entry(key)
            .or_insert_with(|| broadcast::channel(cap).0);
        tx.subscribe()
    }

    pub async fn publish(&self, events: &[SessionEventRecord]) {
        if events.is_empty() {
            return;
        }
        let key = (events[0].workspace_id.clone(), events[0].session_id.clone());
        let should_prune = {
            let guard = self.channels.read().await;
            match guard.get(&key) {
                Some(tx) if tx.receiver_count() == 0 => true,
                Some(tx) => {
                    for ev in events {
                        let _ = tx.send(ev.clone());
                    }
                    false
                }
                None => false,
            }
        };
        if should_prune {
            let mut guard = self.channels.write().await;
            if guard
                .get(&key)
                .map(|tx| tx.receiver_count() == 0)
                .unwrap_or(false)
            {
                guard.remove(&key);
            }
        }
    }

    /// Removes all session channels that currently have zero active subscribers.
    pub async fn prune_idle(&self) -> usize {
        let mut guard = self.channels.write().await;
        let before = guard.len();
        guard.retain(|_, tx| tx.receiver_count() > 0);
        before.saturating_sub(guard.len())
    }

    pub async fn active_channel_count(&self) -> usize {
        self.channels.read().await.len()
    }
}

#[cfg(feature = "bond-mcp")]
#[async_trait]
impl McpEventSink for SessionDoorbell {
    async fn on_events_committed(&self, events: &[SessionEventRecord]) {
        self.publish(events).await;
    }
}
