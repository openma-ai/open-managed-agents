//! Real `sqlx` SQLite, PostgreSQL, and MySQL implementations of `StoragePort`.
//!
//! All three relational engines execute the exact same 6 lock-free CAS primitives from
//! `cas_sql.rs` and the exact same 16+2 zero-FK DDL from `openma_core::schema`.

use async_trait::async_trait;
use openma_core::protocol::{
    AgentRecord, BondRecord, CredentialRecord, SessionEventRecord, SessionRecord,
    SessionThreadHead, SessionThreadLease, SessionWatermarkVector, VaultRecord,
};
use openma_core::schema::{SqlDialect, render_v2_kernel_ddl};
use sqlx::Row;
use sqlx::mysql::MySqlPool;
use sqlx::postgres::PgPool;
use sqlx::sqlite::{
    SqliteConnectOptions, SqliteJournalMode, SqlitePool, SqlitePoolOptions, SqliteSynchronous,
};
use std::str::FromStr;
use std::time::Duration;

use crate::cas_sql::{CasStatementKind, render_cas_sql};
use crate::{NewEventInput, StorageError, StoragePort, ThreadHeadPatch, ThreadKey};

fn map_db_err(err: sqlx::Error) -> StorageError {
    if let sqlx::Error::Database(db_err) = &err {
        if db_err.is_unique_violation() {
            return StorageError::Duplicate(db_err.message().to_string());
        }
        let msg = db_err.message();
        let upper = msg.to_uppercase();
        if upper.contains("NOT NULL")
            || upper.contains("NULL VALUE")
            || upper.contains("CANNOT BE NULL")
        {
            return StorageError::LeaseFenceRejected { expected_epoch: 0 };
        }
    }
    StorageError::Backend(err.to_string())
}

/// Decodes a UTF-8 text column across SQLite, PostgreSQL, and MySQL `COLLATE utf8mb4_bin`.
/// MySQL sets `ColumnFlags::BINARY` on `utf8mb4_bin` columns, which `sqlx-mysql` classifies as
/// `VARBINARY`/`LONGBLOB` rather than `VARCHAR`, so we transparently fall back to `Vec<u8>`.
fn get_text<R: sqlx::Row>(row: &R, col: &str) -> Result<String, StorageError>
where
    for<'a> &'a str: sqlx::ColumnIndex<R>,
    for<'a> String: sqlx::Decode<'a, R::Database> + sqlx::Type<R::Database>,
    for<'a> Vec<u8>: sqlx::Decode<'a, R::Database> + sqlx::Type<R::Database>,
{
    match row.try_get::<String, _>(col) {
        Ok(s) => Ok(s),
        Err(_) => {
            let bytes = row.try_get::<Vec<u8>, _>(col).map_err(map_db_err)?;
            String::from_utf8(bytes).map_err(|e| StorageError::Backend(e.to_string()))
        }
    }
}

fn get_opt_text<R: sqlx::Row>(row: &R, col: &str) -> Result<Option<String>, StorageError>
where
    for<'a> &'a str: sqlx::ColumnIndex<R>,
    for<'a> Option<String>: sqlx::Decode<'a, R::Database> + sqlx::Type<R::Database>,
    for<'a> Option<Vec<u8>>: sqlx::Decode<'a, R::Database> + sqlx::Type<R::Database>,
{
    match row.try_get::<Option<String>, _>(col) {
        Ok(s) => Ok(s),
        Err(_) => match row.try_get::<Option<Vec<u8>>, _>(col).map_err(map_db_err)? {
            Some(bytes) => String::from_utf8(bytes)
                .map(Some)
                .map_err(|e| StorageError::Backend(e.to_string())),
            None => Ok(None),
        },
    }
}

fn p(dialect: SqlDialect, idx: usize) -> String {
    match dialect {
        SqlDialect::Postgres => format!("${idx}"),
        SqlDialect::Mysql | SqlDialect::Sqlite | SqlDialect::D1 => "?".to_string(),
    }
}

fn ensure_thread_sql(dialect: SqlDialect) -> (String, String) {
    let thread_sql = match dialect {
        SqlDialect::Mysql => format!(
            "INSERT IGNORE INTO session_threads \
             (workspace_id, session_id, thread_id, applied_seq, base_seq, settled_seq, calls_settled_seq, \
              last_input_seq, consumed_input_seq, outcome_seq, outcome_iteration, interrupt_seq, \
              active_turn_id, phase, ready_kind, wake_at_ms, open_calls_count, updated_at_ms) \
             VALUES ({p1}, {p2}, {p3}, 0, 0, 0, 0, 0, 0, 0, 0, 0, NULL, 'idle', 'none', NULL, 0, {p4})",
            p1 = p(dialect, 1),
            p2 = p(dialect, 2),
            p3 = p(dialect, 3),
            p4 = p(dialect, 4),
        ),
        SqlDialect::Postgres | SqlDialect::Sqlite | SqlDialect::D1 => format!(
            "INSERT INTO session_threads \
             (workspace_id, session_id, thread_id, applied_seq, base_seq, settled_seq, calls_settled_seq, \
              last_input_seq, consumed_input_seq, outcome_seq, outcome_iteration, interrupt_seq, \
              active_turn_id, phase, ready_kind, wake_at_ms, open_calls_count, updated_at_ms) \
             VALUES ({p1}, {p2}, {p3}, 0, 0, 0, 0, 0, 0, 0, 0, 0, NULL, 'idle', 'none', NULL, 0, {p4}) \
             ON CONFLICT (workspace_id, session_id, thread_id) DO NOTHING",
            p1 = p(dialect, 1),
            p2 = p(dialect, 2),
            p3 = p(dialect, 3),
            p4 = p(dialect, 4),
        ),
    };
    let lease_sql = match dialect {
        SqlDialect::Mysql => format!(
            "INSERT IGNORE INTO session_thread_leases \
             (workspace_id, session_id, thread_id, epoch, owner_id, lease_expires_at_ms, last_heartbeat_ms) \
             VALUES ({p1}, {p2}, {p3}, 0, NULL, 0, 0)",
            p1 = p(dialect, 1),
            p2 = p(dialect, 2),
            p3 = p(dialect, 3),
        ),
        SqlDialect::Postgres | SqlDialect::Sqlite | SqlDialect::D1 => format!(
            "INSERT INTO session_thread_leases \
             (workspace_id, session_id, thread_id, epoch, owner_id, lease_expires_at_ms, last_heartbeat_ms) \
             VALUES ({p1}, {p2}, {p3}, 0, NULL, 0, 0) \
             ON CONFLICT (workspace_id, session_id, thread_id) DO NOTHING",
            p1 = p(dialect, 1),
            p2 = p(dialect, 2),
            p3 = p(dialect, 3),
        ),
    };
    (thread_sql, lease_sql)
}

fn upsert_bond_sql(dialect: SqlDialect) -> String {
    match dialect {
        SqlDialect::Mysql => format!(
            "INSERT INTO bonds (workspace_id, bond_id, kind, endpoint, config_json, status, created_at_ms, updated_at_ms) \
             VALUES (?, ?, ?, ?, ?, ?, ?, ?) \
             ON DUPLICATE KEY UPDATE kind = VALUES(kind), endpoint = VALUES(endpoint), \
               config_json = VALUES(config_json), status = VALUES(status), updated_at_ms = VALUES(updated_at_ms)"
        ),
        SqlDialect::Postgres | SqlDialect::Sqlite | SqlDialect::D1 => format!(
            "INSERT INTO bonds (workspace_id, bond_id, kind, endpoint, config_json, status, created_at_ms, updated_at_ms) \
             VALUES ({p1}, {p2}, {p3}, {p4}, {p5}, {p6}, {p7}, {p8}) \
             ON CONFLICT (workspace_id, bond_id) DO UPDATE SET \
               kind = EXCLUDED.kind, endpoint = EXCLUDED.endpoint, \
               config_json = EXCLUDED.config_json, status = EXCLUDED.status, \
               updated_at_ms = EXCLUDED.updated_at_ms",
            p1 = p(dialect, 1),
            p2 = p(dialect, 2),
            p3 = p(dialect, 3),
            p4 = p(dialect, 4),
            p5 = p(dialect, 5),
            p6 = p(dialect, 6),
            p7 = p(dialect, 7),
            p8 = p(dialect, 8),
        ),
    }
}

fn upsert_kv_sql(dialect: SqlDialect) -> String {
    match dialect {
        SqlDialect::Mysql => "INSERT INTO kv_entries \
             (namespace, entry_key, value_json, expires_at_ms) \
             VALUES (?, ?, ?, ?) \
             ON DUPLICATE KEY UPDATE value_json = VALUES(value_json), expires_at_ms = VALUES(expires_at_ms)"
            .to_string(),
        SqlDialect::Postgres => "INSERT INTO kv_entries \
             (namespace, entry_key, value_json, expires_at_ms) \
             VALUES ($1, $2, $3, $4) \
             ON CONFLICT (namespace, entry_key) DO UPDATE SET \
               value_json = EXCLUDED.value_json, expires_at_ms = EXCLUDED.expires_at_ms"
            .to_string(),
        SqlDialect::Sqlite | SqlDialect::D1 => "INSERT INTO kv_entries \
             (namespace, entry_key, value_json, expires_at_ms) \
             VALUES (?, ?, ?, ?) \
             ON CONFLICT (namespace, entry_key) DO UPDATE SET \
               value_json = excluded.value_json, expires_at_ms = excluded.expires_at_ms"
            .to_string(),
    }
}

fn upsert_credential_sql(dialect: SqlDialect) -> String {
    match dialect {
        SqlDialect::Mysql => "INSERT INTO credentials \
             (workspace_id, vault_id, credential_id, kind, display_name, ciphertext, created_at_ms, updated_at_ms) \
             VALUES (?, ?, ?, ?, ?, ?, ?, ?) \
             ON DUPLICATE KEY UPDATE \
               kind = VALUES(kind), display_name = VALUES(display_name), \
               ciphertext = VALUES(ciphertext), updated_at_ms = VALUES(updated_at_ms)"
            .to_string(),
        SqlDialect::Postgres => "INSERT INTO credentials \
             (workspace_id, vault_id, credential_id, kind, display_name, ciphertext, created_at_ms, updated_at_ms) \
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8) \
             ON CONFLICT (workspace_id, vault_id, credential_id) DO UPDATE SET \
               kind = EXCLUDED.kind, display_name = EXCLUDED.display_name, \
               ciphertext = EXCLUDED.ciphertext, updated_at_ms = EXCLUDED.updated_at_ms"
            .to_string(),
        SqlDialect::Sqlite | SqlDialect::D1 => "INSERT INTO credentials \
             (workspace_id, vault_id, credential_id, kind, display_name, ciphertext, created_at_ms, updated_at_ms) \
             VALUES (?, ?, ?, ?, ?, ?, ?, ?) \
             ON CONFLICT (workspace_id, vault_id, credential_id) DO UPDATE SET \
               kind = excluded.kind, display_name = excluded.display_name, \
               ciphertext = excluded.ciphertext, updated_at_ms = excluded.updated_at_ms"
            .to_string(),
    }
}

pub struct SqlxSqliteStorage {
    pool: SqlitePool,
}

impl SqlxSqliteStorage {
    pub async fn connect(url: &str) -> Result<Self, StorageError> {
        let is_memory = url == "sqlite::memory:" || url.contains(":memory:");
        let mut opts = SqliteConnectOptions::from_str(url)
            .map_err(|e| StorageError::Backend(e.to_string()))?
            .create_if_missing(true)
            .busy_timeout(Duration::from_secs(5));
        if !is_memory {
            opts = opts
                .journal_mode(SqliteJournalMode::Wal)
                .synchronous(SqliteSynchronous::Normal);
        }
        let max_conns = if is_memory { 1 } else { 8 };
        let pool = SqlitePoolOptions::new()
            .max_connections(max_conns)
            .connect_with(opts)
            .await
            .map_err(map_db_err)?;
        let store = Self { pool };
        store.migrate().await?;
        Ok(store)
    }

    pub fn pool(&self) -> &SqlitePool {
        &self.pool
    }

    pub async fn migrate(&self) -> Result<(), StorageError> {
        for stmt in render_v2_kernel_ddl(SqlDialect::Sqlite) {
            sqlx::query(&stmt)
                .execute(&self.pool)
                .await
                .map_err(map_db_err)?;
        }
        Ok(())
    }
}

pub struct SqlxPostgresStorage {
    pool: PgPool,
}

impl SqlxPostgresStorage {
    pub async fn connect(url: &str) -> Result<Self, StorageError> {
        let pool = PgPool::connect(url).await.map_err(map_db_err)?;
        let store = Self { pool };
        store.migrate().await?;
        Ok(store)
    }

    pub fn pool(&self) -> &PgPool {
        &self.pool
    }

    pub async fn migrate(&self) -> Result<(), StorageError> {
        for stmt in render_v2_kernel_ddl(SqlDialect::Postgres) {
            sqlx::query(&stmt)
                .execute(&self.pool)
                .await
                .map_err(map_db_err)?;
        }
        Ok(())
    }
}

pub struct SqlxMysqlStorage {
    pool: MySqlPool,
}

impl SqlxMysqlStorage {
    pub async fn connect(url: &str) -> Result<Self, StorageError> {
        let pool = MySqlPool::connect(url).await.map_err(map_db_err)?;
        let store = Self { pool };
        store.migrate().await?;
        Ok(store)
    }

    pub fn pool(&self) -> &MySqlPool {
        &self.pool
    }

    pub async fn migrate(&self) -> Result<(), StorageError> {
        for stmt in render_v2_kernel_ddl(SqlDialect::Mysql) {
            sqlx::query(&stmt)
                .execute(&self.pool)
                .await
                .map_err(map_db_err)?;
        }
        Ok(())
    }
}

macro_rules! impl_sqlx_storage {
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
                            wake_at_ms, open_calls_count, updated_at_ms \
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
        }

        #[async_trait]
        impl StoragePort for $struct_name {
            async fn ensure_thread(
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

            async fn acquire_lease(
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

            async fn renew_lease(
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

            async fn append_user_events(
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
                    let payload_str = ev.payload.to_string();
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

            async fn commit_runner_events(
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
                    let payload_str = ev.payload.to_string();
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
                        return Err(map_db_err(err));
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

            async fn settle_thread(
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

            async fn list_thread_events(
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
                        let payload = serde_json::from_str(&raw)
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

            async fn list_session_delta(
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
                        let payload = serde_json::from_str(&raw)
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

            async fn read_head(&self, key: &ThreadKey) -> Result<SessionThreadHead, StorageError> {
                Self::select_head_with(&self.pool, key).await
            }

            async fn list_ready_threads(
                &self,
                now_ms: i64,
                limit: usize,
            ) -> Result<Vec<(ThreadKey, SessionThreadHead, u64)>, StorageError> {
                let d = $dialect;
                let sql = format!(
                    "SELECT t.workspace_id, t.session_id, t.thread_id, t.applied_seq, t.base_seq, \
                            t.settled_seq, t.calls_settled_seq, t.last_input_seq, t.consumed_input_seq, \
                            t.outcome_seq, t.outcome_iteration, t.interrupt_seq, t.active_turn_id, \
                            t.phase, t.ready_kind, t.wake_at_ms, t.open_calls_count, t.updated_at_ms, \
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
                            updated_at_ms: row.get("updated_at_ms"),
                        };
                        let key = ThreadKey::new(&head.workspace_id, &head.session_id, &head.thread_id);
                        let epoch = row.get::<i64, _>("lease_epoch") as u64;
                        Ok((key, head, epoch))
                    })
                    .collect()
            }

            async fn create_agent(&self, agent: AgentRecord) -> Result<AgentRecord, StorageError> {
                let d = $dialect;
                let a_sql = format!(
                    "INSERT INTO agents (workspace_id, agent_id, name, latest_version, archived_at_ms, created_at_ms, updated_at_ms) \
                     VALUES ({p1}, {p2}, {p3}, {p4}, NULL, {p5}, {p6})",
                    p1 = p(d, 1),
                    p2 = p(d, 2),
                    p3 = p(d, 3),
                    p4 = p(d, 4),
                    p5 = p(d, 5),
                    p6 = p(d, 6),
                );
                let v_sql = format!(
                    "INSERT INTO agent_versions (workspace_id, agent_id, version, provider, model, harness, spec_json, created_at_ms) \
                     VALUES ({p1}, {p2}, {p3}, {p4}, {p5}, {p6}, {p7}, {p8})",
                    p1 = p(d, 1),
                    p2 = p(d, 2),
                    p3 = p(d, 3),
                    p4 = p(d, 4),
                    p5 = p(d, 5),
                    p6 = p(d, 6),
                    p7 = p(d, 7),
                    p8 = p(d, 8),
                );
                let mut tx = self.pool.begin().await.map_err(map_db_err)?;
                sqlx::query(&a_sql)
                    .bind(&agent.workspace_id)
                    .bind(&agent.agent_id)
                    .bind(&agent.name)
                    .bind(agent.version as i64)
                    .bind(agent.created_at_ms)
                    .bind(agent.updated_at_ms)
                    .execute(&mut *tx)
                    .await
                    .map_err(map_db_err)?;
                sqlx::query(&v_sql)
                    .bind(&agent.workspace_id)
                    .bind(&agent.agent_id)
                    .bind(agent.version as i64)
                    .bind(&agent.provider)
                    .bind(&agent.model)
                    .bind(&agent.harness)
                    .bind(agent.spec.to_string())
                    .bind(agent.created_at_ms)
                    .execute(&mut *tx)
                    .await
                    .map_err(map_db_err)?;
                tx.commit().await.map_err(map_db_err)?;
                Ok(agent)
            }

            async fn get_agent(
                &self,
                workspace_id: &str,
                agent_id: &str,
            ) -> Result<Option<AgentRecord>, StorageError> {
                let d = $dialect;
                let sql = format!(
                    "SELECT a.workspace_id, a.agent_id, a.name, a.latest_version, \
                            v.provider, v.model, v.harness, v.spec_json, a.created_at_ms, a.updated_at_ms \
                     FROM agents a \
                     JOIN agent_versions v ON v.workspace_id = a.workspace_id AND v.agent_id = a.agent_id AND v.version = a.latest_version \
                     WHERE a.workspace_id = {p1} AND a.agent_id = {p2}",
                    p1 = p(d, 1),
                    p2 = p(d, 2),
                );
                let opt = sqlx::query(&sql)
                    .bind(workspace_id)
                    .bind(agent_id)
                    .fetch_optional(&self.pool)
                    .await
                    .map_err(map_db_err)?;
                opt.map(|row| {
                    let raw = get_text(&row, "spec_json")?;
                    let spec = serde_json::from_str(&raw)
                        .map_err(|e| StorageError::Backend(e.to_string()))?;
                    Ok(AgentRecord {
                        workspace_id: get_text(&row, "workspace_id")?,
                        agent_id: get_text(&row, "agent_id")?,
                        name: get_text(&row, "name")?,
                        version: row.get::<i64, _>("latest_version") as u64,
                        provider: get_text(&row, "provider")?,
                        model: get_text(&row, "model")?,
                        harness: get_text(&row, "harness")?,
                        spec,
                        created_at_ms: row.get("created_at_ms"),
                        updated_at_ms: row.get("updated_at_ms"),
                    })
                })
                .transpose()
            }

            async fn list_agents(
                &self,
                workspace_id: &str,
            ) -> Result<Vec<AgentRecord>, StorageError> {
                let d = $dialect;
                let sql = format!(
                    "SELECT a.workspace_id, a.agent_id, a.name, a.latest_version, \
                            v.provider, v.model, v.harness, v.spec_json, a.created_at_ms, a.updated_at_ms \
                     FROM agents a \
                     JOIN agent_versions v ON v.workspace_id = a.workspace_id AND v.agent_id = a.agent_id AND v.version = a.latest_version \
                     WHERE a.workspace_id = {p1} \
                     ORDER BY a.created_at_ms ASC, a.agent_id ASC",
                    p1 = p(d, 1),
                );
                let rows = sqlx::query(&sql)
                    .bind(workspace_id)
                    .fetch_all(&self.pool)
                    .await
                    .map_err(map_db_err)?;
                rows.into_iter()
                    .map(|row| {
                        let raw = get_text(&row, "spec_json")?;
                        let spec = serde_json::from_str(&raw)
                            .map_err(|e| StorageError::Backend(e.to_string()))?;
                        Ok(AgentRecord {
                            workspace_id: get_text(&row, "workspace_id")?,
                            agent_id: get_text(&row, "agent_id")?,
                            name: get_text(&row, "name")?,
                            version: row.get::<i64, _>("latest_version") as u64,
                            provider: get_text(&row, "provider")?,
                            model: get_text(&row, "model")?,
                            harness: get_text(&row, "harness")?,
                            spec,
                            created_at_ms: row.get("created_at_ms"),
                            updated_at_ms: row.get("updated_at_ms"),
                        })
                    })
                    .collect()
            }

            async fn create_session(
                &self,
                session: SessionRecord,
            ) -> Result<SessionRecord, StorageError> {
                let d = $dialect;
                let sql = format!(
                    "INSERT INTO sessions (workspace_id, session_id, agent_id, agent_version, config_json, status, created_at_ms, updated_at_ms) \
                     VALUES ({p1}, {p2}, {p3}, {p4}, {p5}, {p6}, {p7}, {p8})",
                    p1 = p(d, 1),
                    p2 = p(d, 2),
                    p3 = p(d, 3),
                    p4 = p(d, 4),
                    p5 = p(d, 5),
                    p6 = p(d, 6),
                    p7 = p(d, 7),
                    p8 = p(d, 8),
                );
                sqlx::query(&sql)
                    .bind(&session.workspace_id)
                    .bind(&session.session_id)
                    .bind(&session.agent_id)
                    .bind(session.agent_version as i64)
                    .bind(session.config.to_string())
                    .bind(&session.status)
                    .bind(session.created_at_ms)
                    .bind(session.updated_at_ms)
                    .execute(&self.pool)
                    .await
                    .map_err(map_db_err)?;
                Ok(session)
            }

            async fn get_session(
                &self,
                workspace_id: &str,
                session_id: &str,
            ) -> Result<Option<SessionRecord>, StorageError> {
                let d = $dialect;
                let sql = format!(
                    "SELECT workspace_id, session_id, agent_id, agent_version, config_json, status, created_at_ms, updated_at_ms \
                     FROM sessions WHERE workspace_id = {p1} AND session_id = {p2}",
                    p1 = p(d, 1),
                    p2 = p(d, 2),
                );
                let opt = sqlx::query(&sql)
                    .bind(workspace_id)
                    .bind(session_id)
                    .fetch_optional(&self.pool)
                    .await
                    .map_err(map_db_err)?;
                opt.map(|row| {
                    let raw = get_text(&row, "config_json")?;
                    let config = serde_json::from_str(&raw)
                        .map_err(|e| StorageError::Backend(e.to_string()))?;
                    Ok(SessionRecord {
                        workspace_id: get_text(&row, "workspace_id")?,
                        session_id: get_text(&row, "session_id")?,
                        agent_id: get_text(&row, "agent_id")?,
                        agent_version: row.get::<i64, _>("agent_version") as u64,
                        config,
                        status: get_text(&row, "status")?,
                        created_at_ms: row.get("created_at_ms"),
                        updated_at_ms: row.get("updated_at_ms"),
                    })
                })
                .transpose()
            }

            async fn list_sessions(
                &self,
                workspace_id: &str,
            ) -> Result<Vec<SessionRecord>, StorageError> {
                let d = $dialect;
                let sql = format!(
                    "SELECT workspace_id, session_id, agent_id, agent_version, config_json, status, created_at_ms, updated_at_ms \
                     FROM sessions WHERE workspace_id = {p1} \
                     ORDER BY created_at_ms ASC, session_id ASC",
                    p1 = p(d, 1),
                );
                let rows = sqlx::query(&sql)
                    .bind(workspace_id)
                    .fetch_all(&self.pool)
                    .await
                    .map_err(map_db_err)?;
                rows.into_iter()
                    .map(|row| {
                        let raw = get_text(&row, "config_json")?;
                        let config = serde_json::from_str(&raw)
                            .map_err(|e| StorageError::Backend(e.to_string()))?;
                        Ok(SessionRecord {
                            workspace_id: get_text(&row, "workspace_id")?,
                            session_id: get_text(&row, "session_id")?,
                            agent_id: get_text(&row, "agent_id")?,
                            agent_version: row.get::<i64, _>("agent_version") as u64,
                            config,
                            status: get_text(&row, "status")?,
                            created_at_ms: row.get("created_at_ms"),
                            updated_at_ms: row.get("updated_at_ms"),
                        })
                    })
                    .collect()
            }

            async fn upsert_bond(&self, bond: BondRecord) -> Result<BondRecord, StorageError> {
                let sql = upsert_bond_sql($dialect);
                sqlx::query(&sql)
                    .bind(&bond.workspace_id)
                    .bind(&bond.bond_id)
                    .bind(&bond.kind)
                    .bind(&bond.endpoint)
                    .bind(bond.config.to_string())
                    .bind(&bond.status)
                    .bind(bond.created_at_ms)
                    .bind(bond.updated_at_ms)
                    .execute(&self.pool)
                    .await
                    .map_err(map_db_err)?;
                Ok(bond)
            }

            async fn list_bonds(&self, workspace_id: &str) -> Result<Vec<BondRecord>, StorageError> {
                let d = $dialect;
                let sql = format!(
                    "SELECT workspace_id, bond_id, kind, endpoint, config_json, status, created_at_ms, updated_at_ms \
                     FROM bonds WHERE workspace_id = {p1} \
                     ORDER BY created_at_ms ASC, bond_id ASC",
                    p1 = p(d, 1),
                );
                let rows = sqlx::query(&sql)
                    .bind(workspace_id)
                    .fetch_all(&self.pool)
                    .await
                    .map_err(map_db_err)?;
                rows.into_iter()
                    .map(|row| {
                        let raw = get_text(&row, "config_json")?;
                        let config = serde_json::from_str(&raw)
                            .map_err(|e| StorageError::Backend(e.to_string()))?;
                        Ok(BondRecord {
                            workspace_id: get_text(&row, "workspace_id")?,
                            bond_id: get_text(&row, "bond_id")?,
                            kind: get_text(&row, "kind")?,
                            endpoint: get_text(&row, "endpoint")?,
                            config,
                            status: get_text(&row, "status")?,
                            created_at_ms: row.get("created_at_ms"),
                            updated_at_ms: row.get("updated_at_ms"),
                        })
                    })
                    .collect()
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
                    .bind(compaction_event.payload.to_string())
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

            async fn put_kv(
                &self,
                namespace: &str,
                entry_key: &str,
                value: &serde_json::Value,
                expires_at_ms: i64,
            ) -> Result<(), StorageError> {
                let sql = upsert_kv_sql($dialect);
                sqlx::query(&sql)
                    .bind(namespace)
                    .bind(entry_key)
                    .bind(value.to_string())
                    .bind(expires_at_ms)
                    .execute(&self.pool)
                    .await
                    .map_err(map_db_err)?;
                Ok(())
            }

            async fn get_kv(
                &self,
                namespace: &str,
                entry_key: &str,
                now_ms: i64,
            ) -> Result<Option<serde_json::Value>, StorageError> {
                let d = $dialect;
                let sql = format!(
                    "SELECT value_json FROM kv_entries \
                     WHERE namespace = {p1} AND entry_key = {p2} AND expires_at_ms > {p3}",
                    p1 = p(d, 1),
                    p2 = p(d, 2),
                    p3 = p(d, 3),
                );
                let opt = sqlx::query(&sql)
                    .bind(namespace)
                    .bind(entry_key)
                    .bind(now_ms)
                    .fetch_optional(&self.pool)
                    .await
                    .map_err(map_db_err)?;
                match opt {
                    Some(row) => {
                        let raw = get_text(&row, "value_json")?;
                        let val = serde_json::from_str(&raw)
                            .map_err(|e| StorageError::Backend(e.to_string()))?;
                        Ok(Some(val))
                    }
                    None => Ok(None),
                }
            }

            async fn delete_kv(
                &self,
                namespace: &str,
                entry_key: &str,
            ) -> Result<(), StorageError> {
                let d = $dialect;
                let sql = format!(
                    "DELETE FROM kv_entries WHERE namespace = {p1} AND entry_key = {p2}",
                    p1 = p(d, 1),
                    p2 = p(d, 2),
                );
                sqlx::query(&sql)
                    .bind(namespace)
                    .bind(entry_key)
                    .execute(&self.pool)
                    .await
                    .map_err(map_db_err)?;
                Ok(())
            }

            async fn create_vault(&self, vault: VaultRecord) -> Result<VaultRecord, StorageError> {
                let d = $dialect;
                let sql = format!(
                    "INSERT INTO vaults (workspace_id, vault_id, name, created_at_ms, updated_at_ms) \
                     VALUES ({p1}, {p2}, {p3}, {p4}, {p5})",
                    p1 = p(d, 1),
                    p2 = p(d, 2),
                    p3 = p(d, 3),
                    p4 = p(d, 4),
                    p5 = p(d, 5),
                );
                sqlx::query(&sql)
                    .bind(&vault.workspace_id)
                    .bind(&vault.vault_id)
                    .bind(&vault.name)
                    .bind(vault.created_at_ms)
                    .bind(vault.updated_at_ms)
                    .execute(&self.pool)
                    .await
                    .map_err(map_db_err)?;
                Ok(vault)
            }

            async fn get_vault(
                &self,
                workspace_id: &str,
                vault_id: &str,
            ) -> Result<Option<VaultRecord>, StorageError> {
                let d = $dialect;
                let sql = format!(
                    "SELECT workspace_id, vault_id, name, created_at_ms, updated_at_ms \
                     FROM vaults WHERE workspace_id = {p1} AND vault_id = {p2}",
                    p1 = p(d, 1),
                    p2 = p(d, 2),
                );
                let opt = sqlx::query(&sql)
                    .bind(workspace_id)
                    .bind(vault_id)
                    .fetch_optional(&self.pool)
                    .await
                    .map_err(map_db_err)?;
                match opt {
                    Some(row) => Ok(Some(VaultRecord {
                        workspace_id: get_text(&row, "workspace_id")?,
                        vault_id: get_text(&row, "vault_id")?,
                        name: get_text(&row, "name")?,
                        created_at_ms: row.try_get("created_at_ms").map_err(map_db_err)?,
                        updated_at_ms: row.try_get("updated_at_ms").map_err(map_db_err)?,
                    })),
                    None => Ok(None),
                }
            }

            async fn list_vaults(&self, workspace_id: &str) -> Result<Vec<VaultRecord>, StorageError> {
                let d = $dialect;
                let sql = format!(
                    "SELECT workspace_id, vault_id, name, created_at_ms, updated_at_ms \
                     FROM vaults WHERE workspace_id = {p1} \
                     ORDER BY created_at_ms ASC, vault_id ASC",
                    p1 = p(d, 1),
                );
                let rows = sqlx::query(&sql)
                    .bind(workspace_id)
                    .fetch_all(&self.pool)
                    .await
                    .map_err(map_db_err)?;
                let mut out = Vec::with_capacity(rows.len());
                for row in rows {
                    out.push(VaultRecord {
                        workspace_id: get_text(&row, "workspace_id")?,
                        vault_id: get_text(&row, "vault_id")?,
                        name: get_text(&row, "name")?,
                        created_at_ms: row.try_get("created_at_ms").map_err(map_db_err)?,
                        updated_at_ms: row.try_get("updated_at_ms").map_err(map_db_err)?,
                    });
                }
                Ok(out)
            }

            async fn upsert_credential(
                &self,
                credential: CredentialRecord,
            ) -> Result<CredentialRecord, StorageError> {
                let sql = upsert_credential_sql($dialect);
                sqlx::query(&sql)
                    .bind(&credential.workspace_id)
                    .bind(&credential.vault_id)
                    .bind(&credential.credential_id)
                    .bind(&credential.kind)
                    .bind(&credential.display_name)
                    .bind(&credential.ciphertext)
                    .bind(credential.created_at_ms)
                    .bind(credential.updated_at_ms)
                    .execute(&self.pool)
                    .await
                    .map_err(map_db_err)?;
                self.get_credential(
                    &credential.workspace_id,
                    &credential.vault_id,
                    &credential.credential_id,
                )
                .await?
                .ok_or_else(|| {
                    StorageError::Backend("upserted credential disappeared immediately".into())
                })
            }

            async fn get_credential(
                &self,
                workspace_id: &str,
                vault_id: &str,
                credential_id: &str,
            ) -> Result<Option<CredentialRecord>, StorageError> {
                let d = $dialect;
                let sql = format!(
                    "SELECT workspace_id, vault_id, credential_id, kind, display_name, ciphertext, created_at_ms, updated_at_ms \
                     FROM credentials \
                     WHERE workspace_id = {p1} AND vault_id = {p2} AND credential_id = {p3}",
                    p1 = p(d, 1),
                    p2 = p(d, 2),
                    p3 = p(d, 3),
                );
                let opt = sqlx::query(&sql)
                    .bind(workspace_id)
                    .bind(vault_id)
                    .bind(credential_id)
                    .fetch_optional(&self.pool)
                    .await
                    .map_err(map_db_err)?;
                match opt {
                    Some(row) => Ok(Some(CredentialRecord {
                        workspace_id: get_text(&row, "workspace_id")?,
                        vault_id: get_text(&row, "vault_id")?,
                        credential_id: get_text(&row, "credential_id")?,
                        kind: get_text(&row, "kind")?,
                        display_name: get_text(&row, "display_name")?,
                        ciphertext: get_text(&row, "ciphertext")?,
                        created_at_ms: row.try_get("created_at_ms").map_err(map_db_err)?,
                        updated_at_ms: row.try_get("updated_at_ms").map_err(map_db_err)?,
                    })),
                    None => Ok(None),
                }
            }

            async fn list_credentials(
                &self,
                workspace_id: &str,
                vault_id: &str,
            ) -> Result<Vec<CredentialRecord>, StorageError> {
                let d = $dialect;
                let sql = format!(
                    "SELECT workspace_id, vault_id, credential_id, kind, display_name, ciphertext, created_at_ms, updated_at_ms \
                     FROM credentials \
                     WHERE workspace_id = {p1} AND vault_id = {p2} \
                     ORDER BY created_at_ms ASC, credential_id ASC",
                    p1 = p(d, 1),
                    p2 = p(d, 2),
                );
                let rows = sqlx::query(&sql)
                    .bind(workspace_id)
                    .bind(vault_id)
                    .fetch_all(&self.pool)
                    .await
                    .map_err(map_db_err)?;
                let mut out = Vec::with_capacity(rows.len());
                for row in rows {
                    out.push(CredentialRecord {
                        workspace_id: get_text(&row, "workspace_id")?,
                        vault_id: get_text(&row, "vault_id")?,
                        credential_id: get_text(&row, "credential_id")?,
                        kind: get_text(&row, "kind")?,
                        display_name: get_text(&row, "display_name")?,
                        ciphertext: get_text(&row, "ciphertext")?,
                        created_at_ms: row.try_get("created_at_ms").map_err(map_db_err)?,
                        updated_at_ms: row.try_get("updated_at_ms").map_err(map_db_err)?,
                    });
                }
                Ok(out)
            }

            async fn delete_credential(
                &self,
                workspace_id: &str,
                vault_id: &str,
                credential_id: &str,
            ) -> Result<bool, StorageError> {
                let d = $dialect;
                let sql = format!(
                    "DELETE FROM credentials \
                     WHERE workspace_id = {p1} AND vault_id = {p2} AND credential_id = {p3}",
                    p1 = p(d, 1),
                    p2 = p(d, 2),
                    p3 = p(d, 3),
                );
                let res = sqlx::query(&sql)
                    .bind(workspace_id)
                    .bind(vault_id)
                    .bind(credential_id)
                    .execute(&self.pool)
                    .await
                    .map_err(map_db_err)?;
                Ok(res.rows_affected() > 0)
            }
        }
    };
}

trait SqlxDbMarker {
    type Db: sqlx::Database;
}

impl SqlxDbMarker for SqlxSqliteStorage {
    type Db = sqlx::Sqlite;
}
impl SqlxDbMarker for SqlxPostgresStorage {
    type Db = sqlx::Postgres;
}
impl SqlxDbMarker for SqlxMysqlStorage {
    type Db = sqlx::MySql;
}

impl_sqlx_storage!(SqlxSqliteStorage, SqlDialect::Sqlite);
impl_sqlx_storage!(SqlxPostgresStorage, SqlDialect::Postgres);
impl_sqlx_storage!(SqlxMysqlStorage, SqlDialect::Mysql);
