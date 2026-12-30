//! Deterministic In-Memory Reference Oracle implementing `StoragePort`.
//!
//! Serves as the Slot 5 Differential Oracle against PostgreSQL, MySQL, SQLite, and Cloudflare D1.

use std::collections::{BTreeMap, BTreeSet};
use std::sync::RwLock;

use async_trait::async_trait;
use openma_core::protocol::{
    AgentRecord, AgentVersionRecord, BondRecord, CredentialRecord, FileRecord, MemoryRecord,
    MemoryStoreRecord, MemoryVersionRecord, SessionEventRecord, SessionRecord, SessionThreadHead,
    SessionThreadLease, SessionWatermarkVector, SkillRecord, SkillVersionRecord, UsageEventRecord,
    VaultRecord,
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
    dedupe_keys: BTreeSet<(String, String, String, String)>,
    agents: BTreeMap<(String, String), AgentRecord>,
    agent_versions: BTreeMap<(String, String, u64), AgentVersionRecord>,
    sessions: BTreeMap<(String, String), SessionRecord>,
    bonds: BTreeMap<(String, String), BondRecord>,
    kv_entries: BTreeMap<(String, String), (serde_json::Value, i64)>,
    vaults: BTreeMap<(String, String), VaultRecord>,
    credentials: BTreeMap<(String, String, String), CredentialRecord>,
    skills: BTreeMap<(String, String), SkillRecord>,
    skill_versions: BTreeMap<(String, String, u64), SkillVersionRecord>,
    files: BTreeMap<(String, String), FileRecord>,
    memory_stores: BTreeMap<(String, String), MemoryStoreRecord>,
    memories: BTreeMap<(String, String, String), MemoryRecord>,
    memory_versions: BTreeMap<(String, String, String), MemoryVersionRecord>,
    usage_events: BTreeMap<(String, String), UsageEventRecord>,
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
                let d_key = (
                    key.workspace_id.clone(),
                    key.session_id.clone(),
                    key.thread_id.clone(),
                    dk.clone(),
                );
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
                self.dedupe_keys.insert((
                    ev.workspace_id.clone(),
                    ev.session_id.clone(),
                    ev.thread_id.clone(),
                    dk.clone(),
                ));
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

    async fn release_lease(
        &self,
        key: &ThreadKey,
        epoch: u64,
        owner_id: &str,
        now_ms: i64,
    ) -> Result<bool, StorageError> {
        let mut guard = self.inner.write().unwrap_or_else(|e| e.into_inner());
        let Some(lease) = guard.leases.get_mut(&scope(key)) else {
            return Ok(false);
        };
        if lease.epoch != epoch || lease.owner_id.as_deref() != Some(owner_id) {
            return Ok(false);
        }
        lease.owner_id = None;
        lease.lease_expires_at_ms = now_ms;
        lease.last_heartbeat_ms = now_ms;
        Ok(true)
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
            if (next_head.phase == "idle" || next_head.phase == "frozen")
                && next_head.has_unconsumed_input()
            {
                next_head.ready_kind = "immediate".to_string();
                next_head.wake_at_ms = Some(now_ms);
            }
            if next_head.phase == "frozen" {
                next_head.phase = "idle".to_string();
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

    async fn list_session_threads(
        &self,
        workspace_id: &str,
        session_id: &str,
    ) -> Result<Vec<SessionThreadHead>, StorageError> {
        let guard = self.inner.read().unwrap_or_else(|e| e.into_inner());
        let mut heads: Vec<SessionThreadHead> = guard
            .heads
            .values()
            .filter(|h| h.workspace_id == workspace_id && h.session_id == session_id)
            .cloned()
            .collect();
        heads.sort_by(|a, b| a.thread_id.cmp(&b.thread_id));
        Ok(heads)
    }

    async fn archive_thread(
        &self,
        key: &ThreadKey,
        now_ms: i64,
    ) -> Result<SessionThreadHead, StorageError> {
        if let Err(msg) = openma_core::pomdp::validate_thread_archive(&key.thread_id) {
            return Err(StorageError::CasConflict {
                entity: "session_threads",
                detail: msg.to_string(),
            });
        }
        let mut guard = self.inner.write().unwrap_or_else(|e| e.into_inner());
        let head = guard
            .heads
            .get_mut(&scope(key))
            .ok_or_else(|| StorageError::NotFound(format!("thread {}", key.thread_id)))?;
        if head.phase == "archived" {
            return Ok(head.clone());
        }
        if head.phase == "running" || head.open_calls_count > 0 {
            return Err(StorageError::CasConflict {
                entity: "session_threads",
                detail: format!(
                    "cannot archive active thread `{}` (phase={}, open_calls={})",
                    key.thread_id, head.phase, head.open_calls_count
                ),
            });
        }
        head.phase = "archived".to_string();
        head.ready_kind = "none".to_string();
        head.wake_at_ms = None;
        head.active_turn_id = None;
        head.updated_at_ms = now_ms;
        Ok(head.clone())
    }

    async fn list_dormant_freeze_candidates(
        &self,
        idle_before_ms: i64,
        limit: usize,
    ) -> Result<Vec<(ThreadKey, SessionThreadHead)>, StorageError> {
        let guard = self.inner.read().unwrap_or_else(|e| e.into_inner());
        let mut items: Vec<(i64, ThreadKey, SessionThreadHead)> = guard
            .heads
            .values()
            .filter(|h| {
                h.phase == "idle"
                    && h.open_calls_count == 0
                    && h.applied_seq > h.archived_seq
                    && h.settled_seq == h.applied_seq
                    && h.calls_settled_seq == h.applied_seq
                    && h.updated_at_ms <= idle_before_ms
            })
            .map(|h| {
                (
                    h.updated_at_ms,
                    ThreadKey::new(&h.workspace_id, &h.session_id, &h.thread_id),
                    h.clone(),
                )
            })
            .collect();
        items.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| a.1.thread_id.cmp(&b.1.thread_id)));
        items.truncate(limit);
        Ok(items.into_iter().map(|(_, k, h)| (k, h)).collect())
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
        guard.agent_versions.insert(
            (agent.workspace_id.clone(), agent.agent_id.clone(), agent.version),
            AgentVersionRecord {
                workspace_id: agent.workspace_id.clone(),
                agent_id: agent.agent_id.clone(),
                version: agent.version,
                provider: agent.provider.clone(),
                model: agent.model.clone(),
                harness: agent.harness.clone(),
                spec: agent.spec.clone(),
                created_at_ms: agent.created_at_ms,
            },
        );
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

    async fn update_agent(
        &self,
        workspace_id: &str,
        agent_id: &str,
        name: Option<&str>,
        provider: Option<&str>,
        model: Option<&str>,
        harness: Option<&str>,
        spec: Option<serde_json::Value>,
        now_ms: i64,
    ) -> Result<Option<AgentRecord>, StorageError> {
        let mut guard = self.inner.write().unwrap_or_else(|e| e.into_inner());
        let key = (workspace_id.to_string(), agent_id.to_string());
        let Some(existing) = guard.agents.get_mut(&key) else {
            return Ok(None);
        };
        if let Some(n) = name {
            existing.name = n.to_string();
        }
        if let Some(p) = provider {
            existing.provider = p.to_string();
        }
        if let Some(m) = model {
            existing.model = m.to_string();
        }
        if let Some(h) = harness {
            existing.harness = h.to_string();
        }
        if let Some(s) = spec {
            existing.spec = s;
        }
        existing.version += 1;
        existing.updated_at_ms = now_ms;
        let updated = existing.clone();
        guard.agent_versions.insert(
            (workspace_id.to_string(), agent_id.to_string(), updated.version),
            AgentVersionRecord {
                workspace_id: updated.workspace_id.clone(),
                agent_id: updated.agent_id.clone(),
                version: updated.version,
                provider: updated.provider.clone(),
                model: updated.model.clone(),
                harness: updated.harness.clone(),
                spec: updated.spec.clone(),
                created_at_ms: now_ms,
            },
        );
        Ok(Some(updated))
    }

    async fn list_agent_versions(
        &self,
        workspace_id: &str,
        agent_id: &str,
    ) -> Result<Vec<AgentVersionRecord>, StorageError> {
        let guard = self.inner.read().unwrap_or_else(|e| e.into_inner());
        let mut items: Vec<AgentVersionRecord> = guard
            .agent_versions
            .values()
            .filter(|v| v.workspace_id == workspace_id && v.agent_id == agent_id)
            .cloned()
            .collect();
        items.sort_by_key(|v| v.version);
        Ok(items)
    }

    async fn archive_agent(
        &self,
        workspace_id: &str,
        agent_id: &str,
        now_ms: i64,
    ) -> Result<Option<AgentRecord>, StorageError> {
        let mut guard = self.inner.write().unwrap_or_else(|e| e.into_inner());
        let Some(existing) = guard
            .agents
            .get_mut(&(workspace_id.to_string(), agent_id.to_string()))
        else {
            return Ok(None);
        };
        if existing.archived_at_ms.is_none() {
            existing.archived_at_ms = Some(now_ms);
            existing.updated_at_ms = now_ms;
        }
        Ok(Some(existing.clone()))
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

    async fn update_session(
        &self,
        workspace_id: &str,
        session_id: &str,
        config: serde_json::Value,
        now_ms: i64,
    ) -> Result<Option<SessionRecord>, StorageError> {
        let mut guard = self.inner.write().unwrap_or_else(|e| e.into_inner());
        let Some(existing) = guard
            .sessions
            .get_mut(&(workspace_id.to_string(), session_id.to_string()))
        else {
            return Ok(None);
        };
        existing.config = config;
        existing.updated_at_ms = now_ms;
        Ok(Some(existing.clone()))
    }

    async fn archive_session(
        &self,
        workspace_id: &str,
        session_id: &str,
        now_ms: i64,
    ) -> Result<Option<SessionRecord>, StorageError> {
        let mut guard = self.inner.write().unwrap_or_else(|e| e.into_inner());
        let Some(existing) = guard
            .sessions
            .get_mut(&(workspace_id.to_string(), session_id.to_string()))
        else {
            return Ok(None);
        };
        existing.status = "archived".to_string();
        existing.updated_at_ms = now_ms;
        Ok(Some(existing.clone()))
    }

    async fn delete_session(
        &self,
        workspace_id: &str,
        session_id: &str,
    ) -> Result<bool, StorageError> {
        let mut guard = self.inner.write().unwrap_or_else(|e| e.into_inner());
        let removed = guard
            .sessions
            .remove(&(workspace_id.to_string(), session_id.to_string()))
            .is_some();
        if removed {
            guard.heads.retain(|(ws, sid, _), _| !(ws == workspace_id && sid == session_id));
            guard.leases.retain(|(ws, sid, _), _| !(ws == workspace_id && sid == session_id));
            guard.events.retain(|(ws, sid, _), _| !(ws == workspace_id && sid == session_id));
            guard.event_ids.retain(|(ws, sid, _)| !(ws == workspace_id && sid == session_id));
            guard.dedupe_keys.retain(|(ws, sid, _, _)| !(ws == workspace_id && sid == session_id));
        }
        Ok(removed)
    }

    async fn upsert_bond(&self, bond: BondRecord) -> Result<BondRecord, StorageError> {
        let mut guard = self.inner.write().unwrap_or_else(|e| e.into_inner());
        guard
            .bonds
            .insert((bond.workspace_id.clone(), bond.bond_id.clone()), bond.clone());
        Ok(bond)
    }

    async fn get_bond(
        &self,
        workspace_id: &str,
        bond_id: &str,
    ) -> Result<Option<BondRecord>, StorageError> {
        let guard = self.inner.read().unwrap_or_else(|e| e.into_inner());
        Ok(guard
            .bonds
            .get(&(workspace_id.to_string(), bond_id.to_string()))
            .cloned())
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

    async fn delete_bond(
        &self,
        workspace_id: &str,
        bond_id: &str,
    ) -> Result<bool, StorageError> {
        let mut guard = self.inner.write().unwrap_or_else(|e| e.into_inner());
        Ok(guard
            .bonds
            .remove(&(workspace_id.to_string(), bond_id.to_string()))
            .is_some())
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
            let dkey = (
                key.workspace_id.clone(),
                key.session_id.clone(),
                key.thread_id.clone(),
                dk.clone(),
            );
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

    async fn commit_archive_watermark(
        &self,
        key: &ThreadKey,
        expected_archived_seq: u64,
        next_archived_seq: u64,
        manifest_key: &str,
        allow_dormant_freeze: bool,
        now_ms: i64,
    ) -> Result<SessionThreadHead, StorageError> {
        let mut guard = self.inner.write().unwrap_or_else(|e| e.into_inner());
        let sc = scope(key);
        let head = guard
            .heads
            .get_mut(&sc)
            .ok_or_else(|| StorageError::NotFound(format!("thread {}", key.thread_id)))?;
        let active_ok = !allow_dormant_freeze && next_archived_seq <= head.base_seq;
        let freeze_ok = allow_dormant_freeze
            && head.phase == "idle"
            && head.settled_seq == head.applied_seq
            && head.calls_settled_seq == head.applied_seq
            && next_archived_seq == head.applied_seq;
        if head.archived_seq != expected_archived_seq
            || head.open_calls_count != 0
            || next_archived_seq <= head.archived_seq
            || next_archived_seq > head.applied_seq
            || next_archived_seq > head.settled_seq
            || next_archived_seq > head.calls_settled_seq
            || (!active_ok && !freeze_ok)
        {
            return Err(StorageError::CasConflict {
                entity: "session_threads",
                detail: format!(
                    "archive watermark guard rejected: archived_seq={} (expected {expected_archived_seq}), next={next_archived_seq}, base={}, applied={}, settled={}, calls_settled={}, open_calls={}, phase={}, freeze={allow_dormant_freeze}",
                    head.archived_seq,
                    head.base_seq,
                    head.applied_seq,
                    head.settled_seq,
                    head.calls_settled_seq,
                    head.open_calls_count,
                    head.phase
                ),
            });
        }
        head.archived_seq = next_archived_seq;
        head.archive_manifest_key = Some(manifest_key.to_string());
        if allow_dormant_freeze {
            head.phase = "frozen".to_string();
        }
        head.updated_at_ms = now_ms;
        Ok(head.clone())
    }

    async fn gc_archived_events(&self, key: &ThreadKey) -> Result<u64, StorageError> {
        let mut guard = self.inner.write().unwrap_or_else(|e| e.into_inner());
        let sc = scope(key);
        let archived_seq = guard
            .heads
            .get(&sc)
            .map_or(0, |head| head.archived_seq);
        if archived_seq == 0 {
            return Ok(0);
        }
        let Some(bucket) = guard.events.get_mut(&sc) else {
            return Ok(0);
        };
        let before = bucket.len();
        bucket.retain(|ev| ev.thread_seq > archived_seq);
        Ok((before - bucket.len()) as u64)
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

    async fn update_vault(
        &self,
        workspace_id: &str,
        vault_id: &str,
        name: &str,
        now_ms: i64,
    ) -> Result<Option<VaultRecord>, StorageError> {
        let mut guard = self.inner.write().unwrap_or_else(|e| e.into_inner());
        let Some(existing) = guard
            .vaults
            .get_mut(&(workspace_id.to_string(), vault_id.to_string()))
        else {
            return Ok(None);
        };
        existing.name = name.to_string();
        existing.updated_at_ms = now_ms;
        Ok(Some(existing.clone()))
    }

    async fn delete_vault(
        &self,
        workspace_id: &str,
        vault_id: &str,
    ) -> Result<bool, StorageError> {
        let mut guard = self.inner.write().unwrap_or_else(|e| e.into_inner());
        let removed = guard
            .vaults
            .remove(&(workspace_id.to_string(), vault_id.to_string()))
            .is_some();
        if removed {
            guard
                .credentials
                .retain(|(ws, vid, _), _| !(ws == workspace_id && vid == vault_id));
        }
        Ok(removed)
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

    async fn upsert_skill_version(
        &self,
        workspace_id: &str,
        skill_id: &str,
        name: &str,
        blob_key: &str,
        sha256: &str,
        now_ms: i64,
    ) -> Result<(SkillRecord, SkillVersionRecord), StorageError> {
        let mut guard = self.inner.write().unwrap_or_else(|e| e.into_inner());
        let sk = (workspace_id.to_string(), skill_id.to_string());
        let skill = match guard.skills.get_mut(&sk) {
            Some(existing) => {
                existing.name = name.to_string();
                existing.latest_version += 1;
                existing.updated_at_ms = now_ms;
                existing.clone()
            }
            None => {
                let rec = SkillRecord {
                    workspace_id: workspace_id.to_string(),
                    skill_id: skill_id.to_string(),
                    name: name.to_string(),
                    latest_version: 1,
                    created_at_ms: now_ms,
                    updated_at_ms: now_ms,
                };
                guard.skills.insert(sk, rec.clone());
                rec
            }
        };
        let ver = SkillVersionRecord {
            workspace_id: workspace_id.to_string(),
            skill_id: skill_id.to_string(),
            version: skill.latest_version,
            blob_key: blob_key.to_string(),
            sha256: sha256.to_string(),
            created_at_ms: now_ms,
        };
        guard.skill_versions.insert(
            (workspace_id.to_string(), skill_id.to_string(), ver.version),
            ver.clone(),
        );
        Ok((skill, ver))
    }

    async fn get_skill(
        &self,
        workspace_id: &str,
        skill_id: &str,
    ) -> Result<Option<SkillRecord>, StorageError> {
        let guard = self.inner.read().unwrap_or_else(|e| e.into_inner());
        Ok(guard
            .skills
            .get(&(workspace_id.to_string(), skill_id.to_string()))
            .cloned())
    }

    async fn list_skills(&self, workspace_id: &str) -> Result<Vec<SkillRecord>, StorageError> {
        let guard = self.inner.read().unwrap_or_else(|e| e.into_inner());
        let mut items: Vec<SkillRecord> = guard
            .skills
            .values()
            .filter(|s| s.workspace_id == workspace_id)
            .cloned()
            .collect();
        items.sort_by(|a, b| {
            a.created_at_ms
                .cmp(&b.created_at_ms)
                .then_with(|| a.skill_id.cmp(&b.skill_id))
        });
        Ok(items)
    }

    async fn delete_skill(
        &self,
        workspace_id: &str,
        skill_id: &str,
    ) -> Result<bool, StorageError> {
        let mut guard = self.inner.write().unwrap_or_else(|e| e.into_inner());
        let removed = guard
            .skills
            .remove(&(workspace_id.to_string(), skill_id.to_string()))
            .is_some();
        if removed {
            guard
                .skill_versions
                .retain(|(ws, sid, _), _| !(ws == workspace_id && sid == skill_id));
        }
        Ok(removed)
    }

    async fn list_skill_versions(
        &self,
        workspace_id: &str,
        skill_id: &str,
    ) -> Result<Vec<SkillVersionRecord>, StorageError> {
        let guard = self.inner.read().unwrap_or_else(|e| e.into_inner());
        let mut items: Vec<SkillVersionRecord> = guard
            .skill_versions
            .values()
            .filter(|v| v.workspace_id == workspace_id && v.skill_id == skill_id)
            .cloned()
            .collect();
        items.sort_by_key(|v| v.version);
        Ok(items)
    }

    async fn get_skill_version(
        &self,
        workspace_id: &str,
        skill_id: &str,
        version: u64,
    ) -> Result<Option<SkillVersionRecord>, StorageError> {
        let guard = self.inner.read().unwrap_or_else(|e| e.into_inner());
        Ok(guard
            .skill_versions
            .get(&(workspace_id.to_string(), skill_id.to_string(), version))
            .cloned())
    }

    async fn delete_skill_version(
        &self,
        workspace_id: &str,
        skill_id: &str,
        version: u64,
    ) -> Result<bool, StorageError> {
        let mut guard = self.inner.write().unwrap_or_else(|e| e.into_inner());
        Ok(guard
            .skill_versions
            .remove(&(workspace_id.to_string(), skill_id.to_string(), version))
            .is_some())
    }

    async fn create_file(&self, file: FileRecord) -> Result<FileRecord, StorageError> {
        let mut guard = self.inner.write().unwrap_or_else(|e| e.into_inner());
        let fk = (file.workspace_id.clone(), file.file_id.clone());
        if guard.files.contains_key(&fk) {
            return Err(StorageError::Duplicate(format!("file {}", file.file_id)));
        }
        guard.files.insert(fk, file.clone());
        Ok(file)
    }

    async fn get_file(
        &self,
        workspace_id: &str,
        file_id: &str,
    ) -> Result<Option<FileRecord>, StorageError> {
        let guard = self.inner.read().unwrap_or_else(|e| e.into_inner());
        Ok(guard
            .files
            .get(&(workspace_id.to_string(), file_id.to_string()))
            .cloned())
    }

    async fn list_files(&self, workspace_id: &str) -> Result<Vec<FileRecord>, StorageError> {
        let guard = self.inner.read().unwrap_or_else(|e| e.into_inner());
        let mut items: Vec<FileRecord> = guard
            .files
            .values()
            .filter(|f| f.workspace_id == workspace_id)
            .cloned()
            .collect();
        items.sort_by(|a, b| {
            a.created_at_ms
                .cmp(&b.created_at_ms)
                .then_with(|| a.file_id.cmp(&b.file_id))
        });
        Ok(items)
    }

    async fn delete_file(
        &self,
        workspace_id: &str,
        file_id: &str,
    ) -> Result<bool, StorageError> {
        let mut guard = self.inner.write().unwrap_or_else(|e| e.into_inner());
        Ok(guard
            .files
            .remove(&(workspace_id.to_string(), file_id.to_string()))
            .is_some())
    }

    async fn create_memory_store(
        &self,
        store: MemoryStoreRecord,
    ) -> Result<MemoryStoreRecord, StorageError> {
        let mut guard = self.inner.write().unwrap_or_else(|e| e.into_inner());
        let mk = (store.workspace_id.clone(), store.store_id.clone());
        if guard.memory_stores.contains_key(&mk) {
            return Err(StorageError::Duplicate(format!(
                "memory_store {}",
                store.store_id
            )));
        }
        guard.memory_stores.insert(mk, store.clone());
        Ok(store)
    }

    async fn get_memory_store(
        &self,
        workspace_id: &str,
        store_id: &str,
    ) -> Result<Option<MemoryStoreRecord>, StorageError> {
        let guard = self.inner.read().unwrap_or_else(|e| e.into_inner());
        Ok(guard
            .memory_stores
            .get(&(workspace_id.to_string(), store_id.to_string()))
            .cloned())
    }

    async fn list_memory_stores(
        &self,
        workspace_id: &str,
    ) -> Result<Vec<MemoryStoreRecord>, StorageError> {
        let guard = self.inner.read().unwrap_or_else(|e| e.into_inner());
        let mut items: Vec<MemoryStoreRecord> = guard
            .memory_stores
            .values()
            .filter(|s| s.workspace_id == workspace_id)
            .cloned()
            .collect();
        items.sort_by(|a, b| {
            a.created_at_ms
                .cmp(&b.created_at_ms)
                .then_with(|| a.store_id.cmp(&b.store_id))
        });
        Ok(items)
    }

    async fn update_memory_store(
        &self,
        workspace_id: &str,
        store_id: &str,
        name: Option<&str>,
        description: Option<Option<&str>>,
        now_ms: i64,
    ) -> Result<Option<MemoryStoreRecord>, StorageError> {
        let mut guard = self.inner.write().unwrap_or_else(|e| e.into_inner());
        let Some(existing) = guard
            .memory_stores
            .get_mut(&(workspace_id.to_string(), store_id.to_string()))
        else {
            return Ok(None);
        };
        if let Some(n) = name {
            existing.name = n.to_string();
        }
        if let Some(d) = description {
            existing.description = d.map(str::to_string);
        }
        existing.updated_at_ms = now_ms;
        Ok(Some(existing.clone()))
    }

    async fn delete_memory_store(
        &self,
        workspace_id: &str,
        store_id: &str,
    ) -> Result<bool, StorageError> {
        let mut guard = self.inner.write().unwrap_or_else(|e| e.into_inner());
        let removed = guard
            .memory_stores
            .remove(&(workspace_id.to_string(), store_id.to_string()))
            .is_some();
        if removed {
            guard
                .memories
                .retain(|(ws, st, _), _| !(ws == workspace_id && st == store_id));
            guard
                .memory_versions
                .retain(|(ws, st, _), _| !(ws == workspace_id && st == store_id));
        }
        Ok(removed)
    }

    async fn write_memory_cas(
        &self,
        workspace_id: &str,
        store_id: &str,
        memory_id: &str,
        path: &str,
        expected_version: Option<u64>,
        version_id: &str,
        inline_content: &str,
        content_sha256: &str,
        now_ms: i64,
    ) -> Result<(MemoryRecord, MemoryVersionRecord), StorageError> {
        let mut guard = self.inner.write().unwrap_or_else(|e| e.into_inner());
        let vk = (
            workspace_id.to_string(),
            store_id.to_string(),
            version_id.to_string(),
        );
        if guard.memory_versions.contains_key(&vk) {
            return Err(StorageError::Duplicate(format!(
                "memory_version {version_id}"
            )));
        }
        let existing_key = guard
            .memories
            .iter()
            .find(|((ws, st, _), m)| ws == workspace_id && st == store_id && m.path == path)
            .map(|(k, _)| k.clone());

        let (mem_rec, next_ver) = match existing_key {
            None => {
                if expected_version.is_some_and(|v| v != 0) {
                    return Err(StorageError::CasConflict {
                        entity: "memories",
                        detail: format!(
                            "memory `{path}` does not exist (expected_version={expected_version:?})"
                        ),
                    });
                }
                let mk = (
                    workspace_id.to_string(),
                    store_id.to_string(),
                    memory_id.to_string(),
                );
                if guard.memories.contains_key(&mk) {
                    return Err(StorageError::Duplicate(format!("memory_id {memory_id}")));
                }
                let rec = MemoryRecord {
                    workspace_id: workspace_id.to_string(),
                    store_id: store_id.to_string(),
                    memory_id: memory_id.to_string(),
                    path: path.to_string(),
                    content_sha256: content_sha256.to_string(),
                    size_bytes: inline_content.len() as u64,
                    version: 1,
                    updated_at_ms: now_ms,
                };
                guard.memories.insert(mk, rec.clone());
                (rec, 1u64)
            }
            Some(mk) => {
                let existing = guard.memories.get_mut(&mk).unwrap();
                let exp = expected_version.unwrap_or(0);
                if exp != existing.version {
                    return Err(StorageError::CasConflict {
                        entity: "memories",
                        detail: format!(
                            "memory `{path}` CAS mismatch: expected_version={exp}, actual={}",
                            existing.version
                        ),
                    });
                }
                existing.version += 1;
                existing.content_sha256 = content_sha256.to_string();
                existing.size_bytes = inline_content.len() as u64;
                existing.updated_at_ms = now_ms;
                let v = existing.version;
                (existing.clone(), v)
            }
        };

        let ver_rec = MemoryVersionRecord {
            workspace_id: workspace_id.to_string(),
            store_id: store_id.to_string(),
            memory_id: mem_rec.memory_id.clone(),
            version_id: version_id.to_string(),
            version: next_ver,
            content_sha256: Some(content_sha256.to_string()),
            inline_content: Some(inline_content.to_string()),
            redacted_at_ms: None,
            created_at_ms: now_ms,
        };
        guard.memory_versions.insert(vk, ver_rec.clone());
        Ok((mem_rec, ver_rec))
    }

    async fn get_memory_by_path(
        &self,
        workspace_id: &str,
        store_id: &str,
        path: &str,
    ) -> Result<Option<(MemoryRecord, Option<MemoryVersionRecord>)>, StorageError> {
        let guard = self.inner.read().unwrap_or_else(|e| e.into_inner());
        let Some(mem) = guard
            .memories
            .values()
            .find(|m| m.workspace_id == workspace_id && m.store_id == store_id && m.path == path)
            .cloned()
        else {
            return Ok(None);
        };
        let head_ver = guard
            .memory_versions
            .values()
            .find(|v| {
                v.workspace_id == workspace_id
                    && v.store_id == store_id
                    && v.memory_id == mem.memory_id
                    && v.version == mem.version
            })
            .cloned();
        Ok(Some((mem, head_ver)))
    }

    async fn get_memory_by_id(
        &self,
        workspace_id: &str,
        store_id: &str,
        memory_id: &str,
    ) -> Result<Option<(MemoryRecord, Option<MemoryVersionRecord>)>, StorageError> {
        let guard = self.inner.read().unwrap_or_else(|e| e.into_inner());
        let Some(mem) = guard
            .memories
            .get(&(
                workspace_id.to_string(),
                store_id.to_string(),
                memory_id.to_string(),
            ))
            .cloned()
        else {
            return Ok(None);
        };
        let head_ver = guard
            .memory_versions
            .values()
            .find(|v| {
                v.workspace_id == workspace_id
                    && v.store_id == store_id
                    && v.memory_id == mem.memory_id
                    && v.version == mem.version
            })
            .cloned();
        Ok(Some((mem, head_ver)))
    }

    async fn delete_memory(
        &self,
        workspace_id: &str,
        store_id: &str,
        memory_id: &str,
    ) -> Result<bool, StorageError> {
        let mut guard = self.inner.write().unwrap_or_else(|e| e.into_inner());
        let removed = guard
            .memories
            .remove(&(
                workspace_id.to_string(),
                store_id.to_string(),
                memory_id.to_string(),
            ))
            .is_some();
        if removed {
            guard.memory_versions.retain(|_, v| {
                !(v.workspace_id == workspace_id
                    && v.store_id == store_id
                    && v.memory_id == memory_id)
            });
        }
        Ok(removed)
    }

    async fn list_memories(
        &self,
        workspace_id: &str,
        store_id: &str,
    ) -> Result<Vec<MemoryRecord>, StorageError> {
        let guard = self.inner.read().unwrap_or_else(|e| e.into_inner());
        let mut items: Vec<MemoryRecord> = guard
            .memories
            .values()
            .filter(|m| m.workspace_id == workspace_id && m.store_id == store_id)
            .cloned()
            .collect();
        items.sort_by(|a, b| a.path.cmp(&b.path).then_with(|| a.memory_id.cmp(&b.memory_id)));
        Ok(items)
    }

    async fn list_memory_versions(
        &self,
        workspace_id: &str,
        store_id: &str,
        memory_id: &str,
    ) -> Result<Vec<MemoryVersionRecord>, StorageError> {
        let guard = self.inner.read().unwrap_or_else(|e| e.into_inner());
        let mut items: Vec<MemoryVersionRecord> = guard
            .memory_versions
            .values()
            .filter(|v| {
                v.workspace_id == workspace_id
                    && v.store_id == store_id
                    && v.memory_id == memory_id
            })
            .cloned()
            .collect();
        items.sort_by_key(|v| v.version);
        Ok(items)
    }

    async fn redact_memory_version(
        &self,
        workspace_id: &str,
        store_id: &str,
        version_id: &str,
        now_ms: i64,
    ) -> Result<Option<MemoryVersionRecord>, StorageError> {
        let mut guard = self.inner.write().unwrap_or_else(|e| e.into_inner());
        let vk = (
            workspace_id.to_string(),
            store_id.to_string(),
            version_id.to_string(),
        );
        let Some(rec) = guard.memory_versions.get_mut(&vk) else {
            return Ok(None);
        };
        if rec.redacted_at_ms.is_none() {
            rec.inline_content = None;
            rec.content_sha256 = None;
            rec.redacted_at_ms = Some(now_ms);
        }
        Ok(Some(rec.clone()))
    }

    async fn record_usage_event(
        &self,
        event: UsageEventRecord,
    ) -> Result<UsageEventRecord, StorageError> {
        let mut guard = self.inner.write().unwrap_or_else(|e| e.into_inner());
        let uk = (event.workspace_id.clone(), event.usage_event_id.clone());
        if guard.usage_events.contains_key(&uk) {
            return Err(StorageError::Duplicate(format!(
                "usage_event {}",
                event.usage_event_id
            )));
        }
        guard.usage_events.insert(uk, event.clone());
        Ok(event)
    }

    async fn list_usage_events(
        &self,
        workspace_id: &str,
        session_id: Option<&str>,
    ) -> Result<Vec<UsageEventRecord>, StorageError> {
        let guard = self.inner.read().unwrap_or_else(|e| e.into_inner());
        let mut items: Vec<UsageEventRecord> = guard
            .usage_events
            .values()
            .filter(|u| {
                u.workspace_id == workspace_id
                    && session_id.is_none_or(|sid| u.session_id == sid)
            })
            .cloned()
            .collect();
        items.sort_by(|a, b| {
            a.created_at_ms
                .cmp(&b.created_at_ms)
                .then_with(|| a.usage_event_id.cmp(&b.usage_event_id))
        });
        Ok(items)
    }
}
