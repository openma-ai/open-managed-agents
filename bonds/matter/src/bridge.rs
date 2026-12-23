//! Direct EventLog-decoupled OpenMatter Channel Bridge.
//!
//! Replaces v1's 5-hop MCP bridge with two direct EventLog operations:
//! 1. Inbound webhook -> `user.message` with deterministic `dedupe_key = "matter:{platform}:{msg_id}"`.
//! 2. Outbound `agent.custom_tool_use` (`matter_reply` / `matter_react`) -> narrow
//!    `MatterPlatformClient` -> `user.custom_tool_result` (which atomically wakes Cold Hibernation!).

use std::collections::BTreeSet;
use std::sync::Arc;

use async_trait::async_trait;
use openma_core::protocol::SessionRecord;
use openma_storage::{NewEventInput, StorageError, StoragePort, ThreadKey};
use serde::{Deserialize, Serialize};
use thiserror::Error;

use crate::contract::{InboundMatterMessage, MatterChannelBinding, OutboundDeliveryResult};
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

pub struct MatterChannelBridge<S: StoragePort + ?Sized, M: MatterChannelStore + ?Sized, C: MatterPlatformClient + ?Sized> {
    kernel_store: Arc<S>,
    matter_store: Arc<M>,
    client: Arc<C>,
}

impl<S: StoragePort + ?Sized, M: MatterChannelStore + ?Sized, C: MatterPlatformClient + ?Sized>
    MatterChannelBridge<S, M, C>
{
    pub fn new(kernel_store: Arc<S>, matter_store: Arc<M>, client: Arc<C>) -> Self {
        Self {
            kernel_store,
            matter_store,
            client,
        }
    }

    /// Idempotently maps an external channel message to a CMA session thread and appends
    /// `user.message` with `dedupe_key = "matter:{platform}:{external_msg_id}"`.
    pub async fn ingest_inbound_message(
        &self,
        msg: &InboundMatterMessage,
    ) -> Result<InboundOutcome, MatterBridgeError> {
        let deterministic_session_id = format!(
            "sess_matter_{}_{}",
            sanitize_id(&msg.platform),
            sanitize_id(&msg.external_thread_id)
        );
        let binding = self
            .matter_store
            .get_or_create_binding(MatterChannelBinding {
                workspace_id: msg.workspace_id.clone(),
                platform: msg.platform.clone(),
                external_thread_id: msg.external_thread_id.clone(),
                session_id: deterministic_session_id,
                thread_id: "main".to_string(),
                agent_id: msg.default_agent_id.clone(),
                metadata_json: "{}".to_string(),
                created_at_ms: msg.received_at_ms,
                updated_at_ms: msg.received_at_ms,
            })
            .await?;

        // Ensure CMA session record and thread head exist idempotently.
        if self
            .kernel_store
            .get_session(&binding.workspace_id, &binding.session_id)
            .await?
            .is_none()
        {
            match self
                .kernel_store
                .create_session(SessionRecord {
                    workspace_id: binding.workspace_id.clone(),
                    session_id: binding.session_id.clone(),
                    agent_id: binding.agent_id.clone(),
                    agent_version: 1,
                    config: serde_json::json!({
                        "title": format!("{}:{}", binding.platform, binding.external_thread_id),
                        "channel": binding.platform,
                    }),
                    status: "active".to_string(),
                    created_at_ms: msg.received_at_ms,
                    updated_at_ms: msg.received_at_ms,
                })
                .await
            {
                Ok(_) | Err(StorageError::Duplicate(_)) => {}
                Err(e) => return Err(e.into()),
            }
        }

        let key = ThreadKey::new(&binding.workspace_id, &binding.session_id, &binding.thread_id);
        let head = self
            .kernel_store
            .ensure_thread(&key, msg.received_at_ms)
            .await?;

        let dedupe_key = format!("matter:{}:{}", msg.platform, msg.external_msg_id);
        let event_id = format!(
            "ev_matter_{}_{}",
            sanitize_id(&msg.platform),
            sanitize_id(&msg.external_msg_id)
        );
        let ev = NewEventInput {
            event_id: event_id.clone(),
            event_type: "user.message".to_string(),
            dedupe_key: Some(dedupe_key.clone()),
            payload: serde_json::json!({
                "text": msg.text,
                "channel": {
                    "platform": msg.platform,
                    "external_thread_id": msg.external_thread_id,
                    "external_msg_id": msg.external_msg_id,
                    "sender_id": msg.sender_id,
                }
            }),
            is_user_input: true,
            created_at_ms: msg.received_at_ms,
        };

        match self
            .kernel_store
            .append_user_events(&key, head.applied_seq, &[ev], msg.received_at_ms)
            .await
        {
            Ok((_, appended)) => Ok(InboundOutcome::Appended {
                binding,
                thread_seq: appended.first().map_or(head.applied_seq + 1, |e| e.thread_seq),
                event_id,
            }),
            Err(StorageError::Duplicate(_)) => Ok(InboundOutcome::Deduplicated {
                binding,
                dedupe_key,
            }),
            Err(e) => Err(e.into()),
        }
    }

    /// Scans `session_events` on `key` for unhandled `agent.custom_tool_use` calls targeting
    /// `matter_reply` or `matter_react`, executes them through `MatterPlatformClient`, and
    /// appends `user.custom_tool_result` (which atomically wakes Cold Hibernation!).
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
            if ev.event_type == "user.custom_tool_result" {
                if let Some(cid) = ev.payload.get("call_id").and_then(|v| v.as_str()) {
                    settled_calls.insert(cid.to_string());
                }
            }
        }

        let mut deliveries = Vec::new();
        for ev in &events {
            if ev.event_type != "agent.custom_tool_use" {
                continue;
            }
            let Some(tool_name) = ev.payload.get("tool_name").and_then(|v| v.as_str()) else {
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
                .cloned()
                .unwrap_or_else(|| serde_json::json!({}));

            let ext_msg_id = match tool_name {
                "matter_reply" => {
                    let text = args
                        .get("text")
                        .and_then(|v| v.as_str())
                        .unwrap_or_default();
                    self.client
                        .post_reply(&binding.platform, &binding.external_thread_id, text)
                        .await
                        .map_err(MatterBridgeError::Platform)?
                }
                "matter_react" => {
                    let message_id = args
                        .get("message_id")
                        .and_then(|v| v.as_str())
                        .unwrap_or_default();
                    let emoji = args
                        .get("emoji")
                        .and_then(|v| v.as_str())
                        .unwrap_or("thumbsup");
                    self.client
                        .add_reaction(
                            &binding.platform,
                            &binding.external_thread_id,
                            message_id,
                            emoji,
                        )
                        .await
                        .map_err(MatterBridgeError::Platform)?
                }
                _ => continue,
            };

            let head = self.kernel_store.read_head(key).await?;
            let result_ev = NewEventInput {
                event_id: format!("ev_matter_res_{}_{}", sanitize_id(&call_id), now_ms),
                event_type: "user.custom_tool_result".to_string(),
                dedupe_key: Some(format!("matter_out:{call_id}")),
                payload: serde_json::json!({
                    "call_id": call_id,
                    "tool_name": tool_name,
                    "status": "ok",
                    "output": {
                        "platform": binding.platform,
                        "external_thread_id": binding.external_thread_id,
                        "external_msg_id": ext_msg_id,
                    }
                }),
                is_user_input: false,
                created_at_ms: now_ms,
            };
            match self
                .kernel_store
                .append_user_events(key, head.applied_seq, &[result_ev], now_ms)
                .await
            {
                Ok(_) | Err(StorageError::Duplicate(_)) => {
                    settled_calls.insert(call_id.clone());
                    deliveries.push(OutboundDeliveryResult {
                        call_id,
                        tool_name: tool_name.to_string(),
                        external_msg_id: ext_msg_id,
                    });
                }
                Err(e) => return Err(e.into()),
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
