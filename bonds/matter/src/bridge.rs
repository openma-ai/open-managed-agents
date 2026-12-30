//! Direct EventLog-decoupled OpenMatter Channel Bridge.
//!
//! Driven directly by the Z3 `PROVED_UNBOUNDED` ILVM `matter_channel_bridge_v1` protocol (`INV-S27`, `INV-L27`):
//! 1. Inbound webhook -> binding -> session ensure -> CAS-retried `user.message` with deterministic
//!    `dedupe_key = "matter:{platform}:{msg_id}"`.
//! 2. Outbound `agent.custom_tool_use` (`matter_reply` / `matter_react`) -> at-most-once
//!    `MatterPlatformClient` delivery (`external_calls <= 1`) -> CAS-retried `user.custom_tool_result`
//!    (either `status="ok"` or fail-closed `status="ambiguous"`), waking Cold Hibernation cleanly.

use std::collections::BTreeSet;
use std::sync::{Arc, Mutex};

use async_trait::async_trait;
use openma_core::protocol::SessionRecord;
use openma_storage::{NewEventInput, StorageError, StoragePort, ThreadKey};
use serde::{Deserialize, Serialize};
use thiserror::Error;

use crate::contract::{InboundMatterMessage, MatterChannelBinding, OutboundDeliveryResult};
use crate::generated::matter_channel_bridge_v1::{
    AppendStatus, BridgeOutcome, BridgePhase, Effect, EffectOutcome, Input, Machine,
    MatterChannelBridge as FsmState, OnViolation, OpaqueTypes,
};
use crate::generated::matter_channel_bridge_v1_tokio::{
    MatterChannelBridgeAsyncPort, drive_tokio,
};
use crate::store::{MatterChannelStore, MatterStoreError};

#[derive(Debug, Error)]
pub enum MatterBridgeError {
    #[error("matter store error: {0}")]
    Store(#[from] MatterStoreError),
    #[error("kernel storage error: {0}")]
    Storage(#[from] StorageError),
    #[error("platform client error: {0}")]
    Platform(String),
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub enum InboundOutcome {
    Appended {
        binding: MatterChannelBinding,
        thread_seq: u64,
        event_id: String,
    },
    Deduplicated {
        binding: MatterChannelBinding,
        dedupe_key: String,
    },
}

/// Narrow outbound platform adapter implemented per external IM/forge (Feishu, Slack, GitHub, etc.).
#[async_trait]
pub trait MatterPlatformClient: Send + Sync {
    async fn post_reply(
        &self,
        platform: &str,
        external_thread_id: &str,
        text: &str,
    ) -> Result<String, String>;

    async fn add_reaction(
        &self,
        platform: &str,
        external_thread_id: &str,
        message_id: &str,
        emoji: &str,
    ) -> Result<String, String>;
}

#[derive(Debug, Clone, Default)]
struct MatterBridgeOpaques;

impl OpaqueTypes for MatterBridgeOpaques {
    type ChannelBinding = MatterChannelBinding;
    type ExternalReceipt = String;
}

pub struct MatterChannelBridge<
    S: StoragePort + ?Sized,
    M: MatterChannelStore + ?Sized,
    C: MatterPlatformClient + ?Sized,
> {
    kernel_store: Arc<S>,
    matter_store: Arc<M>,
    client: Arc<C>,
}

impl<
    S: StoragePort + ?Sized,
    M: MatterChannelStore + ?Sized,
    C: MatterPlatformClient + ?Sized,
> MatterChannelBridge<S, M, C>
{
    pub fn new(kernel_store: Arc<S>, matter_store: Arc<M>, client: Arc<C>) -> Self {
        Self {
            kernel_store,
            matter_store,
            client,
        }
    }

    /// Idempotently maps an external channel message to a CMA session thread and appends
    /// `user.message` with `dedupe_key = "matter:{platform}:{external_msg_id}"`, driven by
    /// ILVM `matter_channel_bridge_v1` with CAS conflict retries.
    pub async fn ingest_inbound_message(
        &self,
        msg: &InboundMatterMessage,
    ) -> Result<InboundOutcome, MatterBridgeError> {
        struct InboundPort<'a, S: StoragePort + ?Sized, M: MatterChannelStore + ?Sized> {
            kernel_store: &'a S,
            matter_store: &'a M,
            msg: &'a InboundMatterMessage,
            dedupe_key: String,
            event_id: String,
            appended_seq: Mutex<u64>,
            last_error: Mutex<Option<MatterBridgeError>>,
        }

        impl<'a, S: StoragePort + ?Sized, M: MatterChannelStore + ?Sized>
            MatterChannelBridgeAsyncPort<MatterBridgeOpaques> for InboundPort<'a, S, M>
        {
            async fn execute<'b>(
                &'b self,
                effect: Effect<MatterBridgeOpaques>,
                _state: &'b FsmState<MatterBridgeOpaques>,
            ) -> EffectOutcome<MatterBridgeOpaques> {
                match effect {
                    Effect::ResolveChannelBinding => {
                        let deterministic_session_id = format!(
                            "sess_matter_{}_{}",
                            sanitize_id(&self.msg.platform),
                            sanitize_id(&self.msg.external_thread_id)
                        );
                        match self
                            .matter_store
                            .get_or_create_binding(MatterChannelBinding {
                                workspace_id: self.msg.workspace_id.clone(),
                                platform: self.msg.platform.clone(),
                                external_thread_id: self.msg.external_thread_id.clone(),
                                session_id: deterministic_session_id,
                                thread_id: "main".to_string(),
                                agent_id: self.msg.default_agent_id.clone(),
                                metadata_json: "{}".to_string(),
                                created_at_ms: self.msg.received_at_ms,
                                updated_at_ms: self.msg.received_at_ms,
                            })
                            .await
                        {
                            Ok(b) => EffectOutcome::ResolveChannelBindingOk(b),
                            Err(e) => {
                                *self.last_error.lock().unwrap_or_else(|x| x.into_inner()) =
                                    Some(e.into());
                                EffectOutcome::Rejected
                            }
                        }
                    }
                    Effect::EnsureKernelSession { b } => {
                        match self
                            .kernel_store
                            .get_session(&b.workspace_id, &b.session_id)
                            .await
                        {
                            Ok(Some(_)) => {}
                            Ok(None) => {
                                match self
                                    .kernel_store
                                    .create_session(SessionRecord {
                                        workspace_id: b.workspace_id.clone(),
                                        session_id: b.session_id.clone(),
                                        agent_id: b.agent_id.clone(),
                                        agent_version: 1,
                                        config: serde_json::json!({
                                            "title": format!("{}:{}", b.platform, b.external_thread_id),
                                            "channel": b.platform,
                                        }),
                                        status: "active".to_string(),
                                        created_at_ms: self.msg.received_at_ms,
                                        updated_at_ms: self.msg.received_at_ms,
                                    })
                                    .await
                                {
                                    Ok(_) | Err(StorageError::Duplicate(_)) => {}
                                    Err(e) => {
                                        *self.last_error.lock().unwrap_or_else(|x| x.into_inner()) =
                                            Some(e.into());
                                        return EffectOutcome::Rejected;
                                    }
                                }
                            }
                            Err(e) => {
                                *self.last_error.lock().unwrap_or_else(|x| x.into_inner()) =
                                    Some(e.into());
                                return EffectOutcome::Rejected;
                            }
                        }
                        let key = ThreadKey::new(&b.workspace_id, &b.session_id, &b.thread_id);
                        match self
                            .kernel_store
                            .ensure_thread(&key, self.msg.received_at_ms)
                            .await
                        {
                            Ok(_) => EffectOutcome::EnsureKernelSessionOk(true),
                            Err(e) => {
                                *self.last_error.lock().unwrap_or_else(|x| x.into_inner()) =
                                    Some(e.into());
                                EffectOutcome::Rejected
                            }
                        }
                    }
                    Effect::AppendInboundEvent { b } => {
                        let key = ThreadKey::new(&b.workspace_id, &b.session_id, &b.thread_id);
                        let ev = NewEventInput {
                            event_id: self.event_id.clone(),
                            event_type: "user.message".to_string(),
                            dedupe_key: Some(self.dedupe_key.clone()),
                            payload: serde_json::json!({
                                "text": self.msg.text,
                                "channel": {
                                    "platform": self.msg.platform,
                                    "external_thread_id": self.msg.external_thread_id,
                                    "external_msg_id": self.msg.external_msg_id,
                                    "sender_id": self.msg.sender_id,
                                }
                            }),
                            is_user_input: true,
                            created_at_ms: self.msg.received_at_ms,
                        };
                        for _ in 0..4 {
                            let head = match self.kernel_store.read_head(&key).await {
                                Ok(h) => h,
                                Err(e) => {
                                    *self.last_error.lock().unwrap_or_else(|x| x.into_inner()) =
                                        Some(e.into());
                                    return EffectOutcome::Rejected;
                                }
                            };
                            match self
                                .kernel_store
                                .append_user_events(
                                    &key,
                                    head.applied_seq,
                                    std::slice::from_ref(&ev),
                                    self.msg.received_at_ms,
                                )
                                .await
                            {
                                Ok((_, appended)) => {
                                    let seq = appended
                                        .first()
                                        .map_or(head.applied_seq + 1, |e| e.thread_seq);
                                    *self.appended_seq.lock().unwrap_or_else(|x| x.into_inner()) =
                                        seq;
                                    return EffectOutcome::AppendInboundEventOk(
                                        AppendStatus::Appended,
                                    );
                                }
                                Err(StorageError::Duplicate(_)) => {
                                    return EffectOutcome::AppendInboundEventOk(
                                        AppendStatus::Deduplicated,
                                    );
                                }
                                Err(StorageError::CasConflict { .. }) => continue,
                                Err(e) => {
                                    *self.last_error.lock().unwrap_or_else(|x| x.into_inner()) =
                                        Some(e.into());
                                    return EffectOutcome::Ambiguous;
                                }
                            }
                        }
                        *self.last_error.lock().unwrap_or_else(|x| x.into_inner()) =
                            Some(MatterBridgeError::Storage(StorageError::CasConflict {
                                entity: "session_threads",
                                detail: "inbound matter append exhausted CAS retries".to_string(),
                            }));
                        EffectOutcome::Rejected
                    }
                    _ => EffectOutcome::Rejected,
                }
            }
        }

        let dedupe_key = format!("matter:{}:{}", msg.platform, msg.external_msg_id);
        let event_id = format!(
            "ev_matter_{}_{}",
            sanitize_id(&msg.platform),
            sanitize_id(&msg.external_msg_id)
        );
        let port = InboundPort {
            kernel_store: self.kernel_store.as_ref(),
            matter_store: self.matter_store.as_ref(),
            msg,
            dedupe_key: dedupe_key.clone(),
            event_id: event_id.clone(),
            appended_seq: Mutex::new(0),
            last_error: Mutex::new(None),
        };

        let mut fsm = Machine::<MatterBridgeOpaques>::with_opaques();
        let _ = drive_tokio(
            &mut fsm,
            Input::StartIngestInbound,
            &port,
            12,
            OnViolation::FailFast,
        )
        .await;

        match fsm.state.outcome {
            BridgeOutcome::InboundAppended => {
                let binding = fsm.state.binding.ok_or_else(|| {
                    MatterBridgeError::Platform("missing binding on InboundAppended".to_string())
                })?;
                let thread_seq = *port.appended_seq.lock().unwrap_or_else(|x| x.into_inner());
                Ok(InboundOutcome::Appended {
                    binding,
                    thread_seq,
                    event_id,
                })
            }
            BridgeOutcome::InboundDeduplicated => {
                let binding = fsm.state.binding.ok_or_else(|| {
                    MatterBridgeError::Platform(
                        "missing binding on InboundDeduplicated".to_string(),
                    )
                })?;
                Ok(InboundOutcome::Deduplicated {
                    binding,
                    dedupe_key,
                })
            }
            _ => Err(port
                .last_error
                .lock()
                .unwrap_or_else(|x| x.into_inner())
                .take()
                .unwrap_or_else(|| {
                    MatterBridgeError::Platform(format!(
                        "inbound bridge did not settle ({:?})",
                        fsm.state.phase
                    ))
                })),
        }
    }

    /// Scans `session_events` on `key` for unhandled `agent.custom_tool_use` calls targeting
    /// `matter_reply` or `matter_react`, executes each at most once (`INV-S27`) through
    /// `MatterPlatformClient` under ILVM `matter_channel_bridge_v1`, and commits a durable
    /// `user.custom_tool_result` (`status="ok"` or fail-closed `status="ambiguous"`), waking
    /// Cold Hibernation cleanly without ever spamming duplicate IM messages.
    pub async fn dispatch_outbound_custom_tools(
        &self,
        key: &ThreadKey,
        now_ms: i64,
    ) -> Result<Vec<OutboundDeliveryResult>, MatterBridgeError> {
        let Some(binding) = self
            .matter_store
            .find_by_session_thread(&key.workspace_id, &key.session_id, &key.thread_id)
            .await?
        else {
            return Ok(Vec::new());
        };

        let events = self.kernel_store.list_thread_events(key, 0).await?;
        let mut settled_calls: BTreeSet<String> = BTreeSet::new();
        for ev in &events {
            if ev.event_type == "user.custom_tool_result"
                && let Some(cid) = ev.payload.get("call_id").and_then(|v| v.as_str())
            {
                settled_calls.insert(cid.to_string());
            }
        }

        struct OutboundPort<'a, S: StoragePort + ?Sized, C: MatterPlatformClient + ?Sized> {
            kernel_store: &'a S,
            client: &'a C,
            key: &'a ThreadKey,
            binding: &'a MatterChannelBinding,
            call_id: String,
            tool_name: String,
            args: serde_json::Value,
            now_ms: i64,
            platform_err: Mutex<Option<String>>,
            storage_err: Mutex<Option<StorageError>>,
        }

        impl<'a, S: StoragePort + ?Sized, C: MatterPlatformClient + ?Sized> OutboundPort<'a, S, C> {
            async fn append_receipt_with_cas_retry(&self, result_ev: NewEventInput) -> bool {
                for _ in 0..4 {
                    let head = match self.kernel_store.read_head(self.key).await {
                        Ok(h) => h,
                        Err(e) => {
                            *self.storage_err.lock().unwrap_or_else(|x| x.into_inner()) = Some(e);
                            return false;
                        }
                    };
                    match self
                        .kernel_store
                        .append_user_events(
                            self.key,
                            head.applied_seq,
                            std::slice::from_ref(&result_ev),
                            self.now_ms,
                        )
                        .await
                    {
                        Ok(_) | Err(StorageError::Duplicate(_)) => return true,
                        Err(StorageError::CasConflict { .. }) => continue,
                        Err(e) => {
                            *self.storage_err.lock().unwrap_or_else(|x| x.into_inner()) = Some(e);
                            return false;
                        }
                    }
                }
                false
            }
        }

        impl<'a, S: StoragePort + ?Sized, C: MatterPlatformClient + ?Sized>
            MatterChannelBridgeAsyncPort<MatterBridgeOpaques> for OutboundPort<'a, S, C>
        {
            async fn execute<'b>(
                &'b self,
                effect: Effect<MatterBridgeOpaques>,
                _state: &'b FsmState<MatterBridgeOpaques>,
            ) -> EffectOutcome<MatterBridgeOpaques> {
                match effect {
                    Effect::PostExternalMessage => {
                        let res = match self.tool_name.as_str() {
                            "matter_reply" => {
                                let text = self
                                    .args
                                    .get("text")
                                    .and_then(|v| v.as_str())
                                    .unwrap_or_default();
                                self.client
                                    .post_reply(
                                        &self.binding.platform,
                                        &self.binding.external_thread_id,
                                        text,
                                    )
                                    .await
                            }
                            "matter_react" => {
                                let message_id = self
                                    .args
                                    .get("message_id")
                                    .and_then(|v| v.as_str())
                                    .unwrap_or_default();
                                let emoji = self
                                    .args
                                    .get("emoji")
                                    .and_then(|v| v.as_str())
                                    .unwrap_or("thumbsup");
                                self.client
                                    .add_reaction(
                                        &self.binding.platform,
                                        &self.binding.external_thread_id,
                                        message_id,
                                        emoji,
                                    )
                                    .await
                            }
                            other => Err(format!("unsupported matter tool `{other}`")),
                        };
                        match res {
                            Ok(ext_id) => EffectOutcome::PostExternalMessageOk(ext_id),
                            Err(err) => {
                                *self.platform_err.lock().unwrap_or_else(|x| x.into_inner()) =
                                    Some(err);
                                EffectOutcome::Ambiguous
                            }
                        }
                    }
                    Effect::AppendOutboundOkReceipt { ext } => {
                        let ext_msg_id = ext.unwrap_or_default();
                        let result_ev = NewEventInput {
                            event_id: format!(
                                "ev_matter_res_{}_{}",
                                sanitize_id(&self.call_id),
                                self.now_ms
                            ),
                            event_type: "user.custom_tool_result".to_string(),
                            dedupe_key: Some(format!("matter_out:{}", self.call_id)),
                            payload: serde_json::json!({
                                "call_id": self.call_id,
                                "tool_name": self.tool_name,
                                "status": "ok",
                                "output": {
                                    "platform": self.binding.platform,
                                    "external_thread_id": self.binding.external_thread_id,
                                    "external_msg_id": ext_msg_id,
                                }
                            }),
                            is_user_input: false,
                            created_at_ms: self.now_ms,
                        };
                        if self.append_receipt_with_cas_retry(result_ev).await {
                            EffectOutcome::AppendOutboundOkReceiptOk(true)
                        } else {
                            EffectOutcome::Ambiguous
                        }
                    }
                    Effect::AppendOutboundAmbiguousReceipt => {
                        let reason = self
                            .platform_err
                            .lock()
                            .unwrap_or_else(|x| x.into_inner())
                            .clone()
                            .unwrap_or_else(|| "external channel delivery ambiguous".to_string());
                        let result_ev = NewEventInput {
                            event_id: format!(
                                "ev_matter_amb_{}_{}",
                                sanitize_id(&self.call_id),
                                self.now_ms
                            ),
                            event_type: "user.custom_tool_result".to_string(),
                            dedupe_key: Some(format!("matter_out:{}", self.call_id)),
                            payload: serde_json::json!({
                                "call_id": self.call_id,
                                "tool_name": self.tool_name,
                                "status": "ambiguous",
                                "reason": reason,
                                "platform": self.binding.platform,
                                "external_thread_id": self.binding.external_thread_id,
                            }),
                            is_user_input: false,
                            created_at_ms: self.now_ms,
                        };
                        if self.append_receipt_with_cas_retry(result_ev).await {
                            EffectOutcome::AppendOutboundAmbiguousReceiptOk(true)
                        } else {
                            EffectOutcome::Ambiguous
                        }
                    }
                    _ => EffectOutcome::Rejected,
                }
            }
        }

        let mut deliveries = Vec::new();
        for ev in &events {
            if ev.event_type != "agent.custom_tool_use" {
                continue;
            }
            let Some(tool_name) = ev
                .payload
                .get("tool_name")
                .or_else(|| ev.payload.get("name"))
                .and_then(|v| v.as_str())
            else {
                continue;
            };
            if tool_name != "matter_reply" && tool_name != "matter_react" {
                continue;
            }
            let call_id = ev
                .payload
                .get("call_id")
                .and_then(|v| v.as_str())
                .unwrap_or(&ev.event_id)
                .to_string();
            if settled_calls.contains(&call_id) {
                continue;
            }

            let args = ev
                .payload
                .get("arguments")
                .or_else(|| ev.payload.get("input"))
                .cloned()
                .unwrap_or_else(|| serde_json::json!({}));

            let port = OutboundPort {
                kernel_store: self.kernel_store.as_ref(),
                client: self.client.as_ref(),
                key,
                binding: &binding,
                call_id: call_id.clone(),
                tool_name: tool_name.to_string(),
                args,
                now_ms,
                platform_err: Mutex::new(None),
                storage_err: Mutex::new(None),
            };

            let mut fsm = Machine::<MatterBridgeOpaques>::with_opaques();
            let _ = drive_tokio(
                &mut fsm,
                Input::StartDispatchOutbound,
                &port,
                12,
                OnViolation::FailFast,
            )
            .await;

            // Receipt-only retry without ever re-invoking `post_external_message` (`INV-S27`).
            if fsm.state.phase == BridgePhase::ReceiptNeedsRetry {
                let _ = drive_tokio(
                    &mut fsm,
                    Input::StartRetryOkReceipt,
                    &port,
                    6,
                    OnViolation::FailFast,
                )
                .await;
            }

            // Fail-closed ambiguous receipt write waking Cold Hibernation (`INV-S27`).
            if fsm.state.phase == BridgePhase::WritingAmbiguousReceipt {
                let _ = drive_tokio(
                    &mut fsm,
                    Input::StartRecordAmbiguousReceipt,
                    &port,
                    6,
                    OnViolation::FailFast,
                )
                .await;
            }

            match fsm.state.outcome {
                BridgeOutcome::OutboundDelivered => {
                    settled_calls.insert(call_id.clone());
                    deliveries.push(OutboundDeliveryResult {
                        call_id,
                        tool_name: tool_name.to_string(),
                        external_msg_id: fsm.state.external_receipt.unwrap_or_default(),
                    });
                }
                BridgeOutcome::OutboundRecordedAmbiguous => {
                    // Fail-closed `status="ambiguous"` receipt committed & woke Cold Hibernation;
                    // mark settled locally so this call is NEVER blindly re-posted!
                    settled_calls.insert(call_id);
                }
                _ => {
                    if let Some(se) = port
                        .storage_err
                        .lock()
                        .unwrap_or_else(|x| x.into_inner())
                        .take()
                    {
                        return Err(se.into());
                    }
                    let msg = port
                        .platform_err
                        .lock()
                        .unwrap_or_else(|x| x.into_inner())
                        .take()
                        .unwrap_or_else(|| {
                            format!("outbound matter bridge unsettled ({:?})", fsm.state.phase)
                        });
                    return Err(MatterBridgeError::Platform(msg));
                }
            }
        }
        Ok(deliveries)
    }
}

fn sanitize_id(raw: &str) -> String {
    raw.chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '_' })
        .collect()
}
