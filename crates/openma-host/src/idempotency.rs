//! Outer HTTP Idempotency store (`http_idempotency`), strictly outside Pure Kernel `session_events`.
//!
//! Driven directly by the Z3 `PROVED_UNBOUNDED` ILVM `http_idempotency_v1` protocol (`INV-S25`, `INV-L25`):
//! - Atomic `InFlight` claim eliminates concurrent retry TOCTOU races (`409 idempotency_key_in_flight`).
//! - Same `Idempotency-Key` + same request hash -> replays cached status/body (`Idempotency-Replayed: true`).
//! - Same `Idempotency-Key` + mismatched request hash -> returns `409 idempotency_key_conflict`.
//! - Clean pre-effect rejection releases `InFlight` back to `Empty` so valid retries succeed.
//! - Ambiguous mutation outcomes seal the slot as `AmbiguousSealed` (`409 idempotency_key_ambiguous`),
//!   forbidding blind replay until TTL expiration.

use std::collections::{BTreeMap, VecDeque};
use std::future::Future;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

use axum::Json;
use axum::http::{HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use tokio::sync::RwLock;

use crate::auth::sha256_hex;
use crate::generated::http_idempotency_v1::{
    ClaimDecision, Effect, EffectOutcome, HttpIdempotency, IdemOutcome, Input, Machine,
    OnViolation, OpaqueTypes, SlotPhase,
};
use crate::generated::http_idempotency_v1_tokio::{HttpIdempotencyAsyncPort, drive_tokio};

type IdemKey = (String, String, String, String);

const DEFAULT_IDEM_TTL_MS: i64 = 86_400_000; // 24 hours
const DEFAULT_IDEM_MAX_ENTRIES: usize = 10_000;

#[derive(Debug, Clone)]
pub struct CachedIdemResponse {
    pub request_hash: String,
    pub status: StatusCode,
    pub body: serde_json::Value,
    pub created_at_ms: i64,
}

#[derive(Debug, Clone)]
pub enum IdemLookup {
    Miss,
    Replay(CachedIdemResponse),
    Conflict,
    InFlight,
    Ambiguous,
}

/// Outcome returned by the caller's HTTP mutation closure inside `execute_idempotent`.
#[derive(Debug, Clone)]
pub enum IdemSideEffectOutcome {
    /// Mutation succeeded deterministically; commit and cache this response.
    Commit(StatusCode, serde_json::Value),
    /// Clean pre-effect error (validation / auth / 404 / quota deny); release `InFlight` lock.
    RejectPreEffect(StatusCode, serde_json::Value),
    /// Unknown / ambiguous mutation failure; seal slot `AmbiguousSealed` (forbid blind replay).
    Ambiguous(StatusCode, serde_json::Value),
}

#[derive(Debug, Clone)]
enum SlotRecordState {
    InFlight,
    Committed(CachedIdemResponse),
    AmbiguousSealed,
}

#[derive(Debug, Clone)]
struct IdemEntry {
    request_hash: String,
    created_at_ms: i64,
    state: SlotRecordState,
}

#[derive(Debug, Default)]
struct IdemInner {
    entries: BTreeMap<IdemKey, IdemEntry>,
    order: VecDeque<(i64, IdemKey)>,
}

#[derive(Debug)]
pub struct HttpIdempotencyStore {
    inner: RwLock<IdemInner>,
    ttl_ms: i64,
    max_entries: usize,
}

impl Default for HttpIdempotencyStore {
    fn default() -> Self {
        Self::with_limits(DEFAULT_IDEM_TTL_MS, DEFAULT_IDEM_MAX_ENTRIES)
    }
}

#[derive(Debug, Clone, Default)]
struct HostIdemOpaques;

impl OpaqueTypes for HostIdemOpaques {
    type CachedResponse = CachedIdemResponse;
}

impl HttpIdempotencyStore {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn with_limits(ttl_ms: i64, max_entries: usize) -> Self {
        Self {
            inner: RwLock::new(IdemInner::default()),
            ttl_ms: ttl_ms.max(1),
            max_entries: max_entries.max(1),
        }
    }

    fn now_ms() -> i64 {
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_millis() as i64)
            .unwrap_or(0)
    }

    pub fn fingerprint(body: &serde_json::Value) -> String {
        sha256_hex(&body.to_string())
    }

    fn evict_expired_and_enforce_cap(guard: &mut IdemInner, now: i64, ttl_ms: i64, max_entries: usize, preserve_key: Option<&IdemKey>) {
        while let Some((ts, _)) = guard.order.front() {
            if now.saturating_sub(*ts) > ttl_ms {
                if let Some((evict_ts, evict_key)) = guard.order.pop_front()
                    && guard
                        .entries
                        .get(&evict_key)
                        .map(|e| e.created_at_ms == evict_ts)
                        .unwrap_or(false)
                {
                    guard.entries.remove(&evict_key);
                }
            } else {
                break;
            }
        }
        while guard.entries.len() >= max_entries
            && preserve_key.is_none_or(|k| !guard.entries.contains_key(k))
        {
            let Some((evict_ts, evict_key)) = guard.order.pop_front() else {
                break;
            };
            if guard
                .entries
                .get(&evict_key)
                .map(|e| e.created_at_ms == evict_ts)
                .unwrap_or(false)
            {
                guard.entries.remove(&evict_key);
            }
        }
    }

    /// Atomically inspects or claims an `InFlight` idempotency slot in a single write lock (`INV-S25`).
    pub async fn claim_slot(
        &self,
        workspace_id: &str,
        method: &str,
        path: &str,
        idem_key: &str,
        request_hash: &str,
    ) -> (ClaimDecision, Option<CachedIdemResponse>) {
        let now = Self::now_ms();
        let key = (
            workspace_id.to_string(),
            method.to_string(),
            path.to_string(),
            idem_key.to_string(),
        );
        let mut guard = self.inner.write().await;
        Self::evict_expired_and_enforce_cap(&mut guard, now, self.ttl_ms, self.max_entries, Some(&key));

        if let Some(existing) = guard.entries.get(&key) {
            if now.saturating_sub(existing.created_at_ms) <= self.ttl_ms {
                if existing.request_hash != request_hash {
                    return (ClaimDecision::ConflictFingerprint, None);
                }
                return match &existing.state {
                    SlotRecordState::InFlight => (ClaimDecision::ConflictInFlight, None),
                    SlotRecordState::Committed(resp) => {
                        (ClaimDecision::ReplayCached, Some(resp.clone()))
                    }
                    SlotRecordState::AmbiguousSealed => (ClaimDecision::ConflictAmbiguous, None),
                };
            }
            guard.entries.remove(&key);
        }

        guard.entries.insert(
            key.clone(),
            IdemEntry {
                request_hash: request_hash.to_string(),
                created_at_ms: now,
                state: SlotRecordState::InFlight,
            },
        );
        guard.order.push_back((now, key));
        (ClaimDecision::ClaimedNew, None)
    }

    pub async fn commit_slot(
        &self,
        workspace_id: &str,
        method: &str,
        path: &str,
        idem_key: &str,
        resp: CachedIdemResponse,
    ) -> bool {
        let key = (
            workspace_id.to_string(),
            method.to_string(),
            path.to_string(),
            idem_key.to_string(),
        );
        let mut guard = self.inner.write().await;
        if let Some(entry) = guard.entries.get_mut(&key)
            && matches!(entry.state, SlotRecordState::InFlight)
        {
            entry.state = SlotRecordState::Committed(resp);
            return true;
        }
        false
    }

    pub async fn release_in_flight_slot(
        &self,
        workspace_id: &str,
        method: &str,
        path: &str,
        idem_key: &str,
    ) -> bool {
        let key = (
            workspace_id.to_string(),
            method.to_string(),
            path.to_string(),
            idem_key.to_string(),
        );
        let mut guard = self.inner.write().await;
        if let Some(entry) = guard.entries.get(&key)
            && matches!(entry.state, SlotRecordState::InFlight)
        {
            guard.entries.remove(&key);
            return true;
        }
        false
    }

    pub async fn mark_slot_ambiguous(
        &self,
        workspace_id: &str,
        method: &str,
        path: &str,
        idem_key: &str,
    ) -> bool {
        let key = (
            workspace_id.to_string(),
            method.to_string(),
            path.to_string(),
            idem_key.to_string(),
        );
        let mut guard = self.inner.write().await;
        if let Some(entry) = guard.entries.get_mut(&key)
            && matches!(entry.state, SlotRecordState::InFlight)
        {
            entry.state = SlotRecordState::AmbiguousSealed;
            return true;
        }
        false
    }

    pub async fn lookup(
        &self,
        workspace_id: &str,
        method: &str,
        path: &str,
        idem_key: &str,
        request_hash: &str,
    ) -> IdemLookup {
        let now = Self::now_ms();
        let guard = self.inner.read().await;
        let k = (
            workspace_id.to_string(),
            method.to_string(),
            path.to_string(),
            idem_key.to_string(),
        );
        match guard.entries.get(&k) {
            None => IdemLookup::Miss,
            Some(entry) if now.saturating_sub(entry.created_at_ms) > self.ttl_ms => IdemLookup::Miss,
            Some(entry) if entry.request_hash != request_hash => IdemLookup::Conflict,
            Some(entry) => match &entry.state {
                SlotRecordState::Committed(resp) => IdemLookup::Replay(resp.clone()),
                SlotRecordState::InFlight => IdemLookup::InFlight,
                SlotRecordState::AmbiguousSealed => IdemLookup::Ambiguous,
            },
        }
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn store(
        &self,
        workspace_id: &str,
        method: &str,
        path: &str,
        idem_key: &str,
        request_hash: String,
        status: StatusCode,
        body: serde_json::Value,
    ) {
        let now = Self::now_ms();
        let key = (
            workspace_id.to_string(),
            method.to_string(),
            path.to_string(),
            idem_key.to_string(),
        );
        let mut guard = self.inner.write().await;
        Self::evict_expired_and_enforce_cap(&mut guard, now, self.ttl_ms, self.max_entries, Some(&key));
        guard.entries.insert(
            key.clone(),
            IdemEntry {
                request_hash: request_hash.clone(),
                created_at_ms: now,
                state: SlotRecordState::Committed(CachedIdemResponse {
                    request_hash,
                    status,
                    body,
                    created_at_ms: now,
                }),
            },
        );
        guard.order.push_back((now, key));
    }

    /// Executes an HTTP mutating handler strictly under the ILVM `http_idempotency_v1`
    /// state machine (`drive_tokio`, `OnViolation::FailFast`), guaranteeing:
    /// - Atomic single-flight `InFlight` claim (zero concurrent TOCTOU double execution)
    /// - Replayed cached responses carry `Idempotency-Replayed: true`
    /// - Fingerprint mismatches return `409 idempotency_key_conflict`
    /// - Concurrent in-flight duplicates return `409 idempotency_key_in_flight` + `Retry-After: 1`
    /// - Pre-effect rejections cleanly release the slot (`Releasing -> Empty`)
    /// - Ambiguous mutation failures seal `AmbiguousSealed` (`409 idempotency_key_ambiguous`)
    pub async fn execute_idempotent<F, Fut>(
        self: &Arc<Self>,
        workspace_id: &str,
        method: &str,
        path: &str,
        idem_key: &str,
        request_hash: &str,
        side_effect: F,
    ) -> Response
    where
        F: FnOnce() -> Fut + Send,
        Fut: Future<Output = IdemSideEffectOutcome> + Send,
    {
        struct HostIdemPort<F> {
            store: Arc<HttpIdempotencyStore>,
            ws: String,
            method: String,
            path: String,
            idem_key: String,
            req_hash: String,
            effect_fn: Mutex<Option<F>>,
            replayed_resp: Mutex<Option<CachedIdemResponse>>,
            error_resp: Mutex<Option<(StatusCode, serde_json::Value)>>,
            claimed_in_flight: AtomicBool,
            effect_started: AtomicBool,
            settled_slot: AtomicBool,
        }

        impl<F> Drop for HostIdemPort<F> {
            fn drop(&mut self) {
                // Cancel-safety: if the client disconnects mid-request while holding `InFlight`,
                // release pre-effect locks or seal ambiguous slots in background so the key never deadlocks.
                if self.claimed_in_flight.load(Ordering::SeqCst)
                    && !self.settled_slot.load(Ordering::SeqCst)
                {
                    let store = Arc::clone(&self.store);
                    let ws = self.ws.clone();
                    let method = self.method.clone();
                    let path = self.path.clone();
                    let idem_key = self.idem_key.clone();
                    let started = self.effect_started.load(Ordering::SeqCst);
                    if let Ok(handle) = tokio::runtime::Handle::try_current() {
                        handle.spawn(async move {
                            if started {
                                store.mark_slot_ambiguous(&ws, &method, &path, &idem_key).await;
                            } else {
                                store
                                    .release_in_flight_slot(&ws, &method, &path, &idem_key)
                                    .await;
                            }
                        });
                    }
                }
            }
        }

        impl<F, Fut> HttpIdempotencyAsyncPort<HostIdemOpaques> for HostIdemPort<F>
        where
            F: FnOnce() -> Fut + Send,
            Fut: Future<Output = IdemSideEffectOutcome> + Send,
        {
            #[allow(clippy::manual_async_fn)]
            fn execute<'a>(
                &'a self,
                effect: Effect<HostIdemOpaques>,
                _state: &'a HttpIdempotency<HostIdemOpaques>,
            ) -> impl Future<Output = EffectOutcome<HostIdemOpaques>> + Send + 'a {
                async move {
                    match effect {
                        Effect::ClaimIdempotencySlot => {
                            let (decision, cached) = self
                                .store
                                .claim_slot(
                                    &self.ws,
                                    &self.method,
                                    &self.path,
                                    &self.idem_key,
                                    &self.req_hash,
                                )
                                .await;
                            if decision == ClaimDecision::ClaimedNew {
                                self.claimed_in_flight.store(true, Ordering::SeqCst);
                            }
                            if let Some(c) = cached {
                                *self.replayed_resp.lock().unwrap_or_else(|e| e.into_inner()) =
                                    Some(c);
                            }
                            EffectOutcome::ClaimIdempotencySlotOk(decision)
                        }
                        Effect::LoadCachedResponse => {
                            let cached = self
                                .replayed_resp
                                .lock()
                                .unwrap_or_else(|e| e.into_inner())
                                .clone();
                            match cached {
                                Some(c) => EffectOutcome::LoadCachedResponseOk(c),
                                None => EffectOutcome::Rejected,
                            }
                        }
                        Effect::ExecuteSideEffect => {
                            let f = self
                                .effect_fn
                                .lock()
                                .unwrap_or_else(|e| e.into_inner())
                                .take();
                            let Some(run) = f else {
                                return EffectOutcome::Rejected;
                            };
                            self.effect_started.store(true, Ordering::SeqCst);
                            match run().await {
                                IdemSideEffectOutcome::Commit(status, body) => {
                                    EffectOutcome::ExecuteSideEffectOk(CachedIdemResponse {
                                        request_hash: self.req_hash.clone(),
                                        status,
                                        body,
                                        created_at_ms: HttpIdempotencyStore::now_ms(),
                                    })
                                }
                                IdemSideEffectOutcome::RejectPreEffect(status, body) => {
                                    self.effect_started.store(false, Ordering::SeqCst);
                                    *self.error_resp.lock().unwrap_or_else(|e| e.into_inner()) =
                                        Some((status, body));
                                    EffectOutcome::Rejected
                                }
                                IdemSideEffectOutcome::Ambiguous(status, body) => {
                                    *self.error_resp.lock().unwrap_or_else(|e| e.into_inner()) =
                                        Some((status, body));
                                    EffectOutcome::Ambiguous
                                }
                            }
                        }
                        Effect::CommitCachedResponse { resp } => {
                            let ok = self
                                .store
                                .commit_slot(&self.ws, &self.method, &self.path, &self.idem_key, resp)
                                .await;
                            self.settled_slot.store(true, Ordering::SeqCst);
                            if ok {
                                EffectOutcome::CommitCachedResponseOk(true)
                            } else {
                                EffectOutcome::Ambiguous
                            }
                        }
                        Effect::ReleaseInFlightSlot => {
                            let ok = self
                                .store
                                .release_in_flight_slot(
                                    &self.ws,
                                    &self.method,
                                    &self.path,
                                    &self.idem_key,
                                )
                                .await;
                            self.settled_slot.store(true, Ordering::SeqCst);
                            EffectOutcome::ReleaseInFlightSlotOk(ok)
                        }
                        Effect::MarkSlotAmbiguous => {
                            let ok = self
                                .store
                                .mark_slot_ambiguous(
                                    &self.ws,
                                    &self.method,
                                    &self.path,
                                    &self.idem_key,
                                )
                                .await;
                            self.settled_slot.store(true, Ordering::SeqCst);
                            EffectOutcome::MarkSlotAmbiguousOk(ok)
                        }
                    }
                }
            }
        }

        let port = HostIdemPort {
            store: Arc::clone(self),
            ws: workspace_id.to_string(),
            method: method.to_string(),
            path: path.to_string(),
            idem_key: idem_key.to_string(),
            req_hash: request_hash.to_string(),
            effect_fn: Mutex::new(Some(side_effect)),
            replayed_resp: Mutex::new(None),
            error_resp: Mutex::new(None),
            claimed_in_flight: AtomicBool::new(false),
            effect_started: AtomicBool::new(false),
            settled_slot: AtomicBool::new(false),
        };

        let mut machine = Machine::<HostIdemOpaques>::with_opaques();
        let _ = drive_tokio(
            &mut machine,
            Input::StartHandleRequest,
            &port,
            12,
            OnViolation::FailFast,
        )
        .await;

        if machine.state.phase == SlotPhase::Releasing {
            let _ = drive_tokio(
                &mut machine,
                Input::StartReleaseAbortedSlot,
                &port,
                4,
                OnViolation::FailFast,
            )
            .await;
        } else if machine.state.phase == SlotPhase::MarkingAmbiguous {
            let _ = drive_tokio(
                &mut machine,
                Input::StartFinalizeAmbiguousSlot,
                &port,
                4,
                OnViolation::FailFast,
            )
            .await;
        }

        match machine.state.outcome {
            IdemOutcome::ExecutedAndCommitted => {
                if let Some(resp) = machine.state.cached_response {
                    return (resp.status, Json(resp.body)).into_response();
                }
                (
                    StatusCode::INTERNAL_SERVER_ERROR,
                    Json(serde_json::json!({
                        "error": { "code": "idempotency_internal", "message": "committed slot missing response" }
                    })),
                )
                    .into_response()
            }
            IdemOutcome::ReplayedCached => {
                if let Some(resp) = machine.state.cached_response {
                    let mut res = (resp.status, Json(resp.body)).into_response();
                    res.headers_mut()
                        .insert("idempotency-replayed", HeaderValue::from_static("true"));
                    return res;
                }
                (
                    StatusCode::INTERNAL_SERVER_ERROR,
                    Json(serde_json::json!({
                        "error": { "code": "idempotency_internal", "message": "replayed slot missing response" }
                    })),
                )
                    .into_response()
            }
            IdemOutcome::RejectedFingerprintConflict => (
                StatusCode::CONFLICT,
                Json(serde_json::json!({
                    "error": {
                        "code": "idempotency_key_conflict",
                        "message": "Idempotency-Key was previously used with a different request payload"
                    }
                })),
            )
                .into_response(),
            IdemOutcome::RejectedInFlight => {
                let mut res = (
                    StatusCode::CONFLICT,
                    Json(serde_json::json!({
                        "error": {
                            "code": "idempotency_key_in_flight",
                            "message": "A request with this Idempotency-Key is currently in progress; retry shortly"
                        }
                    })),
                )
                    .into_response();
                res.headers_mut()
                    .insert("retry-after", HeaderValue::from_static("1"));
                res
            }
            IdemOutcome::RejectedAmbiguous => (
                StatusCode::CONFLICT,
                Json(serde_json::json!({
                    "error": {
                        "code": "idempotency_key_ambiguous",
                        "message": "Prior request with this Idempotency-Key ended ambiguously; inspect resource state before retrying with a new key"
                    }
                })),
            )
                .into_response(),
            IdemOutcome::AbortedPreEffect | IdemOutcome::FailedAmbiguous => {
                if let Some((status, body)) = port
                    .error_resp
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .take()
                {
                    return (status, Json(body)).into_response();
                }
                (
                    StatusCode::CONFLICT,
                    Json(serde_json::json!({
                        "error": {
                            "code": "idempotency_key_ambiguous",
                            "message": "Idempotent request did not commit cleanly"
                        }
                    })),
                )
                    .into_response()
            }
            IdemOutcome::Pending | IdemOutcome::EvictedExpired => (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(serde_json::json!({
                    "error": { "code": "idempotency_internal", "message": "idempotency state machine did not settle" }
                })),
            )
                .into_response(),
        }
    }

    pub async fn len(&self) -> usize {
        self.inner.read().await.entries.len()
    }

    pub async fn is_empty(&self) -> bool {
        self.inner.read().await.entries.is_empty()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::generated::http_idempotency_v1 as hi;
    use std::sync::atomic::AtomicUsize;

    #[tokio::test]
    async fn http_idempotency_ilvm_blocks_concurrent_toctou_and_seals_ambiguous_fail_closed() {
        // 1. Anti-vacuity: verify generated ILVM invariants reject broken ambiguous/release states
        let mut bad_ambig = HttpIdempotency::<hi::UnitOpaques>::initial();
        bad_ambig.phase = SlotPhase::AmbiguousSealed;
        bad_ambig.ambiguous_recorded = true;
        bad_ambig.response_cached = true;
        assert_eq!(
            hi::check_state_invariants(&bad_ambig).unwrap_err().0,
            "INV_IDEM_AMBIGUOUS_FORBIDS_REPLAY"
        );

        let mut bad_release = HttpIdempotency::<hi::UnitOpaques>::initial();
        bad_release.phase = SlotPhase::Releasing;
        bad_release.lock_held = true;
        bad_release.side_effect_runs = 1;
        assert_eq!(
            hi::check_state_invariants(&bad_release).unwrap_err().0,
            "INV_IDEM_RELEASE_ONLY_BEFORE_EFFECT"
        );

        // 2. Real concurrent TOCTOU race: two identical POSTs hit same key simultaneously
        let store = Arc::new(HttpIdempotencyStore::new());
        let exec_count = Arc::new(AtomicUsize::new(0));
        let entered = Arc::new(tokio::sync::Notify::new());
        let proceed = Arc::new(tokio::sync::Notify::new());

        let s1 = Arc::clone(&store);
        let c1 = Arc::clone(&exec_count);
        let e1 = Arc::clone(&entered);
        let p1 = Arc::clone(&proceed);
        let t1 = tokio::spawn(async move {
            s1.execute_idempotent("ws_1", "POST", "/v1/sessions/s1/events", "k_race", "h_abc", || async move {
                c1.fetch_add(1, Ordering::SeqCst);
                e1.notify_one();
                p1.notified().await;
                IdemSideEffectOutcome::Commit(
                    StatusCode::CREATED,
                    serde_json::json!({ "ok": true, "seq": 1 }),
                )
            })
            .await
        });

        // Wait until request #1 holds the `InFlight` slot inside `execute_side_effect`
        entered.notified().await;

        // Concurrent duplicate request #2 MUST be rejected with 409 `idempotency_key_in_flight` + zero side effect!
        let r2 = store
            .execute_idempotent("ws_1", "POST", "/v1/sessions/s1/events", "k_race", "h_abc", || {
                let c2 = Arc::clone(&exec_count);
                async move {
                    c2.fetch_add(1, Ordering::SeqCst);
                    IdemSideEffectOutcome::Commit(StatusCode::CREATED, serde_json::json!({ "dup": true }))
                }
            })
            .await;
        assert_eq!(r2.status(), StatusCode::CONFLICT);
        assert_eq!(r2.headers().get("retry-after").unwrap(), "1");
        assert_eq!(exec_count.load(Ordering::SeqCst), 1);

        // Release request #1 -> commits cleanly
        proceed.notify_one();
        let r1 = t1.await.unwrap();
        assert_eq!(r1.status(), StatusCode::CREATED);
        assert!(r1.headers().get("idempotency-replayed").is_none());

        // Request #3 (post-commit replay) -> 201 + `idempotency-replayed: true`, side effect STILL 1!
        let r3 = store
            .execute_idempotent("ws_1", "POST", "/v1/sessions/s1/events", "k_race", "h_abc", || {
                let c3 = Arc::clone(&exec_count);
                async move {
                    c3.fetch_add(1, Ordering::SeqCst);
                    IdemSideEffectOutcome::Commit(StatusCode::CREATED, serde_json::json!({ "never": true }))
                }
            })
            .await;
        assert_eq!(r3.status(), StatusCode::CREATED);
        assert_eq!(r3.headers().get("idempotency-replayed").unwrap(), "true");
        assert_eq!(exec_count.load(Ordering::SeqCst), 1);

        // Request #4 (fingerprint mismatch) -> 409 `idempotency_key_conflict`
        let r4 = store
            .execute_idempotent("ws_1", "POST", "/v1/sessions/s1/events", "k_race", "h_OTHER", || async {
                IdemSideEffectOutcome::Commit(StatusCode::CREATED, serde_json::json!({}))
            })
            .await;
        assert_eq!(r4.status(), StatusCode::CONFLICT);

        // 3. Pre-effect rejection releases `InFlight` slot back to `Empty`, allowing retry!
        let pre_err = store
            .execute_idempotent("ws_1", "POST", "/v1/sessions/s1/events", "k_retryable", "h_1", || async {
                IdemSideEffectOutcome::RejectPreEffect(
                    StatusCode::NOT_FOUND,
                    serde_json::json!({ "error": { "code": "not_found" } }),
                )
            })
            .await;
        assert_eq!(pre_err.status(), StatusCode::NOT_FOUND);
        let retry_ok = store
            .execute_idempotent("ws_1", "POST", "/v1/sessions/s1/events", "k_retryable", "h_1", || async {
                IdemSideEffectOutcome::Commit(StatusCode::CREATED, serde_json::json!({ "recovered": true }))
            })
            .await;
        assert_eq!(retry_ok.status(), StatusCode::CREATED);

        // 4. Ambiguous mutation outcome seals `AmbiguousSealed` -> retry NEVER blindly replays!
        let ambig_runs = Arc::new(AtomicUsize::new(0));
        let a1 = Arc::clone(&ambig_runs);
        let r_amb = store
            .execute_idempotent("ws_1", "POST", "/v1/sessions/s1/events", "k_ambig", "h_2", || async move {
                a1.fetch_add(1, Ordering::SeqCst);
                IdemSideEffectOutcome::Ambiguous(
                    StatusCode::SERVICE_UNAVAILABLE,
                    serde_json::json!({ "error": { "code": "storage_timeout" } }),
                )
            })
            .await;
        assert_eq!(r_amb.status(), StatusCode::SERVICE_UNAVAILABLE);
        assert_eq!(ambig_runs.load(Ordering::SeqCst), 1);

        let a2 = Arc::clone(&ambig_runs);
        let r_amb_retry = store
            .execute_idempotent("ws_1", "POST", "/v1/sessions/s1/events", "k_ambig", "h_2", || async move {
                a2.fetch_add(1, Ordering::SeqCst);
                IdemSideEffectOutcome::Commit(StatusCode::CREATED, serde_json::json!({ "bad_replay": true }))
            })
            .await;
        assert_eq!(r_amb_retry.status(), StatusCode::CONFLICT);
        assert_eq!(ambig_runs.load(Ordering::SeqCst), 1, "AmbiguousSealed must forbid blind replay");
    }
}
