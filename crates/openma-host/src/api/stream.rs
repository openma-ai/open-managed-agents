//! HTTP + SSE backlog drain and live EventLog tail streaming (`/stream`, `/threads/:id/stream`).

use std::collections::VecDeque;
use std::convert::Infallible;
use std::sync::Arc;
use std::time::Duration;

use axum::extract::{Path, RawQuery, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::sse::{Event, KeepAlive, Sse};
use axum::response::Response;
use futures_util::stream::{self, Stream};
use openma_core::bonds::AuthPrincipal;
use openma_core::protocol::{SessionEventRecord, SessionWatermarkVector};
use openma_storage::StoragePort;
use tokio::sync::broadcast;

use super::events::parse_opaque_page;
use super::{AppState, json_error, map_storage_err, require_auth};
use crate::doorbell::{CmaDeltaStreamKind, DoorbellFrame};

#[derive(Debug, Default)]
struct ParsedStreamQuery {
    /// CMA-compatible opaque cursor to drain from before tailing live events.
    page: Option<String>,
    /// Set `replay=0` to skip existing history and emit only events committed after connect;
    /// default (`replay=1` / omitted) drains from `page` (or seq 0) with zero gaps.
    replay: Option<u8>,
    /// Official CMA opt-in live streaming preview kinds (`event_deltas[]=agent.message`,
    /// `event_deltas[]=agent.thinking`). When empty, no ephemeral preview frames are emitted.
    event_deltas: std::collections::BTreeSet<CmaDeltaStreamKind>,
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

struct SseResyncState {
    storage: Arc<dyn StoragePort>,
    workspace_id: String,
    session_id: String,
    thread_filter: Option<String>,
    event_deltas: std::collections::BTreeSet<CmaDeltaStreamKind>,
    max_epoch_by_thread: std::collections::BTreeMap<String, u64>,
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

    // Subscribe to volatile broadcast doorbell BEFORE querying storage so zero events are lost.
    let rx = state
        .doorbell
        .subscribe(&principal.workspace_id, &session_id)
        .await;
    let existing = state
        .tiering_service()
        .read_session_delta_tiered(&principal.workspace_id, &session_id, &wm, None)
        .await
        .map(|o| o.events)
        .map_err(map_storage_err)?;

    let mut pending = VecDeque::new();
    let mut max_epoch_by_thread = std::collections::BTreeMap::new();
    for ev in existing {
        if let Some(ref tid) = thread_filter
            && &ev.thread_id != tid
        {
            continue;
        }
        if let Some(ep) = ev.payload.get("epoch").and_then(|v| v.as_u64()) {
            let entry = max_epoch_by_thread.entry(ev.thread_id.clone()).or_insert(0);
            if ep > *entry {
                *entry = ep;
            }
        }
        let _ = wm.advance(&ev.thread_id, ev.thread_seq);
        if drain_backlog {
            pending.push_back(ev);
        }
    }

    let unfold_state = SseResyncState {
        storage: state.storage.clone(),
        workspace_id: principal.workspace_id,
        session_id,
        thread_filter,
        event_deltas: query.event_deltas,
        max_epoch_by_thread,
        wm,
        rx,
        pending,
    };

    // Gap-free SSE stream: drains pending backlog cleanly, streams live doorbell frames in strict
    // FIFO order (filtering opt-in epoch-fenced CMA `event_start`/`event_delta` previews), and on
    // `RecvError::Lagged` automatically resyncs missed canonical deltas from authoritative storage.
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

            match st.rx.recv().await {
                Ok(DoorbellFrame::Canonical(ev)) => {
                    if let Some(ref tid) = st.thread_filter
                        && &ev.thread_id != tid
                    {
                        continue;
                    }
                    if ev.thread_seq <= st.wm.seq_for(&ev.thread_id) {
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
                    if !st.event_deltas.contains(&frame.stream_kind) {
                        continue;
                    }
                    if let Some(ref tid) = st.thread_filter
                        && &frame.thread_id != tid
                    {
                        continue;
                    }
                    // Monotonic lease-epoch execution fence (`SessionExecutionFence`):
                    // drop any stale preview from an evicted controller epoch.
                    let max_ep = st
                        .max_epoch_by_thread
                        .entry(frame.thread_id.clone())
                        .or_insert(0);
                    if frame.epoch < *max_ep {
                        continue;
                    }
                    if frame.epoch > *max_ep {
                        *max_ep = frame.epoch;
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
                    if let Ok(missed) = st
                        .storage
                        .list_session_delta(&st.workspace_id, &st.session_id, &st.wm)
                        .await
                    {
                        for ev in missed {
                            if let Some(ref tid) = st.thread_filter
                                && &ev.thread_id != tid
                            {
                                continue;
                            }
                            if ev.thread_seq > st.wm.seq_for(&ev.thread_id) {
                                let _ = st.wm.advance(&ev.thread_id, ev.thread_seq);
                                st.pending.push_back(ev);
                            }
                        }
                    }
                }
                Err(broadcast::error::RecvError::Closed) => return None,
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

