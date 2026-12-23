//! Standard SQL templates for the 6 lock-free CAS primitives across PostgreSQL, MySQL,
//! SQLite, and Cloudflare D1 (`db.batch()`).
//!
//! Zero `FOR UPDATE`, zero `changes()` overflow hacks, zero `pk` in domain clauses.

use openma_core::schema::SqlDialect;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CasStatementKind {
    AcquireLease,
    RenewLease,
    InsertSessionEvent,
    AdvanceHeadOnUserAppend,
    EpochGuardCheck,
    SettleThreadHead,
}

fn p(dialect: SqlDialect, index: usize) -> String {
    match dialect {
        SqlDialect::Postgres => format!("${index}"),
        SqlDialect::Mysql | SqlDialect::Sqlite | SqlDialect::D1 => "?".to_string(),
    }
}

/// Renders standard parameterized SQL for each CAS statement in the given dialect.
pub fn render_cas_sql(dialect: SqlDialect, kind: CasStatementKind) -> String {
    match kind {
        CasStatementKind::AcquireLease => format!(
            "UPDATE session_thread_leases \
             SET epoch = epoch + 1, owner_id = {p1}, lease_expires_at_ms = {p2}, last_heartbeat_ms = {p3} \
             WHERE workspace_id = {p4} AND session_id = {p5} AND thread_id = {p6} \
               AND epoch = {p7} AND lease_expires_at_ms <= {p8}",
            p1 = p(dialect, 1),
            p2 = p(dialect, 2),
            p3 = p(dialect, 3),
            p4 = p(dialect, 4),
            p5 = p(dialect, 5),
            p6 = p(dialect, 6),
            p7 = p(dialect, 7),
            p8 = p(dialect, 8),
        ),
        CasStatementKind::RenewLease => format!(
            "UPDATE session_thread_leases \
             SET lease_expires_at_ms = {p1}, last_heartbeat_ms = {p2} \
             WHERE workspace_id = {p3} AND session_id = {p4} AND thread_id = {p5} \
               AND epoch = {p6} AND owner_id = {p7}",
            p1 = p(dialect, 1),
            p2 = p(dialect, 2),
            p3 = p(dialect, 3),
            p4 = p(dialect, 4),
            p5 = p(dialect, 5),
            p6 = p(dialect, 6),
            p7 = p(dialect, 7),
        ),
        CasStatementKind::InsertSessionEvent => format!(
            "INSERT INTO session_events \
             (workspace_id, session_id, thread_id, thread_seq, event_id, event_type, dedupe_key, payload_json, created_at_ms) \
             VALUES ({p1}, {p2}, {p3}, {p4}, {p5}, {p6}, {p7}, {p8}, {p9})",
            p1 = p(dialect, 1),
            p2 = p(dialect, 2),
            p3 = p(dialect, 3),
            p4 = p(dialect, 4),
            p5 = p(dialect, 5),
            p6 = p(dialect, 6),
            p7 = p(dialect, 7),
            p8 = p(dialect, 8),
            p9 = p(dialect, 9),
        ),
        CasStatementKind::AdvanceHeadOnUserAppend => format!(
            "UPDATE session_threads \
             SET applied_seq = {p1}, last_input_seq = {p2}, \
                 ready_kind = CASE WHEN phase = 'idle' THEN 'immediate' ELSE ready_kind END, \
                 wake_at_ms = CASE WHEN phase = 'idle' THEN {p3} ELSE wake_at_ms END, \
                 updated_at_ms = {p4} \
             WHERE workspace_id = {p5} AND session_id = {p6} AND thread_id = {p7} \
               AND applied_seq = {p8}",
            p1 = p(dialect, 1),
            p2 = p(dialect, 2),
            p3 = p(dialect, 3),
            p4 = p(dialect, 4),
            p5 = p(dialect, 5),
            p6 = p(dialect, 6),
            p7 = p(dialect, 7),
            p8 = p(dialect, 8),
        ),
        // Atomic epoch-fence subquery guard: evaluates to NULL and trips NOT NULL rollback if epoch changed.
        CasStatementKind::EpochGuardCheck => format!(
            "UPDATE session_thread_leases \
             SET last_heartbeat_ms = (SELECT CASE WHEN epoch = {p1} AND owner_id = {p2} THEN {p3} ELSE NULL END) \
             WHERE workspace_id = {p4} AND session_id = {p5} AND thread_id = {p6}",
            p1 = p(dialect, 1),
            p2 = p(dialect, 2),
            p3 = p(dialect, 3),
            p4 = p(dialect, 4),
            p5 = p(dialect, 5),
            p6 = p(dialect, 6),
        ),
        CasStatementKind::SettleThreadHead => format!(
            "UPDATE session_threads \
             SET settled_seq = applied_seq, calls_settled_seq = applied_seq, \
                 consumed_input_seq = {p1}, active_turn_id = NULL, phase = 'idle', \
                 ready_kind = CASE WHEN last_input_seq > {p2} THEN 'immediate' ELSE 'none' END, \
                 wake_at_ms = CASE WHEN last_input_seq > {p3} THEN {p4} ELSE NULL END, \
                 updated_at_ms = {p5} \
             WHERE workspace_id = {p6} AND session_id = {p7} AND thread_id = {p8} \
               AND applied_seq = {p9}",
            p1 = p(dialect, 1),
            p2 = p(dialect, 2),
            p3 = p(dialect, 3),
            p4 = p(dialect, 4),
            p5 = p(dialect, 5),
            p6 = p(dialect, 6),
            p7 = p(dialect, 7),
            p8 = p(dialect, 8),
            p9 = p(dialect, 9),
        ),
    }
}
