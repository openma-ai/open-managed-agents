//! HTTP + SSE backlog drain and live EventLog tail streaming (`/stream`, `/threads/:id/stream`).
//!
//! Driven directly by the Z3 `PROVED_UNBOUNDED` ILVM `sse_stream_server_v1` protocol (`INV-S26`, `INV-L26`):
//! - Subscribe-before-backlog ordering (`INV_SSE_SUBSCRIBE_BEFORE_READ`) guarantees zero dropped events.
//! - Both initial backlog AND `RecvError::Lagged` recovery run through `tiering_service()`
//!   (`read_session_delta_tiered`) and refresh both `wm` and `max_epoch_by_thread`.
//! - Monotonic watermark dedup and monotonic execution-epoch fencing for ephemeral preview deltas.

use std::collections::{BTreeMap, BTreeSet, VecDeque};
use std::convert::Infallible;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::extract::{Path, RawQuery, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::Response;
use axum::response::sse::{Event, KeepAlive, Sse};
use futures_util::stream::{self, Stream};
use openma_core::bonds::AuthPrincipal;
use openma_core::protocol::{SessionEventRecord, SessionWatermarkVector};
use tokio::sync::broadcast;

use super::events::parse_opaque_page;
use super::{AppState, json_error, require_auth};
use crate::doorbell::{CmaDeltaStreamKind, DoorbellFrame};
use crate::generated::sse_stream_server_v1::{
    Effect, EffectOutcome, FrameVerdict, Input, Machine, OnViolation, OpaqueTypes,
    ServerStreamPhase, SseStreamServer,
};
use crate::generated::sse_stream_server_v1_tokio::{SseStreamServerAsyncPort, drive_tokio};

#[derive(Debug, Default)]
struct ParsedStreamQuery {
    /// CMA-compatible opaque cursor to drain from before tailing live events.
    page: Option<String>,
    /// Set `replay=0` to skip existing history and emit only events committed after connect;
    /// default (`replay=1` / omitted) drains from `page` (or seq 0) with zero gaps.
    replay: Option<u8>,
    /// Official CMA opt-in live streaming preview kinds (`event_deltas[]=agent.message`,
    /// `event_deltas[]=agent.thinking`). When empty, no ephemeral preview frames are emitted.
    event_deltas: BTreeSet<CmaDeltaStreamKind>,
}

fn percent_decode_query_component(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'+' => {
                out.push(b' ');
                i += 1;
            }
            b'%' if i + 2 < bytes.len() => {
                let hex_pair = &input[i + 1..i + 3];
                if let Ok(byte) = u8::from_str_radix(hex_pair, 16) {
                    out.push(byte);
                    i += 3;
                    continue;
                }
                out.push(b'%');
                i += 1;
            }
            b => {
                out.push(b);
                i += 1;
            }
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn parse_stream_query(raw: Option<&str>) -> Result<ParsedStreamQuery, Response> {
    let mut parsed = ParsedStreamQuery::default();
    let Some(qs) = raw.filter(|s| !s.trim().is_empty()) else {
        return Ok(parsed);
    };
    for pair in qs.split('&') {
        if pair.is_empty() {
            continue;
        }
        let (raw_k, raw_v) = pair.split_once('=').unwrap_or((pair, ""));
        let key = percent_decode_query_component(raw_k);
        let val = percent_decode_query_component(raw_v);
        match key.as_str() {
            "page" => {
                if !val.trim().is_empty() {
                    parsed.page = Some(val);
                }
            }
            "replay" => {
                let v = val.trim().parse::<u8>().map_err(|_| {
                    json_error(
                        StatusCode::BAD_REQUEST,
                        "invalid_request",
                        format!("Invalid request field replay: expected 0 or 1, got '{val}'"),
                    )
                })?;
                parsed.replay = Some(v);
            }
            "event_deltas[]" | "event_deltas" => {
                for item in val.split(',').map(str::trim).filter(|s| !s.is_empty()) {
                    let kind = CmaDeltaStreamKind::parse(item).ok_or_else(|| {
                        json_error(
                            StatusCode::BAD_REQUEST,
                            "invalid_request",
                            format!(
                                "Invalid request field event_deltas: unsupported delta type '{item}' (expected 'agent.message' or 'agent.thinking')"
                            ),
                        )
                    })?;
                    parsed.event_deltas.insert(kind);
                }
            }
            _ => {}
        }
    }
    Ok(parsed)
}

#[derive(Debug, Clone, Default)]
struct HostSseOpaques;

impl OpaqueTypes for HostSseOpaques {
    type SubscriptionHandle = u64;
    type EventBatch = Vec<SessionEventRecord>;
}

struct HostSsePort {
    state: AppState,
    workspace_id: String,
    session_id: String,
    wm_snapshot: Mutex<SessionWatermarkVector>,
    rx_slot: Mutex<Option<broadcast::Receiver<DoorbellFrame>>>,
    last_error: Mutex<Option<String>>,
}

impl SseStreamServerAsyncPort<HostSseOpaques> for HostSsePort {
    async fn execute<'a>(
        &'a self,
        effect: Effect,
        _state: &'a SseStreamServer<HostSseOpaques>,
    ) -> EffectOutcome<HostSseOpaques> {
        match effect {
            Effect::SubscribeDoorbell => {
                let rx = self
                    .state
                    .doorbell
                    .subscribe(&self.workspace_id, &self.session_id)
                    .await;
                *self.rx_slot.lock().unwrap_or_else(|e| e.into_inner()) = Some(rx);
                EffectOutcome::SubscribeDoorbellOk(1)
            }
            Effect::ReadTieredBacklog => {
                let wm = self
                    .wm_snapshot
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .clone();
                match self
                    .state
                    .tiering_service()
                    .read_session_delta_tiered(&self.workspace_id, &self.session_id, &wm, None)
                    .await
                {
                    Ok(out) => EffectOutcome::ReadTieredBacklogOk(out.events),
                    Err(err) => {
                        *self.last_error.lock().unwrap_or_else(|e| e.into_inner()) =
                            Some(err.to_string());
                        EffectOutcome::Rejected
                    }
                }
            }
        }
    }
}

fn absorb_batch_into_pending(
    batch: Vec<SessionEventRecord>,
    thread_filter: Option<&str>,
    wm: &mut SessionWatermarkVector,
    max_epoch_by_thread: &mut BTreeMap<String, u64>,
    pending: &mut VecDeque<SessionEventRecord>,
    emit_events: bool,
) {
    for ev in batch {
        if let Some(tid) = thread_filter
            && ev.thread_id != tid
        {
            continue;
        }
        if let Some(ep) = ev.payload.get("epoch").and_then(|v| v.as_u64()) {
            let entry = max_epoch_by_thread.entry(ev.thread_id.clone()).or_insert(0);
            if ep > *entry {
                *entry = ep;
            }
        }
        if ev.thread_seq > wm.seq_for(&ev.thread_id) {
            let _ = wm.advance(&ev.thread_id, ev.thread_seq);
            if emit_events {
                pending.push_back(ev);
            }
        }
    }
}

struct SseResyncState {
    port: Arc<HostSsePort>,
    fsm: Machine<HostSseOpaques>,
    thread_filter: Option<String>,
    event_deltas: BTreeSet<CmaDeltaStreamKind>,
    max_epoch_by_thread: BTreeMap<String, u64>,
    wm: SessionWatermarkVector,
    rx: broadcast::Receiver<DoorbellFrame>,
    pending: VecDeque<SessionEventRecord>,
}

async fn open_sse_stream(
    state: AppState,
    principal: AuthPrincipal,
    session_id: String,
    thread_filter: Option<String>,
    raw_query: Option<String>,
) -> Result<Sse<impl Stream<Item = Result<Event, Infallible>>>, Response> {
    let query = parse_stream_query(raw_query.as_deref())?;
    let explicit_cursor = query.page.is_some();
    let mut wm = parse_opaque_page(query.page.as_deref())?;
    let drain_backlog = explicit_cursor || query.replay.unwrap_or(1) != 0;

    let port = Arc::new(HostSsePort {
        state,
        workspace_id: principal.workspace_id,
        session_id,
        wm_snapshot: Mutex::new(wm.clone()),
        rx_slot: Mutex::new(None),
        last_error: Mutex::new(None),
    });

    // ILVM `sse_stream_server_v1` structurally enforces SubscribeDoorbell -> ReadTieredBacklog (`INV-S26`).
    let mut fsm = Machine::<HostSseOpaques>::with_opaques();
    let start_res = drive_tokio(
        &mut fsm,
        Input::StartStartLiveStream,
        port.as_ref(),
        8,
        OnViolation::FailFast,
    )
    .await;
    if start_res.is_err() || fsm.state.phase != ServerStreamPhase::DrainingBacklog {
        let msg = port
            .last_error
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
            .unwrap_or_else(|| "failed to open tiered SSE stream".to_string());
        return Err(json_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "storage_error",
            msg,
        ));
    }

    let Some(rx) = port.rx_slot.lock().unwrap_or_else(|e| e.into_inner()).take() else {
        return Err(json_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "sse_internal",
            "missing doorbell subscription after ILVM StartStartLiveStream",
        ));
    };
    let initial_batch = fsm.state.backlog_batch.clone().unwrap_or_default();
    let mut pending = VecDeque::new();
    let mut max_epoch_by_thread = BTreeMap::new();
    absorb_batch_into_pending(
        initial_batch,
        thread_filter.as_deref(),
        &mut wm,
        &mut max_epoch_by_thread,
        &mut pending,
        drain_backlog,
    );

    let unfold_state = SseResyncState {
        port,
        fsm,
        thread_filter,
        event_deltas: query.event_deltas,
        max_epoch_by_thread,
        wm,
        rx,
        pending,
    };

    // Gap-free SSE stream governed online by `sse_stream_server_v1::Machine` (`OnViolation::FailFast`):
    // drains backlog, transitions cleanly `DrainingBacklog -> LiveTailing`, routes canonical &
    // epoch-fenced ephemeral Doorbell frames, and on `RecvError::Lagged` runs authoritative tiered
    // storage resync (`LaggedResyncing -> DrainingBacklog -> LiveTailing`) updating both `wm` & epoch fences.
    let event_stream = stream::unfold(unfold_state, |mut st| async move {
        loop {
            if let Some(ev) = st.pending.pop_front() {
                if let Ok(sse_ev) = Event::default()
                    .id(ev.event_id.clone())
                    .event(ev.event_type.clone())
                    .json_data(&ev)
                {
                    return Some((Ok(sse_ev), st));
                }
                continue;
            }

            if st.fsm.state.phase == ServerStreamPhase::DrainingBacklog {
                let mut ignored = Vec::new();
                if st
                    .fsm
                    .observe(
                        Input::StartFinishBacklogDrain,
                        OnViolation::FailFast,
                        |e| ignored.push(e),
                        |_| {},
                    )
                    .is_err()
                {
                    return None;
                }
            }

            if st.fsm.state.phase == ServerStreamPhase::Closed {
                return None;
            }

            match st.rx.recv().await {
                Ok(DoorbellFrame::Canonical(ev)) => {
                    if let Some(ref tid) = st.thread_filter
                        && &ev.thread_id != tid
                    {
                        continue;
                    }
                    let is_strictly_newer = ev.thread_seq > st.wm.seq_for(&ev.thread_id);
                    let mut ignored = Vec::new();
                    if st
                        .fsm
                        .observe(
                            Input::StartReceiveLiveCanonical { is_strictly_newer },
                            OnViolation::FailFast,
                            |e| ignored.push(e),
                            |_| {},
                        )
                        .is_err()
                    {
                        return None;
                    }
                    if st.fsm.state.last_verdict != FrameVerdict::EmitCanonical {
                        continue;
                    }
                    if let Some(ep) = ev.payload.get("epoch").and_then(|v| v.as_u64()) {
                        let entry = st
                            .max_epoch_by_thread
                            .entry(ev.thread_id.clone())
                            .or_insert(0);
                        if ep > *entry {
                            *entry = ep;
                        }
                    }
                    let _ = st.wm.advance(&ev.thread_id, ev.thread_seq);
                    if let Ok(sse_ev) = Event::default()
                        .id(ev.event_id.clone())
                        .event(ev.event_type.clone())
                        .json_data(&ev)
                    {
                        return Some((Ok(sse_ev), st));
                    }
                }
                Ok(DoorbellFrame::Ephemeral(frame)) => {
                    if let Some(ref tid) = st.thread_filter
                        && &frame.thread_id != tid
                    {
                        continue;
                    }
                    let deltas_enabled = st.event_deltas.contains(&frame.stream_kind);
                    let max_ep = *st.max_epoch_by_thread.get(&frame.thread_id).unwrap_or(&0);
                    let epoch_not_stale = frame.epoch >= max_ep;
                    let mut ignored = Vec::new();
                    if st
                        .fsm
                        .observe(
                            Input::StartReceiveLiveEphemeral {
                                deltas_enabled,
                                epoch_not_stale,
                            },
                            OnViolation::FailFast,
                            |e| ignored.push(e),
                            |_| {},
                        )
                        .is_err()
                    {
                        return None;
                    }
                    if st.fsm.state.last_verdict != FrameVerdict::EmitEphemeral {
                        continue;
                    }
                    let entry = st
                        .max_epoch_by_thread
                        .entry(frame.thread_id.clone())
                        .or_insert(0);
                    if frame.epoch > *entry {
                        *entry = frame.epoch;
                    }
                    // Per CMA contract: ephemeral previews carry no EventLog `id:` and never enter history.
                    if let Ok(sse_ev) = Event::default()
                        .event(frame.sse_event)
                        .json_data(&frame.payload)
                    {
                        return Some((Ok(sse_ev), st));
                    }
                }
                Err(broadcast::error::RecvError::Lagged(_skipped)) => {
                    *st.port.wm_snapshot.lock().unwrap_or_else(|e| e.into_inner()) = st.wm.clone();
                    if drive_tokio(
                        &mut st.fsm,
                        Input::StartOnDoorbellLagged,
                        st.port.as_ref(),
                        8,
                        OnViolation::FailFast,
                    )
                    .await
                    .is_err()
                        || st.fsm.state.phase != ServerStreamPhase::DrainingBacklog
                    {
                        return None;
                    }
                    let missed = st.fsm.state.backlog_batch.clone().unwrap_or_default();
                    absorb_batch_into_pending(
                        missed,
                        st.thread_filter.as_deref(),
                        &mut st.wm,
                        &mut st.max_epoch_by_thread,
                        &mut st.pending,
                        true,
                    );
                }
                Err(broadcast::error::RecvError::Closed) => {
                    let mut ignored = Vec::new();
                    let _ = st.fsm.observe(
                        Input::StartCloseStream,
                        OnViolation::FailFast,
                        |e| ignored.push(e),
                        |_| {},
                    );
                    return None;
                }
            }
        }
    });

    Ok(Sse::new(event_stream).keep_alive(KeepAlive::new().interval(Duration::from_secs(15))))
}

pub(super) async fn stream_session(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(session_id): Path<String>,
    RawQuery(raw_query): RawQuery,
) -> Result<Sse<impl Stream<Item = Result<Event, Infallible>>>, Response> {
    let principal = require_auth(&state, &headers)?;
    open_sse_stream(state, principal, session_id, None, raw_query).await
}

pub(super) async fn stream_thread_events(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((session_id, thread_id)): Path<(String, String)>,
    RawQuery(raw_query): RawQuery,
) -> Result<Sse<impl Stream<Item = Result<Event, Infallible>>>, Response> {
    let principal = require_auth(&state, &headers)?;
    open_sse_stream(state, principal, session_id, Some(thread_id), raw_query).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::generated::sse_stream_server_v1 as sss;

    #[tokio::test]
    async fn sse_stream_server_ilvm_enforces_subscribe_before_backlog_tiered_lag_resync_and_epoch_fence() {
        // 1. Anti-vacuity: verify generated ILVM invariants reject broken subscribe/mode/close states
        let mut bad_order = sss::SseStreamServer::<sss::UnitOpaques>::initial();
        bad_order.mode = sss::DeliveryMode::LiveTail;
        bad_order.phase = ServerStreamPhase::ReadingBacklog;
        bad_order.subscribed = false;
        assert_eq!(
            sss::check_state_invariants(&bad_order).unwrap_err().0,
            "INV_SSE_SUBSCRIBE_BEFORE_READ"
        );

        let mut bad_oneshot = sss::SseStreamServer::<sss::UnitOpaques>::initial();
        bad_oneshot.mode = sss::DeliveryMode::OneShotDrain;
        bad_oneshot.phase = ServerStreamPhase::LiveTailing;
        assert_eq!(
            sss::check_state_invariants(&bad_oneshot).unwrap_err().0,
            "INV_SSE_ONESHOT_NEVER_SUBSCRIBES_OR_TAILS"
        );

        // 2. Drive LiveTail startup + duplicate canonical drop + stale-epoch ephemeral drop + Lagged tiered resync
        struct MockSsePort {
            trace: Mutex<Vec<&'static str>>,
            reads: Mutex<usize>,
        }
        impl SseStreamServerAsyncPort<HostSseOpaques> for MockSsePort {
            async fn execute<'a>(
                &'a self,
                effect: Effect,
                _state: &'a SseStreamServer<HostSseOpaques>,
            ) -> EffectOutcome<HostSseOpaques> {
                match effect {
                    Effect::SubscribeDoorbell => {
                        self.trace.lock().unwrap().push("subscribe_doorbell");
                        EffectOutcome::SubscribeDoorbellOk(1)
                    }
                    Effect::ReadTieredBacklog => {
                        self.trace.lock().unwrap().push("read_tiered_backlog");
                        let mut r = self.reads.lock().unwrap();
                        *r += 1;
                        let seq = *r as u64;
                        let epoch = *r as u64;
                        EffectOutcome::ReadTieredBacklogOk(vec![SessionEventRecord {
                            workspace_id: "ws_1".into(),
                            session_id: "sess_1".into(),
                            thread_id: "main".into(),
                            thread_seq: seq,
                            event_id: format!("ev_{seq}"),
                            event_type: "session.status_running".into(),
                            dedupe_key: None,
                            payload: serde_json::json!({ "epoch": epoch }),
                            created_at_ms: 1000 + seq as i64,
                        }])
                    }
                }
            }
        }

        let port = MockSsePort {
            trace: Mutex::new(Vec::new()),
            reads: Mutex::new(0),
        };
        let mut fsm = Machine::<HostSseOpaques>::with_opaques();
        drive_tokio(&mut fsm, Input::StartStartLiveStream, &port, 8, OnViolation::FailFast)
            .await
            .unwrap();
        assert_eq!(fsm.state.phase, ServerStreamPhase::DrainingBacklog);
        assert_eq!(
            *port.trace.lock().unwrap(),
            vec!["subscribe_doorbell", "read_tiered_backlog"],
            "Doorbell subscription MUST precede tiered backlog query"
        );

        let mut wm = SessionWatermarkVector::default();
        let mut max_ep = BTreeMap::new();
        let mut pending = VecDeque::new();
        absorb_batch_into_pending(
            fsm.state.backlog_batch.clone().unwrap(),
            None,
            &mut wm,
            &mut max_ep,
            &mut pending,
            true,
        );
        assert_eq!(wm.seq_for("main"), 1);
        assert_eq!(max_ep["main"], 1);

        let mut effs = Vec::new();
        fsm.observe(Input::StartFinishBacklogDrain, OnViolation::FailFast, |e| effs.push(e), |_| {})
            .unwrap();
        assert_eq!(fsm.state.phase, ServerStreamPhase::LiveTailing);

        // Duplicate canonical dropped; newer emitted
        fsm.observe(
            Input::StartReceiveLiveCanonical { is_strictly_newer: false },
            OnViolation::FailFast,
            |e| effs.push(e),
            |_| {},
        )
        .unwrap();
        assert_eq!(fsm.state.last_verdict, FrameVerdict::DropDuplicateCanonical);

        // Lagged -> forces tiered resync -> updates wm & max_epoch to 2!
        drive_tokio(&mut fsm, Input::StartOnDoorbellLagged, &port, 8, OnViolation::FailFast)
            .await
            .unwrap();
        assert_eq!(fsm.state.phase, ServerStreamPhase::DrainingBacklog);
        absorb_batch_into_pending(
            fsm.state.backlog_batch.clone().unwrap(),
            None,
            &mut wm,
            &mut max_ep,
            &mut pending,
            true,
        );
        assert_eq!(wm.seq_for("main"), 2);
        assert_eq!(max_ep["main"], 2, "Lagged tiered resync MUST advance max_epoch fence");

        fsm.observe(Input::StartFinishBacklogDrain, OnViolation::FailFast, |e| effs.push(e), |_| {})
            .unwrap();
        // Stale epoch 1 ephemeral preview MUST be dropped after lag resync raised max_epoch to 2!
        fsm.observe(
            Input::StartReceiveLiveEphemeral {
                deltas_enabled: true,
                epoch_not_stale: 1 >= max_ep["main"],
            },
            OnViolation::FailFast,
            |e| effs.push(e),
            |_| {},
        )
        .unwrap();
        assert_eq!(fsm.state.last_verdict, FrameVerdict::DropStaleEpochEphemeral);

        // Clean close is absorbing
        fsm.observe(Input::StartCloseStream, OnViolation::FailFast, |e| effs.push(e), |_| {})
            .unwrap();
        assert_eq!(fsm.state.phase, ServerStreamPhase::Closed);
        assert_eq!(fsm.state.closed_rank, 1);
    }
}
