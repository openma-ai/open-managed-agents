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
    AdvanceHeadOnRunnerCommit,
    SettleThreadHead,
    ParkThreadForCalls,
    ReleaseLeaseOnSettle,
    CommitCompactionBase,
    CommitArchiveWatermark,
    GcArchivedEvents,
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
        // Column order is strictly safe for BOTH MySQL (left-to-right SET evaluation) and PG/SQLite (old-row snapshot).
        // Atomically wakes BOTH `requires_action` (when open calls drain) AND `frozen` dormant threads back to `idle`!
        CasStatementKind::AdvanceHeadOnUserAppend => format!(
            "UPDATE session_threads \
             SET applied_seq = {p1}, \
                 ready_kind = CASE \
                   WHEN (phase = 'requires_action' AND {p2} > 0 AND open_calls_count <= {p3}) \
                     OR (phase IN ('idle', 'frozen') AND (CASE WHEN {p4} > last_input_seq THEN {p5} ELSE last_input_seq END) > consumed_input_seq) \
                   THEN 'immediate' ELSE ready_kind END, \
                 wake_at_ms = CASE \
                   WHEN (phase = 'requires_action' AND {p6} > 0 AND open_calls_count <= {p7}) \
                     OR (phase IN ('idle', 'frozen') AND (CASE WHEN {p8} > last_input_seq THEN {p9} ELSE last_input_seq END) > consumed_input_seq) \
                   THEN {p10} ELSE wake_at_ms END, \
                 phase = CASE \
                   WHEN (phase = 'requires_action' AND {p11} > 0 AND open_calls_count <= {p12}) \
                     OR phase = 'frozen' \
                   THEN 'idle' ELSE phase END, \
                 open_calls_count = CASE \
                   WHEN {p13} > 0 AND open_calls_count > {p14} THEN open_calls_count - {p15} \
                   WHEN {p16} > 0 THEN 0 \
                   ELSE open_calls_count END, \
                 last_input_seq = CASE WHEN {p17} > last_input_seq THEN {p18} ELSE last_input_seq END, \
                 updated_at_ms = {p19} \
             WHERE workspace_id = {p20} AND session_id = {p21} AND thread_id = {p22} \
               AND applied_seq = {p23}",
            p1 = p(dialect, 1),
            p2 = p(dialect, 2),
            p3 = p(dialect, 3),
            p4 = p(dialect, 4),
            p5 = p(dialect, 5),
            p6 = p(dialect, 6),
            p7 = p(dialect, 7),
            p8 = p(dialect, 8),
            p9 = p(dialect, 9),
            p10 = p(dialect, 10),
            p11 = p(dialect, 11),
            p12 = p(dialect, 12),
            p13 = p(dialect, 13),
            p14 = p(dialect, 14),
            p15 = p(dialect, 15),
            p16 = p(dialect, 16),
            p17 = p(dialect, 17),
            p18 = p(dialect, 18),
            p19 = p(dialect, 19),
            p20 = p(dialect, 20),
            p21 = p(dialect, 21),
            p22 = p(dialect, 22),
            p23 = p(dialect, 23),
        ),
        // Atomic epoch-fence subquery guard: evaluates to NULL and trips NOT NULL rollback if epoch/owner changed.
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
        CasStatementKind::AdvanceHeadOnRunnerCommit => format!(
            "UPDATE session_threads \
             SET applied_seq = {p1}, \
                 settled_seq = COALESCE({p2}, settled_seq), \
                 calls_settled_seq = COALESCE({p3}, calls_settled_seq), \
                 consumed_input_seq = COALESCE({p4}, consumed_input_seq), \
                 phase = {p5}, \
                 ready_kind = {p6}, \
                 wake_at_ms = {p7}, \
                 open_calls_count = {p8}, \
                 active_turn_id = {p9}, \
                 updated_at_ms = {p10} \
             WHERE workspace_id = {p11} AND session_id = {p12} AND thread_id = {p13} \
               AND applied_seq = {p14}",
            p1 = p(dialect, 1),
            p2 = p(dialect, 2),
            p3 = p(dialect, 3),
            p4 = p(dialect, 4),
            p5 = p(dialect, 5),
            p6 = p(dialect, 6),
            p7 = p(dialect, 7),
            p8 = p(dialect, 8),
            p9 = p(dialect, 9),
            p10 = p(dialect, 10),
            p11 = p(dialect, 11),
            p12 = p(dialect, 12),
            p13 = p(dialect, 13),
            p14 = p(dialect, 14),
        ),
        CasStatementKind::SettleThreadHead => format!(
            "UPDATE session_threads \
             SET settled_seq = applied_seq, calls_settled_seq = applied_seq, \
                 consumed_input_seq = CASE WHEN {p1} > consumed_input_seq THEN {p2} ELSE consumed_input_seq END, \
                 active_turn_id = NULL, phase = 'idle', open_calls_count = 0, \
                 ready_kind = CASE WHEN last_input_seq > (CASE WHEN {p3} > consumed_input_seq THEN {p4} ELSE consumed_input_seq END) THEN 'immediate' ELSE 'none' END, \
                 wake_at_ms = CASE WHEN last_input_seq > (CASE WHEN {p5} > consumed_input_seq THEN {p6} ELSE consumed_input_seq END) THEN {p7} ELSE NULL END, \
                 updated_at_ms = {p8} \
             WHERE workspace_id = {p9} AND session_id = {p10} AND thread_id = {p11} \
               AND applied_seq = {p12}",
            p1 = p(dialect, 1),
            p2 = p(dialect, 2),
            p3 = p(dialect, 3),
            p4 = p(dialect, 4),
            p5 = p(dialect, 5),
            p6 = p(dialect, 6),
            p7 = p(dialect, 7),
            p8 = p(dialect, 8),
            p9 = p(dialect, 9),
            p10 = p(dialect, 10),
            p11 = p(dialect, 11),
            p12 = p(dialect, 12),
        ),
        CasStatementKind::ParkThreadForCalls => format!(
            "UPDATE session_threads \
             SET consumed_input_seq = CASE WHEN {p1} > consumed_input_seq THEN {p2} ELSE consumed_input_seq END, \
                 phase = 'requires_action', \
                 ready_kind = 'none', \
                 wake_at_ms = NULL, \
                 open_calls_count = {p3}, \
                 active_turn_id = NULL, \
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
        CasStatementKind::ReleaseLeaseOnSettle => format!(
            "UPDATE session_thread_leases \
             SET owner_id = NULL, lease_expires_at_ms = {p1}, last_heartbeat_ms = {p2} \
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
        // Atomic compaction cutover guard (`INV-S11`): enforces monotonic `base_seq`,
        // exact `expected_base_seq` (stale async drafts rejected), `open_calls_count = 0`,
        // and `next_base_seq <= settled_seq AND next_base_seq <= calls_settled_seq`.
        CasStatementKind::CommitCompactionBase => format!(
            "UPDATE session_threads \
             SET applied_seq = {p1}, \
                 base_seq = {p2}, \
                 settled_seq = CASE WHEN settled_seq = {p3} THEN {p4} ELSE settled_seq END, \
                 calls_settled_seq = CASE WHEN calls_settled_seq = {p5} THEN {p6} ELSE calls_settled_seq END, \
                 updated_at_ms = {p7} \
             WHERE workspace_id = {p8} AND session_id = {p9} AND thread_id = {p10} \
               AND applied_seq = {p11} \
               AND base_seq = {p12} \
               AND open_calls_count = 0 \
               AND {p13} > base_seq \
               AND {p14} <= settled_seq \
               AND {p15} <= calls_settled_seq",
            p1 = p(dialect, 1),
            p2 = p(dialect, 2),
            p3 = p(dialect, 3),
            p4 = p(dialect, 4),
            p5 = p(dialect, 5),
            p6 = p(dialect, 6),
            p7 = p(dialect, 7),
            p8 = p(dialect, 8),
            p9 = p(dialect, 9),
            p10 = p(dialect, 10),
            p11 = p(dialect, 11),
            p12 = p(dialect, 12),
            p13 = p(dialect, 13),
            p14 = p(dialect, 14),
            p15 = p(dialect, 15),
        ),
        // Atomic cold-tiering watermark CAS (`INV-S14`):
        //  - freeze_flag == 0 (ActiveHot): strictly enforces `next_archived_seq <= base_seq`, keeps `phase`
        //  - freeze_flag == 1 (DormantFullFreeze): requires quiescent idle thread through `applied_seq`
        //    and atomically moves `phase` -> `'frozen'` so `idx_st_phase_updated (phase, updated_at_ms)`
        //    never accumulates dead frozen rows in the `'idle'` scan slice!
        CasStatementKind::CommitArchiveWatermark => format!(
            "UPDATE session_threads \
             SET archived_seq = {p1}, \
                 archive_manifest_key = {p2}, \
                 updated_at_ms = {p3}, \
                 phase = CASE WHEN {p4} = 1 THEN 'frozen' ELSE phase END \
             WHERE workspace_id = {p5} AND session_id = {p6} AND thread_id = {p7} \
               AND archived_seq = {p8} \
               AND open_calls_count = 0 \
               AND {p9} > archived_seq \
               AND {p10} <= applied_seq \
               AND {p11} <= settled_seq \
               AND {p12} <= calls_settled_seq \
               AND (({p13} = 0 AND {p14} <= base_seq) \
                    OR ({p15} = 1 AND phase = 'idle' AND settled_seq = applied_seq \
                        AND calls_settled_seq = applied_seq AND {p16} = applied_seq))",
            p1 = p(dialect, 1),
            p2 = p(dialect, 2),
            p3 = p(dialect, 3),
            p4 = p(dialect, 4),
            p5 = p(dialect, 5),
            p6 = p(dialect, 6),
            p7 = p(dialect, 7),
            p8 = p(dialect, 8),
            p9 = p(dialect, 9),
            p10 = p(dialect, 10),
            p11 = p(dialect, 11),
            p12 = p(dialect, 12),
            p13 = p(dialect, 13),
            p14 = p(dialect, 14),
            p15 = p(dialect, 15),
            p16 = p(dialect, 16),
        ),
        // Physical hot-table GC (`INV_ELT_NEVER_DELETE_UNARCHIVED`):
        // deletes ONLY rows strictly `<= session_threads.archived_seq` across PG/MySQL/SQLite/D1.
        CasStatementKind::GcArchivedEvents => format!(
            "DELETE FROM session_events \
             WHERE workspace_id = {p1} AND session_id = {p2} AND thread_id = {p3} \
               AND thread_seq <= COALESCE( \
                 (SELECT archived_seq FROM session_threads \
                  WHERE workspace_id = {p4} AND session_id = {p5} AND thread_id = {p6}), \
                 0 \
               )",
            p1 = p(dialect, 1),
            p2 = p(dialect, 2),
            p3 = p(dialect, 3),
            p4 = p(dialect, 4),
            p5 = p(dialect, 5),
            p6 = p(dialect, 6),
        ),
    }
}
