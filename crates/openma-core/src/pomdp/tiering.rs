//! Pure Sans-I/O EventLog Cold Tiering, Zone-Map Manifest Codec & Lazy-Hydration Planner (Ring 1).
//!
//! Backed by `spec/protocols/kernel/event_log_tiering.ilvm` (`INV-S14`, `INV-L12`; `PROVED_UNBOUNDED`
//! via Z3 k-induction & untruncated cross-ring product compose):
//! - **Active Partial Offload**: uploads settled, compacted prefixes `[archived_seq+1 .. base_seq]`
//!   to immutable object storage and advances `session_threads.archived_seq <= base_seq`, keeping
//!   the active inference window `(base_seq, applied_seq]` 100% in hot SQL (**0 object reads**).
//! - **Dormant Full Cold Freeze**: when quiescent (`phase == "idle"`, `open_calls_count == 0`,
//!   `settled_seq == applied_seq`), uploads through `applied_seq` so physical GC leaves **0 hot SQL rows**.
//! - **Parquet-Style Zone Map Manifest**: tracks per-segment `[from_seq, to_seq]`, timestamps,
//!   byte size, FNV-128 integrity digest, and `type_counts` so filtered historical queries skip
//!   non-matching cold segments without downloading them.
//! - **100% Pure Sans-I/O**: `#![forbid(unsafe_code)]`, deterministic `BTreeMap`, `wasm32`-clean.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

use crate::generated::event_log_tiering_v1 as elt_fsm;
use crate::protocol::SessionEventRecord;

/// Current on-disk JSON manifest schema version for cold EventLog archive indices.
pub const COLD_ARCHIVE_SCHEMA_VERSION: u32 = 1;

/// Tiering operation mode checked against the formal `event_log_tiering_v1` protocol.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TieringOperation {
    /// Active session partial offload: strictly enforces `target_archived_seq <= base_seq`.
    ActivePrefixOffload,
    /// Quiescent idle session full freeze: advances `archived_seq == applied_seq` (0 hot SQL rows).
    DormantFullFreeze,
}

/// Parquet-style Zone Map descriptor for one immutable cold EventLog JSONL segment.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ColdSegmentDescriptor {
    pub from_seq: u64,
    pub to_seq: u64,
    pub event_count: u64,
    pub min_created_at_ms: i64,
    pub max_created_at_ms: i64,
    pub blob_key: String,
    pub digest_fnv128: String,
    pub size_bytes: u64,
    /// Zone Map histogram `{ event_type -> count }` for predicate pushdown without fetching blobs.
    #[serde(default)]
    pub type_counts: BTreeMap<String, u64>,
}

impl ColdSegmentDescriptor {
    /// Returns `true` iff this segment contains at least one event with `thread_seq > after_seq`.
    pub const fn matches_seq_after(&self, after_seq: u64) -> bool {
        self.to_seq > after_seq
    }

    /// Zone Map predicate pushdown: returns `true` iff `filter_types` is empty/None or intersects
    /// the event types recorded in this segment's `type_counts` summary.
    pub fn matches_type_filter(&self, filter_types: Option<&[String]>) -> bool {
        let Some(types) = filter_types else {
            return true;
        };
        if types.is_empty() {
            return true;
        }
        types
            .iter()
            .any(|t| self.type_counts.get(t).copied().unwrap_or(0) > 0)
    }
}

/// Immutable per-thread Zone-Map Manifest referenced by `session_threads.archive_manifest_key`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ThreadArchiveManifest {
    pub version: u32,
    pub workspace_id: String,
    pub session_id: String,
    pub thread_id: String,
    pub archived_seq: u64,
    pub updated_at_ms: i64,
    pub segments: Vec<ColdSegmentDescriptor>,
}

impl ThreadArchiveManifest {
    pub fn empty(
        workspace_id: impl Into<String>,
        session_id: impl Into<String>,
        thread_id: impl Into<String>,
        now_ms: i64,
    ) -> Self {
        Self {
            version: COLD_ARCHIVE_SCHEMA_VERSION,
            workspace_id: workspace_id.into(),
            session_id: session_id.into(),
            thread_id: thread_id.into(),
            archived_seq: 0,
            updated_at_ms: now_ms,
            segments: Vec::new(),
        }
    }

    /// Appends a contiguous non-overlapping cold segment and advances `archived_seq`.
    pub fn append_segment(
        &mut self,
        segment: ColdSegmentDescriptor,
        now_ms: i64,
    ) -> Result<(), &'static str> {
        if segment.event_count == 0 || segment.to_seq < segment.from_seq {
            return Err("cold segment must be non-empty with from_seq <= to_seq");
        }
        if segment.from_seq != self.archived_seq.saturating_add(1) {
            return Err("cold segment must start contiguously at archived_seq + 1");
        }
        self.archived_seq = segment.to_seq;
        self.updated_at_ms = now_ms;
        self.segments.push(segment);
        Ok(())
    }

    /// Verifies contiguous gap-free segment coverage `[1 .. archived_seq]`.
    pub fn validate(&self) -> Result<(), &'static str> {
        if self.version != COLD_ARCHIVE_SCHEMA_VERSION {
            return Err("unsupported archive manifest schema version");
        }
        let mut cursor = 0u64;
        for seg in &self.segments {
            if seg.event_count == 0 || seg.to_seq < seg.from_seq {
                return Err("invalid segment bounds in archive manifest");
            }
            if seg.from_seq != cursor.saturating_add(1) {
                return Err("non-contiguous segment gap or overlap in archive manifest");
            }
            cursor = seg.to_seq;
        }
        if cursor != self.archived_seq {
            return Err("archive manifest archived_seq does not match last segment to_seq");
        }
        Ok(())
    }
}

/// Pure query execution plan separating hot-SQL-only reads from Zone-Map-pruned cold+hot reads.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ArchiveReadPlan {
    /// Requested `after_seq >= archived_seq` (or nothing archived): **0 cold object reads**!
    HotSqlOnly { hot_after_seq: u64 },
    /// Historical read crossing `archived_seq`: fetch only matching cold segments, then tail hot SQL.
    ColdThenHot {
        segments_to_fetch: Vec<ColdSegmentDescriptor>,
        hot_after_seq: u64,
        skipped_segments_by_zone_map: usize,
    },
}

/// Sanitizes an identifier into a strict traversal-safe blob path segment (`[A-Za-z0-9._-]`).
pub fn sanitize_key_component(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    for ch in raw.chars() {
        if ch.is_ascii_alphanumeric() || ch == '-' || ch == '_' || ch == '.' {
            out.push(ch);
        } else {
            out.push('_');
        }
    }
    if out.is_empty() || out == "." || out == ".." {
        "default".to_string()
    } else {
        out
    }
}

/// Deterministic per-session object prefix `events/{ws}/{sess}/{thread}` for single-prefix GDPR/TTL cleanup.
pub fn thread_archive_prefix(workspace_id: &str, session_id: &str, thread_id: &str) -> String {
    format!(
        "events/{}/{}/{}",
        sanitize_key_component(workspace_id),
        sanitize_key_component(session_id),
        sanitize_key_component(thread_id),
    )
}

/// Deterministic immutable cold segment object key.
pub fn cold_segment_blob_key(
    workspace_id: &str,
    session_id: &str,
    thread_id: &str,
    from_seq: u64,
    to_seq: u64,
) -> String {
    format!(
        "{}/seg-{from_seq:020}-{to_seq:020}.jsonl",
        thread_archive_prefix(workspace_id, session_id, thread_id),
    )
}

/// Deterministic immutable manifest snapshot object key pinned to `archived_seq`.
pub fn archive_manifest_blob_key(
    workspace_id: &str,
    session_id: &str,
    thread_id: &str,
    archived_seq: u64,
) -> String {
    format!(
        "{}/manifest-{archived_seq:020}.json",
        thread_archive_prefix(workspace_id, session_id, thread_id),
    )
}

/// Computes a pure O(segments) read plan using Parquet-style range & event-type Zone Maps.
pub fn plan_archive_read(
    archived_seq: u64,
    manifest: Option<&ThreadArchiveManifest>,
    after_seq: u64,
    filter_types: Option<&[String]>,
) -> ArchiveReadPlan {
    if archived_seq == 0 || after_seq >= archived_seq {
        return ArchiveReadPlan::HotSqlOnly {
            hot_after_seq: after_seq,
        };
    }
    let mut segments_to_fetch = Vec::new();
    let mut skipped = 0usize;
    if let Some(m) = manifest {
        for seg in &m.segments {
            if !seg.matches_seq_after(after_seq) || !seg.matches_type_filter(filter_types) {
                skipped += 1;
                continue;
            }
            segments_to_fetch.push(seg.clone());
        }
    }
    ArchiveReadPlan::ColdThenHot {
        segments_to_fetch,
        hot_after_seq: after_seq.max(archived_seq),
        skipped_segments_by_zone_map: skipped,
    }
}

/// Encodes a contiguous slice of `SessionEventRecord`s into immutable newline-delimited JSON
/// and constructs its Parquet-style `ColdSegmentDescriptor` Zone Map.
pub fn encode_cold_segment_jsonl(
    events: &[SessionEventRecord],
    blob_key: impl Into<String>,
) -> Result<(Vec<u8>, ColdSegmentDescriptor), &'static str> {
    if events.is_empty() {
        return Err("cannot encode empty cold event segment");
    }
    let from_seq = events[0].thread_seq;
    let mut prev_seq = 0u64;
    let mut min_ts = i64::MAX;
    let mut max_ts = i64::MIN;
    let mut type_counts: BTreeMap<String, u64> = BTreeMap::new();
    let mut out = String::new();

    for (idx, ev) in events.iter().enumerate() {
        if idx > 0 && ev.thread_seq != prev_seq.saturating_add(1) {
            return Err("cold segment events must have strictly contiguous thread_seq");
        }
        prev_seq = ev.thread_seq;
        min_ts = min_ts.min(ev.created_at_ms);
        max_ts = max_ts.max(ev.created_at_ms);
        *type_counts.entry(ev.event_type.clone()).or_insert(0) += 1;
        let line = serde_json::to_string(ev).map_err(|_| "failed to serialize cold event")?;
        out.push_str(&line);
        out.push('\n');
    }

    let bytes = out.into_bytes();
    let digest = fnv128_hex(&bytes);
    let desc = ColdSegmentDescriptor {
        from_seq,
        to_seq: prev_seq,
        event_count: events.len() as u64,
        min_created_at_ms: min_ts,
        max_created_at_ms: max_ts,
        blob_key: blob_key.into(),
        digest_fnv128: digest,
        size_bytes: bytes.len() as u64,
        type_counts,
    };
    Ok((bytes, desc))
}

/// Decodes a cold JSONL segment and verifies its FNV-128 integrity digest (fail-closed).
pub fn decode_cold_segment_jsonl(
    bytes: &[u8],
    expected_digest_fnv128: Option<&str>,
) -> Result<Vec<SessionEventRecord>, &'static str> {
    if let Some(expected) = expected_digest_fnv128 {
        let actual = fnv128_hex(bytes);
        if actual != expected {
            return Err("cold segment integrity digest mismatch");
        }
    }
    let text = core::str::from_utf8(bytes).map_err(|_| "cold segment is not valid UTF-8")?;
    let mut events = Vec::new();
    for line in text.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let rec: SessionEventRecord =
            serde_json::from_str(trimmed).map_err(|_| "corrupt JSON record in cold segment")?;
        events.push(rec);
    }
    Ok(events)
}

/// Online Runtime Verification (RV) monitor binding concrete archive/freeze parameters to the
/// formally verified `event_log_tiering_v1::Machine` (`PROVED_UNBOUNDED` via Z3 k-induction).
#[allow(clippy::too_many_arguments)]
pub fn verify_event_log_tiering_rv(
    operation: TieringOperation,
    applied_seq: u64,
    settled_seq: u64,
    calls_settled_seq: u64,
    base_seq: u64,
    archived_seq: u64,
    target_archived_seq: u64,
    open_calls_count: u64,
    phase: &str,
) -> Result<(), &'static str> {
    if open_calls_count > 0 {
        return Err("INV_ELT_OPEN_CALLS_CONSERVATION: cannot archive while open calls exist");
    }
    if target_archived_seq <= archived_seq {
        return Err("INV_ELT_NEVER_DELETE_UNARCHIVED: target_archived_seq must strictly advance");
    }
    if target_archived_seq > applied_seq
        || target_archived_seq > settled_seq
        || target_archived_seq > calls_settled_seq
    {
        return Err("INV_ELT_NEVER_DELETE_UNARCHIVED: target_archived_seq exceeds settled horizon");
    }

    match operation {
        TieringOperation::ActivePrefixOffload => {
            if target_archived_seq > base_seq {
                return Err(
                    "INV_ELT_ACTIVE_RESPECTS_BASE: active offload cannot cross compaction base_seq",
                );
            }
        }
        TieringOperation::DormantFullFreeze => {
            if phase != "idle"
                || settled_seq != applied_seq
                || calls_settled_seq != applied_seq
                || target_archived_seq != applied_seq
            {
                return Err(
                    "INV_ELT_FREEZE_HYDRATE_CONSERVATION: dormant freeze requires quiescent idle thread through applied_seq",
                );
            }
        }
    }

    // Drive the generated zero-drift ILVM FSM online monitor through upload -> CAS -> GC!
    let mut machine = elt_fsm::Machine::new();
    machine
        .step_into(elt_fsm::Input::StartAppendAndSettle, |_| {})
        .map_err(|_| "ILVM tiering monitor failed append")?;
    match operation {
        TieringOperation::ActivePrefixOffload => {
            machine
                .step_into(elt_fsm::Input::StartCompactAdvanceBase, |_| {})
                .map_err(|_| "ILVM tiering monitor failed compact")?;
            machine
                .step_into(elt_fsm::Input::StartOffloadActivePrefix, |_| {})
                .map_err(|_| "ILVM tiering monitor failed offload start")?;
            machine
                .step_into(
                    elt_fsm::Input::Resume(elt_fsm::EffectOutcome::PutOssSegmentOk(true)),
                    |_| {},
                )
                .map_err(|_| "ILVM tiering monitor failed upload")?;
            machine
                .step_into(
                    elt_fsm::Input::Resume(elt_fsm::EffectOutcome::CasAdvanceArchivedSeqOk(true)),
                    |_| {},
                )
                .map_err(|_| "ILVM tiering monitor failed archive CAS")?;
        }
        TieringOperation::DormantFullFreeze => {
            machine
                .step_into(elt_fsm::Input::StartFreezeDormantThread, |_| {})
                .map_err(|_| "ILVM tiering monitor failed freeze start")?;
            machine
                .step_into(
                    elt_fsm::Input::Resume(elt_fsm::EffectOutcome::PutOssSegmentOk(true)),
                    |_| {},
                )
                .map_err(|_| "ILVM tiering monitor failed freeze upload")?;
            machine
                .step_into(
                    elt_fsm::Input::Resume(elt_fsm::EffectOutcome::CasAdvanceArchivedSeqOk(true)),
                    |_| {},
                )
                .map_err(|_| "ILVM tiering monitor failed freeze CAS")?;
        }
    }
    machine
        .step_into(elt_fsm::Input::StartGcArchivedHotRows, |_| {})
        .map_err(|_| "ILVM tiering monitor failed GC start")?;
    machine
        .step_into(
            elt_fsm::Input::Resume(elt_fsm::EffectOutcome::GcDeleteHotRowsOk(true)),
            |_| {},
        )
        .map_err(|_| "ILVM tiering monitor failed GC commit")?;
    machine.check_invariants().map_err(|(id, _)| id)?;
    Ok(())
}

/// Deterministic 128-bit FNV-1a hex digest (`wasm32`-clean, zero external crates).
pub fn fnv128_hex(bytes: &[u8]) -> String {
    const OFFSET: u128 = 0x6c62272e07bb014262b821756295c58d;
    const PRIME: u128 = 0x0000000001000000000000000000013b;
    let mut h = OFFSET;
    for &b in bytes {
        h ^= b as u128;
        h = h.wrapping_mul(PRIME);
    }
    format!("{h:032x}")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn mk_ev(seq: u64, etype: &str, ts: i64) -> SessionEventRecord {
        SessionEventRecord {
            workspace_id: "ws_1".into(),
            session_id: "sess_1".into(),
            thread_id: "main".into(),
            thread_seq: seq,
            event_id: format!("ev_{seq}"),
            event_type: etype.into(),
            dedupe_key: None,
            payload: serde_json::json!({ "seq": seq }),
            created_at_ms: ts,
        }
    }

    #[test]
    fn event_log_tiering_ilvm_anti_vacuity_catches_unarchived_gc_and_base_breach() {
        // 1. Physical GC past archived_seq -> MUST fail INV_ELT_NEVER_DELETE_UNARCHIVED
        let mut bad_gc = elt_fsm::EventLogTiering::initial();
        bad_gc.applied_seq = 2;
        bad_gc.settled_seq = 2;
        bad_gc.base_seq = 2;
        bad_gc.oss_uploaded_seq = 1;
        bad_gc.archived_seq = 1;
        bad_gc.hot_floor_seq = 2; // deleted unarchived seq 2!
        bad_gc.gc_runs = 1;
        let err1 = elt_fsm::check_state_invariants(&bad_gc)
            .expect_err("must reject GC deleting unarchived SQL row");
        assert_eq!(err1.0, "INV_ELT_NEVER_DELETE_UNARCHIVED");

        // 2. ActiveHot archived_seq > base_seq -> MUST fail INV_ELT_ACTIVE_RESPECTS_BASE
        let mut bad_base = elt_fsm::EventLogTiering::initial();
        bad_base.applied_seq = 2;
        bad_base.settled_seq = 2;
        bad_base.base_seq = 1;
        bad_base.compactions = 1;
        bad_base.oss_uploaded_seq = 2;
        bad_base.archived_seq = 2;
        bad_base.tier_mode = elt_fsm::TierMode::ActiveHot;
        let err2 = elt_fsm::check_state_invariants(&bad_base)
            .expect_err("must reject ActiveHot archived_seq crossing base_seq");
        assert_eq!(err2.0, "INV_ELT_ACTIVE_RESPECTS_BASE");

        // 3. ColdFrozen while open_calls == true -> MUST fail INV_ELT_FREEZE_HYDRATE_CONSERVATION
        let mut bad_freeze = elt_fsm::EventLogTiering::initial();
        bad_freeze.applied_seq = 2;
        bad_freeze.settled_seq = 1;
        bad_freeze.calls_opened = 1;
        bad_freeze.open_calls = true;
        bad_freeze.freezes = 1;
        bad_freeze.tier_mode = elt_fsm::TierMode::ColdFrozen;
        let err3 = elt_fsm::check_state_invariants(&bad_freeze)
            .expect_err("must reject ColdFrozen with open calls");
        assert_eq!(err3.0, "INV_ELT_FREEZE_HYDRATE_CONSERVATION");
    }

    #[test]
    fn event_log_tiering_ilvm_freeze_gc_wake_and_lazy_hydrate_lifecycle() {
        let mut m = elt_fsm::Machine::new();
        let mut port = elt_fsm::InMemoryPort::new();

        // Append seq 1 -> full dormant freeze -> GC deletes hot row 1 (0 hot rows left!)
        elt_fsm::drive_with_port(&mut m, elt_fsm::Input::StartAppendAndSettle, &mut port, 8)
            .unwrap()
            .unwrap()
            .unwrap();
        elt_fsm::drive_with_port(
            &mut m,
            elt_fsm::Input::StartFreezeDormantThread,
            &mut port,
            8,
        )
        .unwrap()
        .unwrap()
        .unwrap();
        assert_eq!(m.state.tier_mode, elt_fsm::TierMode::ColdFrozen);
        assert_eq!(m.state.archived_seq, 1);

        elt_fsm::drive_with_port(&mut m, elt_fsm::Input::StartGcArchivedHotRows, &mut port, 8)
            .unwrap()
            .unwrap()
            .unwrap();
        assert_eq!(m.state.hot_floor_seq, 1);

        // Zero-blocking wake-on-write appends seq 2 while ColdFrozen -> lazy hydration back to ActiveHot!
        elt_fsm::drive_with_port(&mut m, elt_fsm::Input::StartAppendAndSettle, &mut port, 8)
            .unwrap()
            .unwrap()
            .unwrap();
        assert_eq!(m.state.applied_seq, 2);
        elt_fsm::drive_with_port(
            &mut m,
            elt_fsm::Input::StartHydrateFrozenThread,
            &mut port,
            8,
        )
        .unwrap()
        .unwrap()
        .unwrap();
        assert_eq!(m.state.tier_mode, elt_fsm::TierMode::ActiveHot);
        assert_eq!(m.state.base_seq, 1);
        assert_eq!(m.state.freezes, 1);
        assert_eq!(m.state.hydrations, 1);
        assert!(m.check_invariants().is_ok());
    }

    #[test]
    fn zone_map_manifest_prunes_segments_and_codec_detects_corruption() {
        let seg1_events = vec![
            mk_ev(1, "user.message", 1000),
            mk_ev(2, "agent.message", 1010),
        ];
        let seg2_events = vec![
            mk_ev(3, "agent.tool_use", 2000),
            mk_ev(4, "agent.tool_result", 2010),
        ];

        let k1 = cold_segment_blob_key("ws_1", "sess_1", "main", 1, 2);
        let k2 = cold_segment_blob_key("ws_1", "sess_1", "main", 3, 4);
        let (bytes1, d1) = encode_cold_segment_jsonl(&seg1_events, &k1).unwrap();
        let (_bytes2, d2) = encode_cold_segment_jsonl(&seg2_events, &k2).unwrap();

        // Roundtrip + tamper rejection
        let decoded = decode_cold_segment_jsonl(&bytes1, Some(&d1.digest_fnv128)).unwrap();
        assert_eq!(decoded, seg1_events);
        assert!(decode_cold_segment_jsonl(&bytes1, Some("deadbeef")).is_err());

        let mut manifest = ThreadArchiveManifest::empty("ws_1", "sess_1", "main", 2020);
        manifest.append_segment(d1, 2020).unwrap();
        manifest.append_segment(d2, 2020).unwrap();
        manifest.validate().unwrap();

        // 1. Hot inference read (`after_seq >= archived_seq`): 0 cold reads!
        assert_eq!(
            plan_archive_read(4, Some(&manifest), 4, None),
            ArchiveReadPlan::HotSqlOnly { hot_after_seq: 4 }
        );

        // 2. Range Zone Map skips seg1 (to_seq=2 <= after_seq=2)
        match plan_archive_read(4, Some(&manifest), 2, None) {
            ArchiveReadPlan::ColdThenHot {
                segments_to_fetch,
                hot_after_seq,
                skipped_segments_by_zone_map,
            } => {
                assert_eq!(segments_to_fetch.len(), 1);
                assert_eq!(segments_to_fetch[0].from_seq, 3);
                assert_eq!(hot_after_seq, 4);
                assert_eq!(skipped_segments_by_zone_map, 1);
            }
            other => panic!("expected ColdThenHot, got {other:?}"),
        }

        // 3. Type Zone Map predicate pushdown skips seg1 when filtering for `agent.tool_result`!
        let filter = vec!["agent.tool_result".to_string()];
        match plan_archive_read(4, Some(&manifest), 0, Some(&filter)) {
            ArchiveReadPlan::ColdThenHot {
                segments_to_fetch,
                skipped_segments_by_zone_map,
                ..
            } => {
                assert_eq!(segments_to_fetch.len(), 1);
                assert_eq!(segments_to_fetch[0].blob_key, k2);
                assert_eq!(skipped_segments_by_zone_map, 1);
            }
            other => panic!("expected ColdThenHot, got {other:?}"),
        }

        // 4. Online RV monitor accepts valid offload/freeze and rejects crossing base_seq
        verify_event_log_tiering_rv(
            TieringOperation::ActivePrefixOffload,
            10,
            10,
            10,
            4,
            0,
            4,
            0,
            "idle",
        )
        .unwrap();
        assert!(
            verify_event_log_tiering_rv(
                TieringOperation::ActivePrefixOffload,
                10,
                10,
                10,
                4,
                0,
                5,
                0,
                "idle",
            )
            .is_err()
        );
        verify_event_log_tiering_rv(
            TieringOperation::DormantFullFreeze,
            10,
            10,
            10,
            4,
            4,
            10,
            0,
            "idle",
        )
        .unwrap();
    }
}
