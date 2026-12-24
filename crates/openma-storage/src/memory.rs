//! Deterministic In-Memory Reference Oracle implementing `StoragePort`.
//!
//! Serves as the Slot 5 Differential Oracle against PostgreSQL, MySQL, SQLite, and Cloudflare D1.

use std::collections::{BTreeMap, BTreeSet};
use std::sync::RwLock;

use async_trait::async_trait;
use openma_core::protocol::{
    AgentRecord, BondRecord, CredentialRecord, SessionEventRecord, SessionRecord,
    SessionThreadHead, SessionThreadLease, SessionWatermarkVector, VaultRecord,
};

use crate::{NewEventInput, StorageError, StoragePort, ThreadHeadPatch, ThreadKey};

type ScopeKey = (String, String, String);

fn scope(key: &ThreadKey) -> ScopeKey {
    (
        key.workspace_id.clone(),
        key.session_id.clone(),
        key.thread_id.clone(),
    )
}

#[derive(Debug, Default)]
struct InnerState {
    heads: BTreeMap<ScopeKey, SessionThreadHead>,
    leases: BTreeMap<ScopeKey, SessionThreadLease>,
    events: BTreeMap<ScopeKey, Vec<SessionEventRecord>>,
    event_ids: BTreeSet<(String, String, String)>,
    dedupe_keys: BTreeSet<(String, String, String)>,
    agents: BTreeMap<(String, String), AgentRecord>,
    sessions: BTreeMap<(String, String), SessionRecord>,
    bonds: BTreeMap<(String, String), BondRecord>,
    kv_entries: BTreeMap<(String, String), (serde_json::Value, i64)>,
    vaults: BTreeMap<(String, String), VaultRecord>,
    credentials: BTreeMap<(String, String, String), CredentialRecord>,
}

impl InnerState {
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

#[derive(Debug, Default)]
pub struct InMemoryStorage {
    inner: RwLock<InnerState>,
}

impl InMemoryStorage {
    pub fn new() -> Self {
        Self::default()
    }
}

#[async_trait]
impl StoragePort for InMemoryStorage {
    async fn ensure_thread(
        &self,
        key: &ThreadKey,
        now_ms: i64,
    ) -> Result<SessionThreadHead, StorageError> {
        let mut guard = self.inner.write().unwrap_or_else(|e| e.into_inner());
        let k = scope(key);
        let head = guard
            .heads
            .entry(k.clone())
            .or_insert_with(|| {
                SessionThreadHead::initial(&key.workspace_id, &key.session_id, &key.thread_id, now_ms)
            })
            .clone();
        guard.leases.entry(k).or_insert_with(|| SessionThreadLease {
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

    async fn acquire_lease(
        &self,
        key: &ThreadKey,
        expected_epoch: u64,
        owner_id: &str,
        now_ms: i64,
        ttl_ms: i64,
    ) -> Result<SessionThreadLease, StorageError> {
        let mut guard = self.inner.write().unwrap_or_else(|e| e.into_inner());
        let lease = guard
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

    async fn renew_lease(
        &self,
        key: &ThreadKey,
        epoch: u64,
        owner_id: &str,
        now_ms: i64,
        ttl_ms: i64,
    ) -> Result<SessionThreadLease, StorageError> {
        let mut guard = self.inner.write().unwrap_or_else(|e| e.into_inner());
        let lease = guard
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

    async fn append_user_events(
        &self,
        key: &ThreadKey,
        expected_applied_seq: u64,
        events: &[NewEventInput],
        now_ms: i64,
    ) -> Result<(SessionThreadHead, Vec<SessionEventRecord>), StorageError> {
        let mut guard = self.inner.write().unwrap_or_else(|e| e.into_inner());
        let head = guard
            .heads
            .get(&scope(key))
            .ok_or_else(|| StorageError::NotFound(format!("thread {}", key.thread_id)))?
            .clone();
        if head.applied_seq != expected_applied_seq {
            return Err(StorageError::CasConflict {
                entity: "session_threads",
                detail: format!(
                    "expected applied_seq={expected_applied_seq}, got {}",
                    head.applied_seq
                ),
            });
        }
        let staged = guard.stage_events(key, expected_applied_seq, events)?;
        let mut next_head = head;
        next_head.applied_seq = expected_applied_seq + (staged.len() as u64);
        let closed_calls: u64 = events.iter().filter(|inp| inp.closes_open_call()).count() as u64;
        if let Some(last_user) = staged
            .iter()
            .zip(events.iter())
            .filter(|(_, inp)| inp.is_user_input)
            .map(|(ev, _)| ev.thread_seq)
            .next_back()
        {
            next_head.last_input_seq = next_head.last_input_seq.max(last_user);
        }
        if next_head.phase == "requires_action" && closed_calls > 0 {
            next_head.open_calls_count = next_head.open_calls_count.saturating_sub(closed_calls);
            if next_head.open_calls_count == 0 {
                next_head.phase = "idle".to_string();
                next_head.ready_kind = "immediate".to_string();
                next_head.wake_at_ms = Some(now_ms);
            }
        } else {
            if closed_calls > 0 {
                next_head.open_calls_count = next_head.open_calls_count.saturating_sub(closed_calls);
            }
            if next_head.phase == "idle" && next_head.has_unconsumed_input() {
                next_head.ready_kind = "immediate".to_string();
                next_head.wake_at_ms = Some(now_ms);
            }
        }
        next_head.updated_at_ms = now_ms;

        guard.commit_staged(key, &staged);
        guard.heads.insert(scope(key), next_head.clone());
        Ok((next_head, staged))
    }

    async fn commit_runner_events(
        &self,
        key: &ThreadKey,
        owner_id: &str,
        epoch: u64,
        events: &[NewEventInput],
        patch: &ThreadHeadPatch,
    ) -> Result<(SessionThreadHead, Vec<SessionEventRecord>), StorageError> {
        let mut guard = self.inner.write().unwrap_or_else(|e| e.into_inner());
        guard.verify_lease(key, owner_id, epoch)?;
        let head = guard
            .heads
            .get(&scope(key))
            .ok_or_else(|| StorageError::NotFound(format!("thread {}", key.thread_id)))?
            .clone();
        if head.applied_seq != patch.expected_applied_seq {
            return Err(StorageError::CasConflict {
                entity: "session_threads",
                detail: format!(
                    "expected applied_seq={}, got {}",
                    patch.expected_applied_seq, head.applied_seq
                ),
            });
        }
        let staged = guard.stage_events(key, patch.expected_applied_seq, events)?;
        let mut next_head = head;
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

        guard.commit_staged(key, &staged);
        guard.heads.insert(scope(key), next_head.clone());
        Ok((next_head, staged))
    }

    async fn settle_thread(
        &self,
        key: &ThreadKey,
        owner_id: &str,
        epoch: u64,
        expected_applied_seq: u64,
        consumed_input_seq: u64,
        now_ms: i64,
    ) -> Result<SessionThreadHead, StorageError> {
        let mut guard = self.inner.write().unwrap_or_else(|e| e.into_inner());
        guard.verify_lease(key, owner_id, epoch)?;
        let head = guard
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
        if let Some(lease) = guard.leases.get_mut(&scope(key)) {
            lease.owner_id = None;
            lease.lease_expires_at_ms = now_ms;
            lease.last_heartbeat_ms = now_ms;
        }
        Ok(out)
    }

    async fn park_thread_for_calls(
        &self,
        key: &ThreadKey,
        owner_id: &str,
        epoch: u64,
        expected_applied_seq: u64,
        consumed_input_seq: u64,
        open_calls_count: u64,
        now_ms: i64,
    ) -> Result<SessionThreadHead, StorageError> {
        let mut guard = self.inner.write().unwrap_or_else(|e| e.into_inner());
        guard.verify_lease(key, owner_id, epoch)?;
        let head = guard
            .heads
            .get_mut(&scope(key))
            .ok_or_else(|| StorageError::NotFound(format!("thread {}", key.thread_id)))?;
        if head.applied_seq != expected_applied_seq {
            return Err(StorageError::CasConflict {
                entity: "session_threads",
                detail: format!(
                    "park_thread_for_calls expected applied_seq={expected_applied_seq}, got {}",
                    head.applied_seq
                ),
            });
        }
        head.consumed_input_seq = head.consumed_input_seq.max(consumed_input_seq);
        head.phase = "requires_action".to_string();
        head.ready_kind = "none".to_string();
        head.wake_at_ms = None;
        head.open_calls_count = open_calls_count.max(1);
        head.active_turn_id = None;
        head.updated_at_ms = now_ms;
        let out = head.clone();
        if let Some(lease) = guard.leases.get_mut(&scope(key)) {
            lease.owner_id = None;
            lease.lease_expires_at_ms = now_ms;
            lease.last_heartbeat_ms = now_ms;
        }
        Ok(out)
    }

    async fn list_thread_events(
        &self,
        key: &ThreadKey,
        after_seq: u64,
    ) -> Result<Vec<SessionEventRecord>, StorageError> {
        let guard = self.inner.read().unwrap_or_else(|e| e.into_inner());
        let list = guard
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

    async fn list_session_delta(
        &self,
        workspace_id: &str,
        session_id: &str,
        watermarks: &SessionWatermarkVector,
    ) -> Result<Vec<SessionEventRecord>, StorageError> {
        let guard = self.inner.read().unwrap_or_else(|e| e.into_inner());
        let mut tagged: Vec<(i64, SessionEventRecord)> = Vec::new();
        for ((ws, sess, tid), bucket) in &guard.events {
            if ws == workspace_id && sess == session_id {
                let after = watermarks.seq_for(tid);
                let mut eff_ts = i64::MIN;
                for ev in bucket {
                    if ev.thread_seq > after {
                        eff_ts = eff_ts.max(ev.created_at_ms);
                        tagged.push((eff_ts, ev.clone()));
                    }
                }
            }
        }
        tagged.sort_by(|(ta, a), (tb, b)| {
            ta.cmp(tb)
                .then_with(|| a.thread_id.cmp(&b.thread_id))
                .then_with(|| a.thread_seq.cmp(&b.thread_seq))
                .then_with(|| a.event_id.cmp(&b.event_id))
        });
        Ok(tagged.into_iter().map(|(_, ev)| ev).collect())
    }

    async fn read_head(&self, key: &ThreadKey) -> Result<SessionThreadHead, StorageError> {
        let guard = self.inner.read().unwrap_or_else(|e| e.into_inner());
        guard
            .heads
            .get(&scope(key))
            .cloned()
            .ok_or_else(|| StorageError::NotFound(format!("thread {}", key.thread_id)))
    }

    async fn list_ready_threads(
        &self,
        now_ms: i64,
        limit: usize,
    ) -> Result<Vec<(ThreadKey, SessionThreadHead, u64)>, StorageError> {
        let guard = self.inner.read().unwrap_or_else(|e| e.into_inner());
        let mut items: Vec<(i64, ThreadKey, SessionThreadHead, u64)> = guard
            .heads
            .iter()
            .filter_map(|(k, head)| {
                let wake = head.wake_at_ms?;
                if head.ready_kind == "none" || wake > now_ms {
                    return None;
                }
                let lease = guard.leases.get(k)?;
                if lease.lease_expires_at_ms > now_ms {
                    return None;
                }
                Some((
                    wake,
                    ThreadKey::new(&head.workspace_id, &head.session_id, &head.thread_id),
                    head.clone(),
                    lease.epoch,
                ))
            })
            .collect();
        items.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| a.1.thread_id.cmp(&b.1.thread_id)));
        items.truncate(limit);
        Ok(items
            .into_iter()
            .map(|(_, key, head, epoch)| (key, head, epoch))
            .collect())
    }

    async fn create_agent(&self, agent: AgentRecord) -> Result<AgentRecord, StorageError> {
        let mut guard = self.inner.write().unwrap_or_else(|e| e.into_inner());
        let key = (agent.workspace_id.clone(), agent.agent_id.clone());
        if guard.agents.contains_key(&key) {
            return Err(StorageError::Duplicate(format!("agent {}", agent.agent_id)));
        }
        guard.agents.insert(key, agent.clone());
        Ok(agent)
    }

    async fn get_agent(
        &self,
        workspace_id: &str,
        agent_id: &str,
    ) -> Result<Option<AgentRecord>, StorageError> {
        let guard = self.inner.read().unwrap_or_else(|e| e.into_inner());
        Ok(guard
            .agents
            .get(&(workspace_id.to_string(), agent_id.to_string()))
            .cloned())
    }

    async fn list_agents(&self, workspace_id: &str) -> Result<Vec<AgentRecord>, StorageError> {
        let guard = self.inner.read().unwrap_or_else(|e| e.into_inner());
        let mut items: Vec<AgentRecord> = guard
            .agents
            .values()
            .filter(|a| a.workspace_id == workspace_id)
            .cloned()
            .collect();
        items.sort_by(|a, b| {
            a.created_at_ms
                .cmp(&b.created_at_ms)
                .then_with(|| a.agent_id.cmp(&b.agent_id))
        });
        Ok(items)
    }

    async fn create_session(&self, session: SessionRecord) -> Result<SessionRecord, StorageError> {
        let mut guard = self.inner.write().unwrap_or_else(|e| e.into_inner());
        let key = (session.workspace_id.clone(), session.session_id.clone());
        if guard.sessions.contains_key(&key) {
            return Err(StorageError::Duplicate(format!(
                "session {}",
                session.session_id
            )));
        }
        guard.sessions.insert(key, session.clone());
        Ok(session)
    }

    async fn get_session(
        &self,
        workspace_id: &str,
        session_id: &str,
    ) -> Result<Option<SessionRecord>, StorageError> {
        let guard = self.inner.read().unwrap_or_else(|e| e.into_inner());
        Ok(guard
            .sessions
            .get(&(workspace_id.to_string(), session_id.to_string()))
            .cloned())
    }

    async fn list_sessions(&self, workspace_id: &str) -> Result<Vec<SessionRecord>, StorageError> {
        let guard = self.inner.read().unwrap_or_else(|e| e.into_inner());
        let mut items: Vec<SessionRecord> = guard
            .sessions
            .values()
            .filter(|s| s.workspace_id == workspace_id)
            .cloned()
            .collect();
        items.sort_by(|a, b| {
            a.created_at_ms
                .cmp(&b.created_at_ms)
                .then_with(|| a.session_id.cmp(&b.session_id))
        });
        Ok(items)
    }

    async fn upsert_bond(&self, bond: BondRecord) -> Result<BondRecord, StorageError> {
        let mut guard = self.inner.write().unwrap_or_else(|e| e.into_inner());
        guard
            .bonds
            .insert((bond.workspace_id.clone(), bond.bond_id.clone()), bond.clone());
        Ok(bond)
    }

    async fn list_bonds(&self, workspace_id: &str) -> Result<Vec<BondRecord>, StorageError> {
        let guard = self.inner.read().unwrap_or_else(|e| e.into_inner());
        let mut items: Vec<BondRecord> = guard
            .bonds
            .values()
            .filter(|b| b.workspace_id == workspace_id)
            .cloned()
            .collect();
        items.sort_by(|a, b| {
            a.created_at_ms
                .cmp(&b.created_at_ms)
                .then_with(|| a.bond_id.cmp(&b.bond_id))
        });
        Ok(items)
    }

    async fn commit_compaction_cutover(
        &self,
        key: &ThreadKey,
        owner_id: &str,
        epoch: u64,
        expected_applied_seq: u64,
        expected_base_seq: u64,
        next_base_seq: u64,
        compaction_event: &NewEventInput,
        now_ms: i64,
    ) -> Result<(SessionThreadHead, SessionEventRecord), StorageError> {
        let mut guard = self.inner.write().unwrap_or_else(|e| e.into_inner());
        guard.verify_lease(key, owner_id, epoch)?;
        let sc = scope(key);
        let head = guard
            .heads
            .get(&sc)
            .ok_or_else(|| StorageError::NotFound(format!("thread {}", key.thread_id)))?
            .clone();
        if head.applied_seq != expected_applied_seq {
            return Err(StorageError::CasConflict {
                entity: "session_threads",
                detail: format!(
                    "compaction expected applied_seq={expected_applied_seq}, got {}",
                    head.applied_seq
                ),
            });
        }
        if head.base_seq != expected_base_seq
            || head.open_calls_count != 0
            || next_base_seq <= head.base_seq
            || next_base_seq > head.settled_seq
            || next_base_seq > head.calls_settled_seq
        {
            return Err(StorageError::CasConflict {
                entity: "session_threads",
                detail: format!(
                    "compaction guard rejected: base_seq={} (expected {expected_base_seq}), next={next_base_seq}, settled={}, calls_settled={}, open_calls={}",
                    head.base_seq, head.settled_seq, head.calls_settled_seq, head.open_calls_count
                ),
            });
        }
        let eid_key = (
            key.workspace_id.clone(),
            key.session_id.clone(),
            compaction_event.event_id.clone(),
        );
        if guard.event_ids.contains(&eid_key) {
            return Err(StorageError::Duplicate(format!(
                "event_id {}",
                compaction_event.event_id
            )));
        }
        if let Some(dk) = &compaction_event.dedupe_key {
            let dkey = (key.workspace_id.clone(), key.session_id.clone(), dk.clone());
            if guard.dedupe_keys.contains(&dkey) {
                return Err(StorageError::Duplicate(format!("dedupe_key {dk}")));
            }
            guard.dedupe_keys.insert(dkey);
        }
        guard.event_ids.insert(eid_key);

        let next_applied = expected_applied_seq + 1;
        let rec = SessionEventRecord {
            workspace_id: key.workspace_id.clone(),
            session_id: key.session_id.clone(),
            thread_id: key.thread_id.clone(),
            thread_seq: next_applied,
            event_id: compaction_event.event_id.clone(),
            event_type: compaction_event.event_type.clone(),
            dedupe_key: compaction_event.dedupe_key.clone(),
            payload: compaction_event.payload.clone(),
            created_at_ms: compaction_event.created_at_ms,
        };
        guard.events.entry(sc.clone()).or_default().push(rec.clone());
        if let Some(lease) = guard.leases.get_mut(&sc) {
            lease.last_heartbeat_ms = now_ms;
        }
        let h = guard.heads.get_mut(&sc).unwrap();
        if h.settled_seq == expected_applied_seq {
            h.settled_seq = next_applied;
        }
        if h.calls_settled_seq == expected_applied_seq {
            h.calls_settled_seq = next_applied;
        }
        h.applied_seq = next_applied;
        h.base_seq = next_base_seq;
        h.updated_at_ms = now_ms;
        Ok((h.clone(), rec))
    }

    async fn put_kv(
        &self,
        namespace: &str,
        entry_key: &str,
        value: &serde_json::Value,
        expires_at_ms: i64,
    ) -> Result<(), StorageError> {
        let mut guard = self.inner.write().unwrap_or_else(|e| e.into_inner());
        guard.kv_entries.insert(
            (namespace.to_string(), entry_key.to_string()),
            (value.clone(), expires_at_ms),
        );
        Ok(())
    }

    async fn get_kv(
        &self,
        namespace: &str,
        entry_key: &str,
        now_ms: i64,
    ) -> Result<Option<serde_json::Value>, StorageError> {
        let guard = self.inner.read().unwrap_or_else(|e| e.into_inner());
        Ok(guard
            .kv_entries
            .get(&(namespace.to_string(), entry_key.to_string()))
            .filter(|(_, exp)| *exp > now_ms)
            .map(|(v, _)| v.clone()))
    }

    async fn delete_kv(&self, namespace: &str, entry_key: &str) -> Result<(), StorageError> {
        let mut guard = self.inner.write().unwrap_or_else(|e| e.into_inner());
        guard
            .kv_entries
            .remove(&(namespace.to_string(), entry_key.to_string()));
        Ok(())
    }

    async fn create_vault(&self, vault: VaultRecord) -> Result<VaultRecord, StorageError> {
        let mut guard = self.inner.write().unwrap_or_else(|e| e.into_inner());
        let key = (vault.workspace_id.clone(), vault.vault_id.clone());
        if guard.vaults.contains_key(&key) {
            return Err(StorageError::Duplicate(format!("vault {}", vault.vault_id)));
        }
        guard.vaults.insert(key, vault.clone());
        Ok(vault)
    }

    async fn get_vault(
        &self,
        workspace_id: &str,
        vault_id: &str,
    ) -> Result<Option<VaultRecord>, StorageError> {
        let guard = self.inner.read().unwrap_or_else(|e| e.into_inner());
        Ok(guard
            .vaults
            .get(&(workspace_id.to_string(), vault_id.to_string()))
            .cloned())
    }

    async fn list_vaults(&self, workspace_id: &str) -> Result<Vec<VaultRecord>, StorageError> {
        let guard = self.inner.read().unwrap_or_else(|e| e.into_inner());
        let mut items: Vec<VaultRecord> = guard
            .vaults
            .values()
            .filter(|v| v.workspace_id == workspace_id)
            .cloned()
            .collect();
        items.sort_by(|a, b| {
            a.created_at_ms
                .cmp(&b.created_at_ms)
                .then_with(|| a.vault_id.cmp(&b.vault_id))
        });
        Ok(items)
    }

    async fn upsert_credential(
        &self,
        mut credential: CredentialRecord,
    ) -> Result<CredentialRecord, StorageError> {
        let mut guard = self.inner.write().unwrap_or_else(|e| e.into_inner());
        let key = (
            credential.workspace_id.clone(),
            credential.vault_id.clone(),
            credential.credential_id.clone(),
        );
        if let Some(existing) = guard.credentials.get(&key) {
            credential.created_at_ms = existing.created_at_ms;
        }
        guard.credentials.insert(key, credential.clone());
        Ok(credential)
    }

    async fn get_credential(
        &self,
        workspace_id: &str,
        vault_id: &str,
        credential_id: &str,
    ) -> Result<Option<CredentialRecord>, StorageError> {
        let guard = self.inner.read().unwrap_or_else(|e| e.into_inner());
        Ok(guard
            .credentials
            .get(&(
                workspace_id.to_string(),
                vault_id.to_string(),
                credential_id.to_string(),
            ))
            .cloned())
    }

    async fn list_credentials(
        &self,
        workspace_id: &str,
        vault_id: &str,
    ) -> Result<Vec<CredentialRecord>, StorageError> {
        let guard = self.inner.read().unwrap_or_else(|e| e.into_inner());
        let mut items: Vec<CredentialRecord> = guard
            .credentials
            .values()
            .filter(|c| c.workspace_id == workspace_id && c.vault_id == vault_id)
            .cloned()
            .collect();
        items.sort_by(|a, b| {
            a.created_at_ms
                .cmp(&b.created_at_ms)
                .then_with(|| a.credential_id.cmp(&b.credential_id))
        });
        Ok(items)
    }

    async fn delete_credential(
        &self,
        workspace_id: &str,
        vault_id: &str,
        credential_id: &str,
    ) -> Result<bool, StorageError> {
        let mut guard = self.inner.write().unwrap_or_else(|e| e.into_inner());
        Ok(guard
            .credentials
            .remove(&(
                workspace_id.to_string(),
                vault_id.to_string(),
                credential_id.to_string(),
            ))
            .is_some())
    }
}
