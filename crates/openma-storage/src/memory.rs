//! Deterministic In-Memory Reference Oracle implementing `ThreadStoragePort`.
//!
//! Serves as the Slot 5 Differential Oracle against PostgreSQL, MySQL, SQLite, and Cloudflare D1.

use std::collections::{BTreeMap, BTreeSet};

use openma_core::protocol::{
    SessionEventRecord, SessionThreadHead, SessionThreadLease, SessionWatermarkVector,
};

use crate::{NewEventInput, StorageError, ThreadHeadPatch, ThreadKey, ThreadStoragePort};

type ScopeKey = (String, String, String);

fn scope(key: &ThreadKey) -> ScopeKey {
    (
        key.workspace_id.clone(),
        key.session_id.clone(),
        key.thread_id.clone(),
    )
}

#[derive(Debug, Default)]
pub struct InMemoryStorage {
    heads: BTreeMap<ScopeKey, SessionThreadHead>,
    leases: BTreeMap<ScopeKey, SessionThreadLease>,
    events: BTreeMap<ScopeKey, Vec<SessionEventRecord>>,
    event_ids: BTreeSet<(String, String, String)>,
    dedupe_keys: BTreeSet<(String, String, String)>,
}

impl InMemoryStorage {
    pub fn new() -> Self {
        Self::default()
    }

    fn verify_lease(&self, key: &ThreadKey, owner_id: &str, epoch: u64) -> Result<(), StorageError> {
        let lease = self
            .leases
            .get(&scope(key))
            .ok_or_else(|| StorageError::NotFound(format!("lease {}", key.thread_id)))?;
        if lease.epoch != epoch || lease.owner_id.as_deref() != Some(owner_id) {
            return Err(StorageError::LeaseFenceRejected {
                expected_epoch: epoch,
            });
        }
        Ok(())
    }

    fn stage_events(
        &self,
        key: &ThreadKey,
        start_seq: u64,
        inputs: &[NewEventInput],
    ) -> Result<Vec<SessionEventRecord>, StorageError> {
        let mut staged = Vec::with_capacity(inputs.len());
        let mut batch_ids = BTreeSet::new();
        let mut batch_dedupes = BTreeSet::new();
        for (i, item) in inputs.iter().enumerate() {
            let id_key = (
                key.workspace_id.clone(),
                key.session_id.clone(),
                item.event_id.clone(),
            );
            if self.event_ids.contains(&id_key) || !batch_ids.insert(id_key) {
                return Err(StorageError::Duplicate(format!("event_id {}", item.event_id)));
            }
            if let Some(dk) = &item.dedupe_key {
                let d_key = (key.workspace_id.clone(), key.session_id.clone(), dk.clone());
                if self.dedupe_keys.contains(&d_key) || !batch_dedupes.insert(d_key) {
                    return Err(StorageError::Duplicate(format!("dedupe_key {dk}")));
                }
            }
            staged.push(SessionEventRecord {
                workspace_id: key.workspace_id.clone(),
                session_id: key.session_id.clone(),
                thread_id: key.thread_id.clone(),
                thread_seq: start_seq + (i as u64) + 1,
                event_id: item.event_id.clone(),
                event_type: item.event_type.clone(),
                dedupe_key: item.dedupe_key.clone(),
                payload: item.payload.clone(),
                created_at_ms: item.created_at_ms,
            });
        }
        Ok(staged)
    }

    fn commit_staged(&mut self, key: &ThreadKey, staged: &[SessionEventRecord]) {
        let bucket = self.events.entry(scope(key)).or_default();
        for ev in staged {
            self.event_ids.insert((
                ev.workspace_id.clone(),
                ev.session_id.clone(),
                ev.event_id.clone(),
            ));
            if let Some(dk) = &ev.dedupe_key {
                self.dedupe_keys
                    .insert((ev.workspace_id.clone(), ev.session_id.clone(), dk.clone()));
            }
            bucket.push(ev.clone());
        }
    }
}

impl ThreadStoragePort for InMemoryStorage {
    fn ensure_thread(
        &mut self,
        key: &ThreadKey,
        now_ms: i64,
    ) -> Result<SessionThreadHead, StorageError> {
        let k = scope(key);
        let head = self
            .heads
            .entry(k.clone())
            .or_insert_with(|| {
                SessionThreadHead::initial(&key.workspace_id, &key.session_id, &key.thread_id, now_ms)
            })
            .clone();
        self.leases.entry(k).or_insert_with(|| SessionThreadLease {
            workspace_id: key.workspace_id.clone(),
            session_id: key.session_id.clone(),
            thread_id: key.thread_id.clone(),
            epoch: 0,
            owner_id: None,
            lease_expires_at_ms: 0,
            last_heartbeat_ms: 0,
        });
        Ok(head)
    }

    fn acquire_lease(
        &mut self,
        key: &ThreadKey,
        expected_epoch: u64,
        owner_id: &str,
        now_ms: i64,
        ttl_ms: i64,
    ) -> Result<SessionThreadLease, StorageError> {
        let lease = self
            .leases
            .get_mut(&scope(key))
            .ok_or_else(|| StorageError::NotFound(format!("lease {}", key.thread_id)))?;
        if lease.epoch != expected_epoch || lease.lease_expires_at_ms > now_ms {
            return Err(StorageError::CasConflict {
                entity: "session_thread_leases",
                detail: format!(
                    "expected epoch={expected_epoch} expired<={now_ms}, got epoch={} expires={}",
                    lease.epoch, lease.lease_expires_at_ms
                ),
            });
        }
        lease.epoch += 1;
        lease.owner_id = Some(owner_id.to_string());
        lease.lease_expires_at_ms = now_ms + ttl_ms;
        lease.last_heartbeat_ms = now_ms;
        Ok(lease.clone())
    }

    fn renew_lease(
        &mut self,
        key: &ThreadKey,
        epoch: u64,
        owner_id: &str,
        now_ms: i64,
        ttl_ms: i64,
    ) -> Result<SessionThreadLease, StorageError> {
        let lease = self
            .leases
            .get_mut(&scope(key))
            .ok_or_else(|| StorageError::NotFound(format!("lease {}", key.thread_id)))?;
        if lease.epoch != epoch || lease.owner_id.as_deref() != Some(owner_id) {
            return Err(StorageError::LeaseFenceRejected {
                expected_epoch: epoch,
            });
        }
        lease.lease_expires_at_ms = now_ms + ttl_ms;
        lease.last_heartbeat_ms = now_ms;
        Ok(lease.clone())
    }

    fn append_user_events(
        &mut self,
        key: &ThreadKey,
        expected_applied_seq: u64,
        events: &[NewEventInput],
        now_ms: i64,
    ) -> Result<(SessionThreadHead, Vec<SessionEventRecord>), StorageError> {
        let head = self
            .heads
            .get(&scope(key))
            .ok_or_else(|| StorageError::NotFound(format!("thread {}", key.thread_id)))?;
        if head.applied_seq != expected_applied_seq {
            return Err(StorageError::CasConflict {
                entity: "session_threads",
                detail: format!(
                    "expected applied_seq={expected_applied_seq}, got {}",
                    head.applied_seq
                ),
            });
        }
        let staged = self.stage_events(key, expected_applied_seq, events)?;
        let mut next_head = head.clone();
        next_head.applied_seq = expected_applied_seq + (staged.len() as u64);
        if events.iter().any(|e| e.is_user_input) {
            next_head.last_input_seq = next_head.applied_seq;
        }
        if next_head.phase == "idle" && next_head.has_unconsumed_input() {
            next_head.ready_kind = "immediate".to_string();
            next_head.wake_at_ms = Some(now_ms);
        }
        next_head.updated_at_ms = now_ms;

        // Atomic commit: both events and head update together.
        self.commit_staged(key, &staged);
        self.heads.insert(scope(key), next_head.clone());
        Ok((next_head, staged))
    }

    fn commit_runner_events(
        &mut self,
        key: &ThreadKey,
        owner_id: &str,
        epoch: u64,
        events: &[NewEventInput],
        patch: &ThreadHeadPatch,
    ) -> Result<(SessionThreadHead, Vec<SessionEventRecord>), StorageError> {
        self.verify_lease(key, owner_id, epoch)?;
        let head = self
            .heads
            .get(&scope(key))
            .ok_or_else(|| StorageError::NotFound(format!("thread {}", key.thread_id)))?;
        if head.applied_seq != patch.expected_applied_seq {
            return Err(StorageError::CasConflict {
                entity: "session_threads",
                detail: format!(
                    "expected applied_seq={}, got {}",
                    patch.expected_applied_seq, head.applied_seq
                ),
            });
        }
        let staged = self.stage_events(key, patch.expected_applied_seq, events)?;
        let mut next_head = head.clone();
        next_head.applied_seq = patch.expected_applied_seq + (staged.len() as u64);
        if let Some(s) = patch.next_settled_seq {
            next_head.settled_seq = s;
        }
        if let Some(cs) = patch.next_calls_settled_seq {
            next_head.calls_settled_seq = cs;
        }
        if let Some(ci) = patch.next_consumed_input_seq {
            next_head.consumed_input_seq = ci;
        }
        next_head.phase = patch.next_phase.clone();
        next_head.ready_kind = patch.next_ready_kind.clone();
        next_head.wake_at_ms = patch.next_wake_at_ms;
        next_head.open_calls_count = patch.next_open_calls_count;
        next_head.active_turn_id = patch.next_active_turn_id.clone();
        next_head.updated_at_ms = patch.now_ms;

        self.commit_staged(key, &staged);
        self.heads.insert(scope(key), next_head.clone());
        Ok((next_head, staged))
    }

    fn settle_thread(
        &mut self,
        key: &ThreadKey,
        owner_id: &str,
        epoch: u64,
        expected_applied_seq: u64,
        consumed_input_seq: u64,
        now_ms: i64,
    ) -> Result<SessionThreadHead, StorageError> {
        self.verify_lease(key, owner_id, epoch)?;
        let head = self
            .heads
            .get_mut(&scope(key))
            .ok_or_else(|| StorageError::NotFound(format!("thread {}", key.thread_id)))?;
        if head.applied_seq != expected_applied_seq {
            return Err(StorageError::CasConflict {
                entity: "session_threads",
                detail: format!(
                    "expected applied_seq={expected_applied_seq}, got {}",
                    head.applied_seq
                ),
            });
        }
        head.settled_seq = head.applied_seq;
        head.calls_settled_seq = head.applied_seq;
        head.consumed_input_seq = head.consumed_input_seq.max(consumed_input_seq);
        head.active_turn_id = None;
        head.phase = "idle".to_string();
        head.open_calls_count = 0;
        if head.has_unconsumed_input() {
            head.ready_kind = "immediate".to_string();
            head.wake_at_ms = Some(now_ms);
        } else {
            head.ready_kind = "none".to_string();
            head.wake_at_ms = None;
        }
        head.updated_at_ms = now_ms;
        let out = head.clone();
        if let Some(lease) = self.leases.get_mut(&scope(key)) {
            lease.owner_id = None;
            lease.lease_expires_at_ms = now_ms;
        }
        Ok(out)
    }

    fn list_thread_events(
        &self,
        key: &ThreadKey,
        after_seq: u64,
    ) -> Result<Vec<SessionEventRecord>, StorageError> {
        let list = self
            .events
            .get(&scope(key))
            .map(|v| {
                v.iter()
                    .filter(|e| e.thread_seq > after_seq)
                    .cloned()
                    .collect()
            })
            .unwrap_or_default();
        Ok(list)
    }

    fn list_session_delta(
        &self,
        workspace_id: &str,
        session_id: &str,
        watermarks: &SessionWatermarkVector,
    ) -> Result<Vec<SessionEventRecord>, StorageError> {
        let mut out = Vec::new();
        for ((ws, sess, tid), bucket) in &self.events {
            if ws == workspace_id && sess == session_id {
                let after = watermarks.seq_for(tid);
                for ev in bucket {
                    if ev.thread_seq > after {
                        out.push(ev.clone());
                    }
                }
            }
        }
        // Deterministic ordering by (created_at_ms, event_id), NEVER physical pk.
        out.sort_by(|a, b| {
            a.created_at_ms
                .cmp(&b.created_at_ms)
                .then_with(|| a.event_id.cmp(&b.event_id))
        });
        Ok(out)
    }

    fn read_head(&self, key: &ThreadKey) -> Result<SessionThreadHead, StorageError> {
        self.heads
            .get(&scope(key))
            .cloned()
            .ok_or_else(|| StorageError::NotFound(format!("thread {}", key.thread_id)))
    }
}
