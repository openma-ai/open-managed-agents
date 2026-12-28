//! EventLog pagination, cross-thread watermark deltas, thread listings & dormant freeze queries.

macro_rules! impl_sqlx_thread_query_methods {
    ($struct_name:ident, $dialect:expr) => {
        impl $struct_name {
            pub(super) async fn q_list_thread_events(
                &self,
                key: &ThreadKey,
                after_seq: u64,
            ) -> Result<Vec<SessionEventRecord>, StorageError> {
                let d = $dialect;
                let sql = format!(
                    "SELECT workspace_id, session_id, thread_id, thread_seq, event_id, event_type, \
                            dedupe_key, payload_json, created_at_ms \
                     FROM session_events \
                     WHERE workspace_id = {p1} AND session_id = {p2} AND thread_id = {p3} AND thread_seq > {p4} \
                     ORDER BY thread_seq ASC",
                    p1 = p(d, 1),
                    p2 = p(d, 2),
                    p3 = p(d, 3),
                    p4 = p(d, 4),
                );
                let rows = sqlx::query(&sql)
                    .bind(&key.workspace_id)
                    .bind(&key.session_id)
                    .bind(&key.thread_id)
                    .bind(after_seq as i64)
                    .fetch_all(&self.pool)
                    .await
                    .map_err(map_db_err)?;
                rows.into_iter()
                    .map(|row| {
                        let raw = get_text(&row, "payload_json")?;
                        let payload = decode_stored_event_payload(&raw)
                            .map_err(|e| StorageError::Backend(e.to_string()))?;
                        Ok(SessionEventRecord {
                            workspace_id: get_text(&row, "workspace_id")?,
                            session_id: get_text(&row, "session_id")?,
                            thread_id: get_text(&row, "thread_id")?,
                            thread_seq: row.get::<i64, _>("thread_seq") as u64,
                            event_id: get_text(&row, "event_id")?,
                            event_type: get_text(&row, "event_type")?,
                            dedupe_key: get_opt_text(&row, "dedupe_key")?,
                            payload,
                            created_at_ms: row.get("created_at_ms"),
                        })
                    })
                    .collect()
            }

            pub(super) async fn q_list_session_delta(
                &self,
                workspace_id: &str,
                session_id: &str,
                watermarks: &SessionWatermarkVector,
            ) -> Result<Vec<SessionEventRecord>, StorageError> {
                let d = $dialect;
                // Step 1: Query lean `session_threads` watermarks (O(T)) to avoid scanning unchanged threads.
                let threads_sql = format!(
                    "SELECT thread_id, applied_seq \
                     FROM session_threads \
                     WHERE workspace_id = {p1} AND session_id = {p2}",
                    p1 = p(d, 1),
                    p2 = p(d, 2),
                );
                let thread_rows = sqlx::query(&threads_sql)
                    .bind(workspace_id)
                    .bind(session_id)
                    .fetch_all(&self.pool)
                    .await
                    .map_err(map_db_err)?;

                let mut changed_threads: Vec<(String, u64)> = Vec::new();
                for row in thread_rows {
                    let thread_id = get_text(&row, "thread_id")?;
                    let applied_seq = row.get::<i64, _>("applied_seq") as u64;
                    let wm = watermarks.seq_for(&thread_id);
                    if applied_seq > wm {
                        changed_threads.push((thread_id, wm));
                    }
                }
                if changed_threads.is_empty() {
                    return Ok(Vec::new());
                }

                // Step 2: Range-scan ONLY changed threads via UNIQUE(workspace_id, session_id, thread_id, thread_seq).
                let delta_sql = format!(
                    "SELECT workspace_id, session_id, thread_id, thread_seq, event_id, event_type, \
                            dedupe_key, payload_json, created_at_ms \
                     FROM session_events \
                     WHERE workspace_id = {p1} AND session_id = {p2} AND thread_id = {p3} AND thread_seq > {p4} \
                     ORDER BY thread_seq ASC",
                    p1 = p(d, 1),
                    p2 = p(d, 2),
                    p3 = p(d, 3),
                    p4 = p(d, 4),
                );
                let mut tagged: Vec<(i64, SessionEventRecord)> = Vec::new();
                for (thread_id, wm) in changed_threads {
                    let rows = sqlx::query(&delta_sql)
                        .bind(workspace_id)
                        .bind(session_id)
                        .bind(&thread_id)
                        .bind(wm as i64)
                        .fetch_all(&self.pool)
                        .await
                        .map_err(map_db_err)?;
                    let mut eff_ts = i64::MIN;
                    for row in rows {
                        let raw = get_text(&row, "payload_json")?;
                        let payload = decode_stored_event_payload(&raw)
                            .map_err(|e| StorageError::Backend(e.to_string()))?;
                        let created_at_ms: i64 = row.get("created_at_ms");
                        eff_ts = eff_ts.max(created_at_ms);
                        tagged.push((
                            eff_ts,
                            SessionEventRecord {
                                workspace_id: get_text(&row, "workspace_id")?,
                                session_id: get_text(&row, "session_id")?,
                                thread_id: get_text(&row, "thread_id")?,
                                thread_seq: row.get::<i64, _>("thread_seq") as u64,
                                event_id: get_text(&row, "event_id")?,
                                event_type: get_text(&row, "event_type")?,
                                dedupe_key: get_opt_text(&row, "dedupe_key")?,
                                payload,
                                created_at_ms,
                            },
                        ));
                    }
                }
                // Deterministic cross-thread causal ordering by monotonic per-thread effective timestamp
                // (eff_ts, thread_id, thread_seq, event_id) — immune to same-ms commits & NTP skew, NEVER physical pk.
                tagged.sort_by(|(ta, a), (tb, b)| {
                    ta.cmp(tb)
                        .then_with(|| a.thread_id.cmp(&b.thread_id))
                        .then_with(|| a.thread_seq.cmp(&b.thread_seq))
                        .then_with(|| a.event_id.cmp(&b.event_id))
                });
                Ok(tagged.into_iter().map(|(_, ev)| ev).collect())
            }

            pub(super) async fn q_read_head(&self, key: &ThreadKey) -> Result<SessionThreadHead, StorageError> {
                Self::select_head_with(&self.pool, key).await
            }

            pub(super) async fn q_list_session_threads(
                &self,
                workspace_id: &str,
                session_id: &str,
            ) -> Result<Vec<SessionThreadHead>, StorageError> {
                let d = $dialect;
                let sql = format!(
                    "SELECT workspace_id, session_id, thread_id, applied_seq, base_seq, settled_seq, \
                            calls_settled_seq, last_input_seq, consumed_input_seq, outcome_seq, \
                            outcome_iteration, interrupt_seq, active_turn_id, phase, ready_kind, \
                            wake_at_ms, open_calls_count, archived_seq, archive_manifest_key, updated_at_ms \
                     FROM session_threads \
                     WHERE workspace_id = {p1} AND session_id = {p2} \
                     ORDER BY thread_id ASC",
                    p1 = p(d, 1),
                    p2 = p(d, 2),
                );
                let rows = sqlx::query(&sql)
                    .bind(workspace_id)
                    .bind(session_id)
                    .fetch_all(&self.pool)
                    .await
                    .map_err(map_db_err)?;
                rows.into_iter()
                    .map(|row| {
                        Ok(SessionThreadHead {
                            workspace_id: get_text(&row, "workspace_id")?,
                            session_id: get_text(&row, "session_id")?,
                            thread_id: get_text(&row, "thread_id")?,
                            applied_seq: row.get::<i64, _>("applied_seq") as u64,
                            base_seq: row.get::<i64, _>("base_seq") as u64,
                            settled_seq: row.get::<i64, _>("settled_seq") as u64,
                            calls_settled_seq: row.get::<i64, _>("calls_settled_seq") as u64,
                            last_input_seq: row.get::<i64, _>("last_input_seq") as u64,
                            consumed_input_seq: row.get::<i64, _>("consumed_input_seq") as u64,
                            outcome_seq: row.get::<i64, _>("outcome_seq") as u64,
                            outcome_iteration: row.get::<i64, _>("outcome_iteration") as u64,
                            interrupt_seq: row.get::<i64, _>("interrupt_seq") as u64,
                            active_turn_id: get_opt_text(&row, "active_turn_id")?,
                            phase: get_text(&row, "phase")?,
                            ready_kind: get_text(&row, "ready_kind")?,
                            wake_at_ms: row.get("wake_at_ms"),
                            open_calls_count: row.get::<i64, _>("open_calls_count") as u64,
                            archived_seq: row.get::<i64, _>("archived_seq") as u64,
                            archive_manifest_key: get_opt_text(&row, "archive_manifest_key")?,
                            updated_at_ms: row.get("updated_at_ms"),
                        })
                    })
                    .collect()
            }

            pub(super) async fn q_archive_thread(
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
                let head = Self::select_head_with(&self.pool, key).await?;
                if head.phase == "archived" {
                    return Ok(head);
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
                let d = $dialect;
                let sql = format!(
                    "UPDATE session_threads \
                     SET phase = 'archived', ready_kind = 'none', wake_at_ms = NULL, active_turn_id = NULL, updated_at_ms = {p1} \
                     WHERE workspace_id = {p2} AND session_id = {p3} AND thread_id = {p4} \
                       AND phase != 'running' AND open_calls_count = 0",
                    p1 = p(d, 1),
                    p2 = p(d, 2),
                    p3 = p(d, 3),
                    p4 = p(d, 4),
                );
                let res = sqlx::query(&sql)
                    .bind(now_ms)
                    .bind(&key.workspace_id)
                    .bind(&key.session_id)
                    .bind(&key.thread_id)
                    .execute(&self.pool)
                    .await
                    .map_err(map_db_err)?;
                if res.rows_affected() == 0 {
                    let fresh = Self::select_head_with(&self.pool, key).await?;
                    if fresh.phase == "archived" {
                        return Ok(fresh);
                    }
                    return Err(StorageError::CasConflict {
                        entity: "session_threads",
                        detail: "thread became active during archive".to_string(),
                    });
                }
                Self::select_head_with(&self.pool, key).await
            }

            pub(super) async fn q_list_dormant_freeze_candidates(
                &self,
                idle_before_ms: i64,
                limit: usize,
            ) -> Result<Vec<(ThreadKey, SessionThreadHead)>, StorageError> {
                let d = $dialect;
                let sql = format!(
                    "SELECT workspace_id, session_id, thread_id, applied_seq, base_seq, settled_seq, \
                            calls_settled_seq, last_input_seq, consumed_input_seq, outcome_seq, \
                            outcome_iteration, interrupt_seq, active_turn_id, phase, ready_kind, \
                            wake_at_ms, open_calls_count, archived_seq, archive_manifest_key, updated_at_ms \
                     FROM session_threads \
                     WHERE phase = 'idle' \
                       AND open_calls_count = 0 \
                       AND applied_seq > archived_seq \
                       AND settled_seq = applied_seq \
                       AND calls_settled_seq = applied_seq \
                       AND updated_at_ms <= {p1} \
                     ORDER BY updated_at_ms ASC, thread_id ASC \
                     LIMIT {p2}",
                    p1 = p(d, 1),
                    p2 = p(d, 2),
                );
                let rows = sqlx::query(&sql)
                    .bind(idle_before_ms)
                    .bind(limit as i64)
                    .fetch_all(&self.pool)
                    .await
                    .map_err(map_db_err)?;
                rows.into_iter()
                    .map(|row| {
                        let head = SessionThreadHead {
                            workspace_id: get_text(&row, "workspace_id")?,
                            session_id: get_text(&row, "session_id")?,
                            thread_id: get_text(&row, "thread_id")?,
                            applied_seq: row.get::<i64, _>("applied_seq") as u64,
                            base_seq: row.get::<i64, _>("base_seq") as u64,
                            settled_seq: row.get::<i64, _>("settled_seq") as u64,
                            calls_settled_seq: row.get::<i64, _>("calls_settled_seq") as u64,
                            last_input_seq: row.get::<i64, _>("last_input_seq") as u64,
                            consumed_input_seq: row.get::<i64, _>("consumed_input_seq") as u64,
                            outcome_seq: row.get::<i64, _>("outcome_seq") as u64,
                            outcome_iteration: row.get::<i64, _>("outcome_iteration") as u64,
                            interrupt_seq: row.get::<i64, _>("interrupt_seq") as u64,
                            active_turn_id: get_opt_text(&row, "active_turn_id")?,
                            phase: get_text(&row, "phase")?,
                            ready_kind: get_text(&row, "ready_kind")?,
                            wake_at_ms: row.get("wake_at_ms"),
                            open_calls_count: row.get::<i64, _>("open_calls_count") as u64,
                            archived_seq: row.get::<i64, _>("archived_seq") as u64,
                            archive_manifest_key: get_opt_text(&row, "archive_manifest_key")?,
                            updated_at_ms: row.get("updated_at_ms"),
                        };
                        let key = ThreadKey::new(&head.workspace_id, &head.session_id, &head.thread_id);
                        Ok((key, head))
                    })
                    .collect()
            }

            pub(super) async fn q_list_ready_threads(
                &self,
                now_ms: i64,
                limit: usize,
            ) -> Result<Vec<(ThreadKey, SessionThreadHead, u64)>, StorageError> {
                let d = $dialect;
                let sql = format!(
                    "SELECT t.workspace_id, t.session_id, t.thread_id, t.applied_seq, t.base_seq, \
                            t.settled_seq, t.calls_settled_seq, t.last_input_seq, t.consumed_input_seq, \
                            t.outcome_seq, t.outcome_iteration, t.interrupt_seq, t.active_turn_id, \
                            t.phase, t.ready_kind, t.wake_at_ms, t.open_calls_count, \
                            t.archived_seq, t.archive_manifest_key, t.updated_at_ms, \
                            l.epoch AS lease_epoch \
                     FROM session_threads t \
                     JOIN session_thread_leases l \
                       ON l.workspace_id = t.workspace_id AND l.session_id = t.session_id AND l.thread_id = t.thread_id \
                     WHERE t.ready_kind IN ('immediate', 'delayed') AND t.wake_at_ms <= {p1} AND l.lease_expires_at_ms <= {p2} \
                     ORDER BY t.wake_at_ms ASC, t.thread_id ASC \
                     LIMIT {p3}",
                    p1 = p(d, 1),
                    p2 = p(d, 2),
                    p3 = p(d, 3),
                );
                let rows = sqlx::query(&sql)
                    .bind(now_ms)
                    .bind(now_ms)
                    .bind(limit as i64)
                    .fetch_all(&self.pool)
                    .await
                    .map_err(map_db_err)?;
                rows.into_iter()
                    .map(|row| {
                        let head = SessionThreadHead {
                            workspace_id: get_text(&row, "workspace_id")?,
                            session_id: get_text(&row, "session_id")?,
                            thread_id: get_text(&row, "thread_id")?,
                            applied_seq: row.get::<i64, _>("applied_seq") as u64,
                            base_seq: row.get::<i64, _>("base_seq") as u64,
                            settled_seq: row.get::<i64, _>("settled_seq") as u64,
                            calls_settled_seq: row.get::<i64, _>("calls_settled_seq") as u64,
                            last_input_seq: row.get::<i64, _>("last_input_seq") as u64,
                            consumed_input_seq: row.get::<i64, _>("consumed_input_seq") as u64,
                            outcome_seq: row.get::<i64, _>("outcome_seq") as u64,
                            outcome_iteration: row.get::<i64, _>("outcome_iteration") as u64,
                            interrupt_seq: row.get::<i64, _>("interrupt_seq") as u64,
                            active_turn_id: get_opt_text(&row, "active_turn_id")?,
                            phase: get_text(&row, "phase")?,
                            ready_kind: get_text(&row, "ready_kind")?,
                            wake_at_ms: row.get("wake_at_ms"),
                            open_calls_count: row.get::<i64, _>("open_calls_count") as u64,
                            archived_seq: row.get::<i64, _>("archived_seq") as u64,
                            archive_manifest_key: get_opt_text(&row, "archive_manifest_key")?,
                            updated_at_ms: row.get("updated_at_ms"),
                        };
                        let key = ThreadKey::new(&head.workspace_id, &head.session_id, &head.thread_id);
                        let epoch = row.get::<i64, _>("lease_epoch") as u64;
                        Ok((key, head, epoch))
                    })
                    .collect()
            }

        }
    };
}
