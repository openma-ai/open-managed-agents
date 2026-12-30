//! Core 6-CAS lock-free SQL primitives, compaction cutover, archive watermark CAS & hot-table GC.

macro_rules! impl_sqlx_cas_methods {
    ($struct_name:ident, $dialect:expr) => {
        impl $struct_name {
            async fn select_head_with<'e, E>(
                exec: E,
                key: &ThreadKey,
            ) -> Result<SessionThreadHead, StorageError>
            where
                E: sqlx::Executor<'e, Database = <Self as SqlxDbMarker>::Db>,
            {
                let d = $dialect;
                let sql = format!(
                    "SELECT workspace_id, session_id, thread_id, applied_seq, base_seq, settled_seq, \
                            calls_settled_seq, last_input_seq, consumed_input_seq, outcome_seq, \
                            outcome_iteration, interrupt_seq, active_turn_id, phase, ready_kind, \
                            wake_at_ms, open_calls_count, archived_seq, archive_manifest_key, updated_at_ms \
                     FROM session_threads \
                     WHERE workspace_id = {p1} AND session_id = {p2} AND thread_id = {p3}",
                    p1 = p(d, 1),
                    p2 = p(d, 2),
                    p3 = p(d, 3),
                );
                let row = sqlx::query(&sql)
                    .bind(&key.workspace_id)
                    .bind(&key.session_id)
                    .bind(&key.thread_id)
                    .fetch_optional(exec)
                    .await
                    .map_err(map_db_err)?
                    .ok_or_else(|| StorageError::NotFound(format!("thread {}", key.thread_id)))?;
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
                    wake_at_ms: row.get::<Option<i64>, _>("wake_at_ms"),
                    open_calls_count: row.get::<i64, _>("open_calls_count") as u64,
                    archived_seq: row.get::<i64, _>("archived_seq") as u64,
                    archive_manifest_key: get_opt_text(&row, "archive_manifest_key")?,
                    updated_at_ms: row.get::<i64, _>("updated_at_ms"),
                })
            }

            async fn select_lease_with<'e, E>(
                exec: E,
                key: &ThreadKey,
            ) -> Result<SessionThreadLease, StorageError>
            where
                E: sqlx::Executor<'e, Database = <Self as SqlxDbMarker>::Db>,
            {
                let d = $dialect;
                let sql = format!(
                    "SELECT workspace_id, session_id, thread_id, epoch, owner_id, \
                            lease_expires_at_ms, last_heartbeat_ms \
                     FROM session_thread_leases \
                     WHERE workspace_id = {p1} AND session_id = {p2} AND thread_id = {p3}",
                    p1 = p(d, 1),
                    p2 = p(d, 2),
                    p3 = p(d, 3),
                );
                let row = sqlx::query(&sql)
                    .bind(&key.workspace_id)
                    .bind(&key.session_id)
                    .bind(&key.thread_id)
                    .fetch_optional(exec)
                    .await
                    .map_err(map_db_err)?
                    .ok_or_else(|| StorageError::NotFound(format!("lease {}", key.thread_id)))?;
                Ok(SessionThreadLease {
                    workspace_id: get_text(&row, "workspace_id")?,
                    session_id: get_text(&row, "session_id")?,
                    thread_id: get_text(&row, "thread_id")?,
                    epoch: row.get::<i64, _>("epoch") as u64,
                    owner_id: get_opt_text(&row, "owner_id")?,
                    lease_expires_at_ms: row.get::<i64, _>("lease_expires_at_ms"),
                    last_heartbeat_ms: row.get::<i64, _>("last_heartbeat_ms"),
                })
            }

            pub(super) async fn cas_ensure_thread(
                &self,
                key: &ThreadKey,
                now_ms: i64,
            ) -> Result<SessionThreadHead, StorageError> {
                let (thread_sql, lease_sql) = ensure_thread_sql($dialect);
                let mut tx = self.pool.begin().await.map_err(map_db_err)?;
                sqlx::query(&thread_sql)
                    .bind(&key.workspace_id)
                    .bind(&key.session_id)
                    .bind(&key.thread_id)
                    .bind(now_ms)
                    .execute(&mut *tx)
                    .await
                    .map_err(map_db_err)?;
                sqlx::query(&lease_sql)
                    .bind(&key.workspace_id)
                    .bind(&key.session_id)
                    .bind(&key.thread_id)
                    .execute(&mut *tx)
                    .await
                    .map_err(map_db_err)?;
                let head = Self::select_head_with(&mut *tx, key).await?;
                tx.commit().await.map_err(map_db_err)?;
                Ok(head)
            }

            pub(super) async fn cas_acquire_lease(
                &self,
                key: &ThreadKey,
                expected_epoch: u64,
                owner_id: &str,
                now_ms: i64,
                ttl_ms: i64,
            ) -> Result<SessionThreadLease, StorageError> {
                let sql = render_cas_sql($dialect, CasStatementKind::AcquireLease);
                let mut tx = self.pool.begin().await.map_err(map_db_err)?;
                let res = sqlx::query(&sql)
                    .bind(owner_id)
                    .bind(now_ms + ttl_ms)
                    .bind(now_ms)
                    .bind(&key.workspace_id)
                    .bind(&key.session_id)
                    .bind(&key.thread_id)
                    .bind(expected_epoch as i64)
                    .bind(now_ms)
                    .execute(&mut *tx)
                    .await
                    .map_err(map_db_err)?;
                if res.rows_affected() != 1 {
                    tx.rollback().await.map_err(map_db_err)?;
                    return Err(StorageError::CasConflict {
                        entity: "session_thread_leases",
                        detail: format!("acquire_lease CAS failed for epoch={expected_epoch}"),
                    });
                }
                let lease = Self::select_lease_with(&mut *tx, key).await?;
                tx.commit().await.map_err(map_db_err)?;
                Ok(lease)
            }

            pub(super) async fn cas_renew_lease(
                &self,
                key: &ThreadKey,
                epoch: u64,
                owner_id: &str,
                now_ms: i64,
                ttl_ms: i64,
            ) -> Result<SessionThreadLease, StorageError> {
                let sql = render_cas_sql($dialect, CasStatementKind::RenewLease);
                let mut tx = self.pool.begin().await.map_err(map_db_err)?;
                let res = sqlx::query(&sql)
                    .bind(now_ms + ttl_ms)
                    .bind(now_ms)
                    .bind(&key.workspace_id)
                    .bind(&key.session_id)
                    .bind(&key.thread_id)
                    .bind(epoch as i64)
                    .bind(owner_id)
                    .execute(&mut *tx)
                    .await
                    .map_err(map_db_err)?;
                if res.rows_affected() != 1 {
                    tx.rollback().await.map_err(map_db_err)?;
                    return Err(StorageError::LeaseFenceRejected {
                        expected_epoch: epoch,
                    });
                }
                let lease = Self::select_lease_with(&mut *tx, key).await?;
                tx.commit().await.map_err(map_db_err)?;
                Ok(lease)
            }

            pub(super) async fn cas_release_lease(
                &self,
                key: &ThreadKey,
                epoch: u64,
                owner_id: &str,
                now_ms: i64,
            ) -> Result<bool, StorageError> {
                let sql = render_cas_sql($dialect, CasStatementKind::ReleaseLeaseOnSettle);
                let res = sqlx::query(&sql)
                    .bind(now_ms)
                    .bind(now_ms)
                    .bind(&key.workspace_id)
                    .bind(&key.session_id)
                    .bind(&key.thread_id)
                    .bind(epoch as i64)
                    .bind(owner_id)
                    .execute(&self.pool)
                    .await
                    .map_err(map_db_err)?;
                Ok(res.rows_affected() == 1)
            }

            pub(super) async fn cas_append_user_events(
                &self,
                key: &ThreadKey,
                expected_applied_seq: u64,
                events: &[NewEventInput],
                now_ms: i64,
            ) -> Result<(SessionThreadHead, Vec<SessionEventRecord>), StorageError> {
                let insert_sql = render_cas_sql($dialect, CasStatementKind::InsertSessionEvent);
                let head_sql = render_cas_sql($dialect, CasStatementKind::AdvanceHeadOnUserAppend);
                let mut tx = self.pool.begin().await.map_err(map_db_err)?;

                let mut out_events = Vec::with_capacity(events.len());
                let mut next_input_seq: i64 = 0;
                let mut closed_calls: i64 = 0;

                for (idx, ev) in events.iter().enumerate() {
                    let seq = expected_applied_seq + (idx as u64) + 1;
                    if ev.is_user_input {
                        next_input_seq = seq as i64;
                    }
                    if ev.closes_open_call() {
                        closed_calls += 1;
                    }
                    let payload_str = encode_stored_event_payload(
                        &ev.payload,
                        crate::inline_payload_zstd_enabled(),
                    );
                    if let Err(err) = sqlx::query(&insert_sql)
                        .bind(&key.workspace_id)
                        .bind(&key.session_id)
                        .bind(&key.thread_id)
                        .bind(seq as i64)
                        .bind(&ev.event_id)
                        .bind(&ev.event_type)
                        .bind(&ev.dedupe_key)
                        .bind(&payload_str)
                        .bind(ev.created_at_ms)
                        .execute(&mut *tx)
                        .await
                    {
                        let _ = tx.rollback().await;
                        let mapped = map_db_err(err);
                        // Distinguish thread_seq CAS conflict vs duplicate event_id/dedupe_key
                        // across SQLite, PostgreSQL, and MySQL (`uk_se_thread_seq`).
                        if let StorageError::Duplicate(ref msg) = mapped
                            && (msg.contains("thread_seq") || msg.contains("uk_se_thread_seq"))
                        {
                            return Err(StorageError::CasConflict {
                                entity: "session_events",
                                detail: msg.clone(),
                            });
                        }
                        return Err(mapped);
                    }
                    out_events.push(SessionEventRecord {
                        workspace_id: key.workspace_id.clone(),
                        session_id: key.session_id.clone(),
                        thread_id: key.thread_id.clone(),
                        thread_seq: seq,
                        event_id: ev.event_id.clone(),
                        event_type: ev.event_type.clone(),
                        dedupe_key: ev.dedupe_key.clone(),
                        payload: ev.payload.clone(),
                        created_at_ms: ev.created_at_ms,
                    });
                }

                let next_applied = (expected_applied_seq + (events.len() as u64)) as i64;
                let res = sqlx::query(&head_sql)
                    .bind(next_applied)
                    .bind(closed_calls)
                    .bind(closed_calls)
                    .bind(next_input_seq)
                    .bind(next_input_seq)
                    .bind(closed_calls)
                    .bind(closed_calls)
                    .bind(next_input_seq)
                    .bind(next_input_seq)
                    .bind(now_ms)
                    .bind(closed_calls)
                    .bind(closed_calls)
                    .bind(closed_calls)
                    .bind(closed_calls)
                    .bind(closed_calls)
                    .bind(closed_calls)
                    .bind(next_input_seq)
                    .bind(next_input_seq)
                    .bind(now_ms)
                    .bind(&key.workspace_id)
                    .bind(&key.session_id)
                    .bind(&key.thread_id)
                    .bind(expected_applied_seq as i64)
                    .execute(&mut *tx)
                    .await
                    .map_err(map_db_err)?;

                if res.rows_affected() != 1 {
                    tx.rollback().await.map_err(map_db_err)?;
                    return Err(StorageError::CasConflict {
                        entity: "session_threads",
                        detail: format!(
                            "append_user_events CAS failed for applied_seq={expected_applied_seq}"
                        ),
                    });
                }

                let head = Self::select_head_with(&mut *tx, key).await?;
                tx.commit().await.map_err(map_db_err)?;
                Ok((head, out_events))
            }

            pub(super) async fn cas_commit_runner_events(
                &self,
                key: &ThreadKey,
                owner_id: &str,
                epoch: u64,
                events: &[NewEventInput],
                patch: &ThreadHeadPatch,
            ) -> Result<(SessionThreadHead, Vec<SessionEventRecord>), StorageError> {
                let guard_sql = render_cas_sql($dialect, CasStatementKind::EpochGuardCheck);
                let insert_sql = render_cas_sql($dialect, CasStatementKind::InsertSessionEvent);
                let head_sql = render_cas_sql($dialect, CasStatementKind::AdvanceHeadOnRunnerCommit);
                let mut tx = self.pool.begin().await.map_err(map_db_err)?;

                // Statement 0: NOT NULL subquery epoch fence
                let guard_res = sqlx::query(&guard_sql)
                    .bind(epoch as i64)
                    .bind(owner_id)
                    .bind(patch.now_ms)
                    .bind(&key.workspace_id)
                    .bind(&key.session_id)
                    .bind(&key.thread_id)
                    .execute(&mut *tx)
                    .await;
                match guard_res {
                    Ok(r) if r.rows_affected() == 1 => {}
                    Ok(_) => {
                        tx.rollback().await.map_err(map_db_err)?;
                        return Err(StorageError::LeaseFenceRejected {
                            expected_epoch: epoch,
                        });
                    }
                    Err(e) => {
                        let _ = tx.rollback().await;
                        return match map_db_err(e) {
                            StorageError::LeaseFenceRejected { .. } => {
                                Err(StorageError::LeaseFenceRejected {
                                    expected_epoch: epoch,
                                })
                            }
                            other => Err(other),
                        };
                    }
                }

                let mut out_events = Vec::with_capacity(events.len());
                for (idx, ev) in events.iter().enumerate() {
                    let seq = patch.expected_applied_seq + (idx as u64) + 1;
                    let payload_str = encode_stored_event_payload(
                        &ev.payload,
                        crate::inline_payload_zstd_enabled(),
                    );
                    if let Err(err) = sqlx::query(&insert_sql)
                        .bind(&key.workspace_id)
                        .bind(&key.session_id)
                        .bind(&key.thread_id)
                        .bind(seq as i64)
                        .bind(&ev.event_id)
                        .bind(&ev.event_type)
                        .bind(&ev.dedupe_key)
                        .bind(&payload_str)
                        .bind(ev.created_at_ms)
                        .execute(&mut *tx)
                        .await
                    {
                        let _ = tx.rollback().await;
                        let mapped = map_db_err(err);
                        // Concurrent user steering / `user.interrupt` advancing `thread_seq` is a
                        // retriable CAS conflict across SQLite, PostgreSQL, and MySQL (`uk_se_thread_seq`).
                        if let StorageError::Duplicate(ref msg) = mapped
                            && (msg.contains("thread_seq") || msg.contains("uk_se_thread_seq"))
                        {
                            return Err(StorageError::CasConflict {
                                entity: "session_events",
                                detail: msg.clone(),
                            });
                        }
                        return Err(mapped);
                    }
                    out_events.push(SessionEventRecord {
                        workspace_id: key.workspace_id.clone(),
                        session_id: key.session_id.clone(),
                        thread_id: key.thread_id.clone(),
                        thread_seq: seq,
                        event_id: ev.event_id.clone(),
                        event_type: ev.event_type.clone(),
                        dedupe_key: ev.dedupe_key.clone(),
                        payload: ev.payload.clone(),
                        created_at_ms: ev.created_at_ms,
                    });
                }

                let next_applied = (patch.expected_applied_seq + (events.len() as u64)) as i64;
                let res = sqlx::query(&head_sql)
                    .bind(next_applied)
                    .bind(patch.next_settled_seq.map(|v| v as i64))
                    .bind(patch.next_calls_settled_seq.map(|v| v as i64))
                    .bind(patch.next_consumed_input_seq.map(|v| v as i64))
                    .bind(&patch.next_phase)
                    .bind(&patch.next_ready_kind)
                    .bind(patch.next_wake_at_ms)
                    .bind(patch.next_open_calls_count as i64)
                    .bind(&patch.next_active_turn_id)
                    .bind(patch.now_ms)
                    .bind(&key.workspace_id)
                    .bind(&key.session_id)
                    .bind(&key.thread_id)
                    .bind(patch.expected_applied_seq as i64)
                    .execute(&mut *tx)
                    .await
                    .map_err(map_db_err)?;

                if res.rows_affected() != 1 {
                    tx.rollback().await.map_err(map_db_err)?;
                    return Err(StorageError::CasConflict {
                        entity: "session_threads",
                        detail: format!(
                            "commit_runner_events CAS failed for applied_seq={}",
                            patch.expected_applied_seq
                        ),
                    });
                }

                let head = Self::select_head_with(&mut *tx, key).await?;
                tx.commit().await.map_err(map_db_err)?;
                Ok((head, out_events))
            }

            pub(super) async fn cas_settle_thread(
                &self,
                key: &ThreadKey,
                owner_id: &str,
                epoch: u64,
                expected_applied_seq: u64,
                consumed_input_seq: u64,
                now_ms: i64,
            ) -> Result<SessionThreadHead, StorageError> {
                let guard_sql = render_cas_sql($dialect, CasStatementKind::EpochGuardCheck);
                let settle_sql = render_cas_sql($dialect, CasStatementKind::SettleThreadHead);
                let release_sql = render_cas_sql($dialect, CasStatementKind::ReleaseLeaseOnSettle);
                let mut tx = self.pool.begin().await.map_err(map_db_err)?;

                match sqlx::query(&guard_sql)
                    .bind(epoch as i64)
                    .bind(owner_id)
                    .bind(now_ms)
                    .bind(&key.workspace_id)
                    .bind(&key.session_id)
                    .bind(&key.thread_id)
                    .execute(&mut *tx)
                    .await
                {
                    Ok(r) if r.rows_affected() == 1 => {}
                    Ok(_) => {
                        tx.rollback().await.map_err(map_db_err)?;
                        return Err(StorageError::LeaseFenceRejected {
                            expected_epoch: epoch,
                        });
                    }
                    Err(e) => {
                        let _ = tx.rollback().await;
                        return match map_db_err(e) {
                            StorageError::LeaseFenceRejected { .. } => {
                                Err(StorageError::LeaseFenceRejected {
                                    expected_epoch: epoch,
                                })
                            }
                            other => Err(other),
                        };
                    }
                }

                let ci = consumed_input_seq as i64;
                let res = sqlx::query(&settle_sql)
                    .bind(ci)
                    .bind(ci)
                    .bind(ci)
                    .bind(ci)
                    .bind(ci)
                    .bind(ci)
                    .bind(now_ms)
                    .bind(now_ms)
                    .bind(&key.workspace_id)
                    .bind(&key.session_id)
                    .bind(&key.thread_id)
                    .bind(expected_applied_seq as i64)
                    .execute(&mut *tx)
                    .await
                    .map_err(map_db_err)?;

                if res.rows_affected() != 1 {
                    tx.rollback().await.map_err(map_db_err)?;
                    return Err(StorageError::CasConflict {
                        entity: "session_threads",
                        detail: format!(
                            "settle_thread CAS failed for applied_seq={expected_applied_seq}"
                        ),
                    });
                }

                sqlx::query(&release_sql)
                    .bind(now_ms)
                    .bind(now_ms)
                    .bind(&key.workspace_id)
                    .bind(&key.session_id)
                    .bind(&key.thread_id)
                    .bind(epoch as i64)
                    .bind(owner_id)
                    .execute(&mut *tx)
                    .await
                    .map_err(map_db_err)?;

                let head = Self::select_head_with(&mut *tx, key).await?;
                tx.commit().await.map_err(map_db_err)?;
                Ok(head)
            }

            #[allow(clippy::too_many_arguments)]
            pub(super) async fn cas_park_thread_for_calls(
                &self,
                key: &ThreadKey,
                owner_id: &str,
                epoch: u64,
                expected_applied_seq: u64,
                consumed_input_seq: u64,
                open_calls_count: u64,
                now_ms: i64,
            ) -> Result<SessionThreadHead, StorageError> {
                let guard_sql = render_cas_sql($dialect, CasStatementKind::EpochGuardCheck);
                let park_sql = render_cas_sql($dialect, CasStatementKind::ParkThreadForCalls);
                let release_sql = render_cas_sql($dialect, CasStatementKind::ReleaseLeaseOnSettle);
                let mut tx = self.pool.begin().await.map_err(map_db_err)?;

                match sqlx::query(&guard_sql)
                    .bind(epoch as i64)
                    .bind(owner_id)
                    .bind(now_ms)
                    .bind(&key.workspace_id)
                    .bind(&key.session_id)
                    .bind(&key.thread_id)
                    .execute(&mut *tx)
                    .await
                {
                    Ok(r) if r.rows_affected() == 1 => {}
                    Ok(_) => {
                        tx.rollback().await.map_err(map_db_err)?;
                        return Err(StorageError::LeaseFenceRejected {
                            expected_epoch: epoch,
                        });
                    }
                    Err(e) => {
                        let _ = tx.rollback().await;
                        return match map_db_err(e) {
                            StorageError::LeaseFenceRejected { .. } => {
                                Err(StorageError::LeaseFenceRejected {
                                    expected_epoch: epoch,
                                })
                            }
                            other => Err(other),
                        };
                    }
                }

                let ci = consumed_input_seq as i64;
                let res = sqlx::query(&park_sql)
                    .bind(ci)
                    .bind(ci)
                    .bind(open_calls_count.max(1) as i64)
                    .bind(now_ms)
                    .bind(&key.workspace_id)
                    .bind(&key.session_id)
                    .bind(&key.thread_id)
                    .bind(expected_applied_seq as i64)
                    .execute(&mut *tx)
                    .await
                    .map_err(map_db_err)?;

                if res.rows_affected() != 1 {
                    tx.rollback().await.map_err(map_db_err)?;
                    return Err(StorageError::CasConflict {
                        entity: "session_threads",
                        detail: format!(
                            "park_thread_for_calls CAS failed for applied_seq={expected_applied_seq}"
                        ),
                    });
                }

                sqlx::query(&release_sql)
                    .bind(now_ms)
                    .bind(now_ms)
                    .bind(&key.workspace_id)
                    .bind(&key.session_id)
                    .bind(&key.thread_id)
                    .bind(epoch as i64)
                    .bind(owner_id)
                    .execute(&mut *tx)
                    .await
                    .map_err(map_db_err)?;

                let head = Self::select_head_with(&mut *tx, key).await?;
                tx.commit().await.map_err(map_db_err)?;
                Ok(head)
            }


            #[allow(clippy::too_many_arguments)]
            pub(super) async fn cas_commit_compaction_cutover(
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
                let d = $dialect;
                let mut tx = self.pool.begin().await.map_err(map_db_err)?;

                // 1. Atomic NOT NULL subquery epoch fence
                let guard_sql = render_cas_sql(d, CasStatementKind::EpochGuardCheck);
                let g_res = sqlx::query(&guard_sql)
                    .bind(epoch as i64)
                    .bind(owner_id)
                    .bind(now_ms)
                    .bind(&key.workspace_id)
                    .bind(&key.session_id)
                    .bind(&key.thread_id)
                    .execute(&mut *tx)
                    .await
                    .map_err(|e| match map_db_err(e) {
                        StorageError::LeaseFenceRejected { .. } => {
                            StorageError::LeaseFenceRejected {
                                expected_epoch: epoch,
                            }
                        }
                        other => other,
                    })?;
                if g_res.rows_affected() != 1 {
                    tx.rollback().await.map_err(map_db_err)?;
                    return Err(StorageError::LeaseFenceRejected {
                        expected_epoch: epoch,
                    });
                }

                // 2. Append durable `session.compaction` event at `expected_applied_seq + 1`
                let next_applied = expected_applied_seq + 1;
                let insert_sql = render_cas_sql(d, CasStatementKind::InsertSessionEvent);
                sqlx::query(&insert_sql)
                    .bind(&key.workspace_id)
                    .bind(&key.session_id)
                    .bind(&key.thread_id)
                    .bind(next_applied as i64)
                    .bind(&compaction_event.event_id)
                    .bind(&compaction_event.event_type)
                    .bind(&compaction_event.dedupe_key)
                    .bind(encode_stored_event_payload(
                        &compaction_event.payload,
                        crate::inline_payload_zstd_enabled(),
                    ))
                    .bind(compaction_event.created_at_ms)
                    .execute(&mut *tx)
                    .await
                    .map_err(map_db_err)?;

                // 3. Monotonic CAS advancing `base_seq` + `applied_seq` guarded by `open_calls_count = 0`
                let upd_sql = render_cas_sql(d, CasStatementKind::CommitCompactionBase);
                let res = sqlx::query(&upd_sql)
                    .bind(next_applied as i64)
                    .bind(next_base_seq as i64)
                    .bind(expected_applied_seq as i64)
                    .bind(next_applied as i64)
                    .bind(expected_applied_seq as i64)
                    .bind(next_applied as i64)
                    .bind(now_ms)
                    .bind(&key.workspace_id)
                    .bind(&key.session_id)
                    .bind(&key.thread_id)
                    .bind(expected_applied_seq as i64)
                    .bind(expected_base_seq as i64)
                    .bind(next_base_seq as i64)
                    .bind(next_base_seq as i64)
                    .bind(next_base_seq as i64)
                    .execute(&mut *tx)
                    .await
                    .map_err(map_db_err)?;
                if res.rows_affected() != 1 {
                    tx.rollback().await.map_err(map_db_err)?;
                    return Err(StorageError::CasConflict {
                        entity: "session_threads",
                        detail: format!(
                            "compaction cutover CAS rejected for applied_seq={expected_applied_seq}, base_seq={expected_base_seq} -> {next_base_seq}"
                        ),
                    });
                }

                let head = Self::select_head_with(&mut *tx, key).await?;
                tx.commit().await.map_err(map_db_err)?;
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
                Ok((head, rec))
            }

            pub(super) async fn cas_commit_archive_watermark(
                &self,
                key: &ThreadKey,
                expected_archived_seq: u64,
                next_archived_seq: u64,
                manifest_key: &str,
                allow_dormant_freeze: bool,
                now_ms: i64,
            ) -> Result<SessionThreadHead, StorageError> {
                let d = $dialect;
                let sql = render_cas_sql(d, CasStatementKind::CommitArchiveWatermark);
                let next = next_archived_seq as i64;
                let freeze_flag: i64 = if allow_dormant_freeze { 1 } else { 0 };
                let mut tx = self.pool.begin().await.map_err(map_db_err)?;
                let res = sqlx::query(&sql)
                    .bind(next)
                    .bind(manifest_key)
                    .bind(now_ms)
                    .bind(freeze_flag)
                    .bind(&key.workspace_id)
                    .bind(&key.session_id)
                    .bind(&key.thread_id)
                    .bind(expected_archived_seq as i64)
                    .bind(next)
                    .bind(next)
                    .bind(next)
                    .bind(next)
                    .bind(freeze_flag)
                    .bind(next)
                    .bind(freeze_flag)
                    .bind(next)
                    .execute(&mut *tx)
                    .await
                    .map_err(map_db_err)?;
                if res.rows_affected() != 1 {
                    tx.rollback().await.map_err(map_db_err)?;
                    return Err(StorageError::CasConflict {
                        entity: "session_threads",
                        detail: format!(
                            "commit_archive_watermark CAS rejected for archived_seq={expected_archived_seq} -> {next_archived_seq} (freeze={allow_dormant_freeze})"
                        ),
                    });
                }
                let head = Self::select_head_with(&mut *tx, key).await?;
                tx.commit().await.map_err(map_db_err)?;
                Ok(head)
            }

            pub(super) async fn cas_gc_archived_events(&self, key: &ThreadKey) -> Result<u64, StorageError> {
                let d = $dialect;
                let sql = render_cas_sql(d, CasStatementKind::GcArchivedEvents);
                let res = sqlx::query(&sql)
                    .bind(&key.workspace_id)
                    .bind(&key.session_id)
                    .bind(&key.thread_id)
                    .bind(&key.workspace_id)
                    .bind(&key.session_id)
                    .bind(&key.thread_id)
                    .execute(&self.pool)
                    .await
                    .map_err(map_db_err)?;
                Ok(res.rows_affected())
            }

        }
    };
}
