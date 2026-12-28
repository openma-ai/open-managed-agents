//! SQLx engine wrappers (`SqlxSqliteStorage`, `SqlxPostgresStorage`, `SqlxMysqlStorage`),
//! dialect-aware error/text decoders, and idempotent upsert SQL builders.

#![allow(dead_code, unused_imports)]

use openma_core::schema::{SqlDialect, render_v2_kernel_ddl};
use sqlx::Row;
#[cfg(feature = "db-mysql")]
use sqlx::mysql::MySqlPool;
#[cfg(feature = "db-postgres")]
use sqlx::postgres::PgPool;
#[cfg(feature = "db-sqlite")]
use sqlx::sqlite::{
    SqliteConnectOptions, SqliteJournalMode, SqlitePool, SqlitePoolOptions, SqliteSynchronous,
};
#[cfg(feature = "db-sqlite")]
use std::str::FromStr;
#[cfg(feature = "db-sqlite")]
use std::time::Duration;

use crate::StorageError;

pub(super) fn map_db_err(err: sqlx::Error) -> StorageError {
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
pub(super) fn get_text<R: sqlx::Row>(row: &R, col: &str) -> Result<String, StorageError>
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

pub(super) fn get_opt_text<R: sqlx::Row>(row: &R, col: &str) -> Result<Option<String>, StorageError>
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

pub(super) fn p(dialect: SqlDialect, idx: usize) -> String {
    match dialect {
        SqlDialect::Postgres => format!("${idx}"),
        SqlDialect::Mysql | SqlDialect::Sqlite | SqlDialect::D1 => "?".to_string(),
    }
}

pub(super) fn ensure_thread_sql(dialect: SqlDialect) -> (String, String) {
    let thread_sql = match dialect {
        SqlDialect::Mysql => format!(
            "INSERT IGNORE INTO session_threads \
             (workspace_id, session_id, thread_id, applied_seq, base_seq, settled_seq, calls_settled_seq, \
              last_input_seq, consumed_input_seq, outcome_seq, outcome_iteration, interrupt_seq, \
              active_turn_id, phase, ready_kind, wake_at_ms, open_calls_count, archived_seq, archive_manifest_key, updated_at_ms) \
             VALUES ({p1}, {p2}, {p3}, 0, 0, 0, 0, 0, 0, 0, 0, 0, NULL, 'idle', 'none', NULL, 0, 0, NULL, {p4})",
            p1 = p(dialect, 1),
            p2 = p(dialect, 2),
            p3 = p(dialect, 3),
            p4 = p(dialect, 4),
        ),
        SqlDialect::Postgres | SqlDialect::Sqlite | SqlDialect::D1 => format!(
            "INSERT INTO session_threads \
             (workspace_id, session_id, thread_id, applied_seq, base_seq, settled_seq, calls_settled_seq, \
              last_input_seq, consumed_input_seq, outcome_seq, outcome_iteration, interrupt_seq, \
              active_turn_id, phase, ready_kind, wake_at_ms, open_calls_count, archived_seq, archive_manifest_key, updated_at_ms) \
             VALUES ({p1}, {p2}, {p3}, 0, 0, 0, 0, 0, 0, 0, 0, 0, NULL, 'idle', 'none', NULL, 0, 0, NULL, {p4}) \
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

pub(super) fn upsert_bond_sql(dialect: SqlDialect) -> String {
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

pub(super) fn upsert_kv_sql(dialect: SqlDialect) -> String {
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

pub(super) fn upsert_credential_sql(dialect: SqlDialect) -> String {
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

#[cfg(feature = "db-sqlite")]
pub struct SqlxSqliteStorage {
    pub(super) pool: SqlitePool,
}

#[cfg(feature = "db-sqlite")]
impl SqlxSqliteStorage {
    pub async fn connect(url: &str) -> Result<Self, StorageError> {
        let is_memory = url == "sqlite::memory:" || url.contains(":memory:");
        let mut opts = SqliteConnectOptions::from_str(url)
            .map_err(|e| StorageError::Backend(e.to_string()))?
            .create_if_missing(true)
            .busy_timeout(Duration::from_secs(5));
        if !is_memory {
            let raw_path = url
                .strip_prefix("sqlite://")
                .or_else(|| url.strip_prefix("sqlite:"))
                .unwrap_or(url);
            let path_only = raw_path.split('?').next().unwrap_or(raw_path);
            if !path_only.is_empty() && path_only != ":memory:" {
                if let Some(parent) = std::path::Path::new(path_only).parent()
                    && !parent.as_os_str().is_empty()
                {
                    std::fs::create_dir_all(parent).map_err(|e| {
                        StorageError::Backend(format!(
                            "failed to create sqlite parent directory '{}': {e}",
                            parent.display()
                        ))
                    })?;
                }
            }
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
        let cols: Vec<String> = sqlx::query("PRAGMA table_info(session_threads)")
            .fetch_all(&self.pool)
            .await
            .map_err(map_db_err)?
            .into_iter()
            .filter_map(|r| r.try_get::<String, _>("name").ok())
            .collect();
        if !cols.iter().any(|c| c == "archived_seq") {
            sqlx::query("ALTER TABLE session_threads ADD COLUMN archived_seq BIGINT NOT NULL DEFAULT 0")
                .execute(&self.pool)
                .await
                .map_err(map_db_err)?;
        }
        if !cols.iter().any(|c| c == "archive_manifest_key") {
            sqlx::query("ALTER TABLE session_threads ADD COLUMN archive_manifest_key TEXT")
                .execute(&self.pool)
                .await
                .map_err(map_db_err)?;
        }
        Ok(())
    }
}

#[cfg(feature = "db-postgres")]
pub struct SqlxPostgresStorage {
    pub(super) pool: PgPool,
}

#[cfg(feature = "db-postgres")]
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
        for alter in [
            "ALTER TABLE session_threads ADD COLUMN IF NOT EXISTS archived_seq BIGINT NOT NULL DEFAULT 0",
            "ALTER TABLE session_threads ADD COLUMN IF NOT EXISTS archive_manifest_key TEXT",
        ] {
            sqlx::query(alter)
                .execute(&self.pool)
                .await
                .map_err(map_db_err)?;
        }
        Ok(())
    }
}

#[cfg(feature = "db-mysql")]
pub struct SqlxMysqlStorage {
    pub(super) pool: MySqlPool,
}

#[cfg(feature = "db-mysql")]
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
        for (col, def) in [
            ("archived_seq", "BIGINT NOT NULL DEFAULT 0"),
            ("archive_manifest_key", "VARCHAR(191) COLLATE utf8mb4_bin"),
        ] {
            let exists: i64 = sqlx::query_scalar(
                "SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS \
                 WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'session_threads' AND COLUMN_NAME = ?",
            )
            .bind(col)
            .fetch_one(&self.pool)
            .await
            .map_err(map_db_err)?;
            if exists == 0 {
                let alter = format!("ALTER TABLE session_threads ADD COLUMN {col} {def}");
                sqlx::query(&alter)
                    .execute(&self.pool)
                    .await
                    .map_err(map_db_err)?;
            }
        }
        Ok(())
    }
}

pub(super) trait SqlxDbMarker {
    type Db: sqlx::Database;
}

#[cfg(feature = "db-sqlite")]
impl SqlxDbMarker for SqlxSqliteStorage {
    type Db = sqlx::Sqlite;
}
#[cfg(feature = "db-postgres")]
impl SqlxDbMarker for SqlxPostgresStorage {
    type Db = sqlx::Postgres;
}
#[cfg(feature = "db-mysql")]
impl SqlxDbMarker for SqlxMysqlStorage {
    type Db = sqlx::MySql;
}

