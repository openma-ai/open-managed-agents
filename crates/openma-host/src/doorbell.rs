//! Optional volatile Pub/Sub fast-path doorbell for live SSE delivery.
//!
//! Truth ALWAYS lives in `session_events` and `session_threads`. Dropping or missing
//! any broadcast message is 100% safe because clients catch up via per-thread watermark vectors.

use std::collections::BTreeMap;

use openma_core::protocol::SessionEventRecord;
use tokio::sync::{RwLock, broadcast};

#[derive(Debug, Default)]
pub struct SessionDoorbell {
    channels: RwLock<BTreeMap<(String, String), broadcast::Sender<SessionEventRecord>>>,
}

impl SessionDoorbell {
    pub fn new() -> Self {
        Self::default()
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
        let tx = guard
            .entry(key)
            .or_insert_with(|| broadcast::channel(256).0);
        tx.subscribe()
    }

    pub async fn publish(&self, events: &[SessionEventRecord]) {
        if events.is_empty() {
            return;
        }
        let key = (events[0].workspace_id.clone(), events[0].session_id.clone());
        let guard = self.channels.read().await;
        if let Some(tx) = guard.get(&key) {
            for ev in events {
                let _ = tx.send(ev.clone());
            }
        }
    }
}
