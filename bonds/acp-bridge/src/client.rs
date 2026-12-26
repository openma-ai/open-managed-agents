//! Pooled HTTP + SSE client speaking the uniform OpenMA v2 control-plane API
//! (`openma-host`, Cloudflare Workers, and Vercel Serverless).

use std::time::Duration;

use futures_util::StreamExt;
use openma_core::protocol::{
    AgentRecord, SessionEventRecord, SessionRecord, SessionThreadHead,
};
use serde::Deserialize;
use serde_json::{Value, json};
use tokio::sync::mpsc;

#[derive(Debug, thiserror::Error)]
pub enum ClientError {
    #[error("http transport error: {0}")]
    Transport(#[from] reqwest::Error),
    #[error("server returned HTTP {status}: {body}")]
    HttpStatus { status: u16, body: String },
    #[error("invalid response json: {0}")]
    Json(#[from] serde_json::Error),
}

#[derive(Debug, Clone, Deserialize)]
pub struct EventsPage {
    #[serde(default)]
    pub data: Vec<SessionEventRecord>,
    #[serde(default)]
    pub has_more: bool,
    #[serde(default)]
    pub cursor: Option<String>,
    #[serde(default)]
    pub next_page: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct AppendEventsOut {
    pub head: SessionThreadHead,
    #[serde(default)]
    pub events: Vec<SessionEventRecord>,
}

#[derive(Debug, Clone, Default, Deserialize)]
pub struct UsageTotals {
    #[serde(default)]
    pub events_count: u64,
    #[serde(default)]
    pub input_tokens: u64,
    #[serde(default)]
    pub output_tokens: u64,
    #[serde(default)]
    pub cost_picodollars: u64,
}

#[derive(Debug, Clone)]
pub enum SseWireItem {
    /// Committed canonical EventLog record (`session_events`).
    Canonical(SessionEventRecord),
    /// Best-effort ephemeral CMA preview frame (`event_start` / `event_delta`), never persisted.
    Ephemeral(Value),
}
#[derive(Debug, Clone, Default)]
pub struct HealthCapabilities {
    pub version: Option<String>,
    pub default_provider: Option<String>,
    pub default_model: Option<String>,
    pub llm_providers: Vec<String>,
}

#[derive(Clone)]
pub struct OpenMaHttpClient {
    base_url: String,
    api_key: String,
    http: reqwest::Client,
}

impl OpenMaHttpClient {
    pub fn new(base_url: impl Into<String>, api_key: impl Into<String>) -> Self {
        let http = reqwest::Client::builder()
            .pool_max_idle_per_host(8)
            .pool_idle_timeout(Duration::from_secs(90))
            .tcp_keepalive(Duration::from_secs(30))
            .connect_timeout(Duration::from_secs(10))
            .build()
            .unwrap_or_else(|_| reqwest::Client::new());
        Self {
            base_url: base_url.into().trim_end_matches('/').to_string(),
            api_key: api_key.into(),
            http,
        }
    }

    pub fn base_url(&self) -> &str {
        &self.base_url
    }

    pub fn with_api_key(&self, api_key: impl Into<String>) -> Self {
        Self {
            base_url: self.base_url.clone(),
            api_key: api_key.into(),
            http: self.http.clone(),
        }
    }

    fn url(&self, path: &str) -> String {
        format!("{}{}", self.base_url, path)
    }

    async fn decode_json<T: serde::de::DeserializeOwned>(
        resp: reqwest::Response,
    ) -> Result<T, ClientError> {
        let status = resp.status();
        let text = resp.text().await?;
        if !status.is_success() {
            return Err(ClientError::HttpStatus {
                status: status.as_u16(),
                body: text,
            });
        }
        Ok(serde_json::from_str(&text)?)
    }

    pub async fn healthz(&self) -> Result<HealthCapabilities, ClientError> {
        let resp = self
            .http
            .get(self.url("/healthz"))
            .timeout(Duration::from_secs(10))
            .send()
            .await?;
        let val: Value = Self::decode_json(resp).await?;
        let version = val
            .get("version")
            .and_then(Value::as_str)
            .map(str::to_string);
        let default_provider = val
            .pointer("/capabilities/default_llm/provider")
            .and_then(Value::as_str)
            .map(str::to_string);
        let default_model = val
            .pointer("/capabilities/default_llm/model")
            .and_then(Value::as_str)
            .map(str::to_string);
        let llm_providers = val
            .pointer("/capabilities/llm")
            .and_then(Value::as_array)
            .map(|arr| {
                arr.iter()
                    .filter_map(Value::as_str)
                    .map(str::to_string)
                    .collect()
            })
            .unwrap_or_default();
        Ok(HealthCapabilities {
            version,
            default_provider,
            default_model,
            llm_providers,
        })
    }

    pub async fn list_agents(&self) -> Result<Vec<AgentRecord>, ClientError> {
        #[derive(Deserialize)]
        struct Resp {
            #[serde(default)]
            data: Vec<AgentRecord>,
        }
        let resp = self
            .http
            .get(self.url("/v1/agents"))
            .header("x-api-key", &self.api_key)
            .timeout(Duration::from_secs(20))
            .send()
            .await?;
        Ok(Self::decode_json::<Resp>(resp).await?.data)
    }

    pub async fn create_agent(
        &self,
        name: &str,
        provider: Option<&str>,
        model: Option<&str>,
    ) -> Result<AgentRecord, ClientError> {
        let mut body = serde_json::Map::new();
        body.insert("name".to_string(), json!(name));
        body.insert("harness".to_string(), json!("default"));
        if let Some(p) = provider.filter(|s| !s.trim().is_empty()) {
            body.insert("provider".to_string(), json!(p));
        }
        if let Some(m) = model.filter(|s| !s.trim().is_empty()) {
            body.insert("model".to_string(), json!(m));
        }
        let resp = self
            .http
            .post(self.url("/v1/agents"))
            .header("x-api-key", &self.api_key)
            .json(&Value::Object(body))
            .timeout(Duration::from_secs(20))
            .send()
            .await?;
        Self::decode_json(resp).await
    }

    pub async fn list_sessions(&self) -> Result<Vec<SessionRecord>, ClientError> {
        #[derive(Deserialize)]
        struct Resp {
            #[serde(default)]
            data: Vec<SessionRecord>,
        }
        let resp = self
            .http
            .get(self.url("/v1/sessions"))
            .header("x-api-key", &self.api_key)
            .timeout(Duration::from_secs(20))
            .send()
            .await?;
        Ok(Self::decode_json::<Resp>(resp).await?.data)
    }

    pub async fn get_session(&self, session_id: &str) -> Result<SessionRecord, ClientError> {
        let resp = self
            .http
            .get(self.url(&format!("/v1/sessions/{session_id}")))
            .header("x-api-key", &self.api_key)
            .timeout(Duration::from_secs(20))
            .send()
            .await?;
        Self::decode_json(resp).await
    }

    pub async fn create_session(
        &self,
        agent_id: &str,
        config: Value,
    ) -> Result<SessionRecord, ClientError> {
        let resp = self
            .http
            .post(self.url("/v1/sessions"))
            .header("x-api-key", &self.api_key)
            .json(&json!({
                "agent_id": agent_id,
                "config": config,
            }))
            .timeout(Duration::from_secs(20))
            .send()
            .await?;
        Self::decode_json(resp).await
    }

    pub async fn append_events(
        &self,
        session_id: &str,
        thread_id: &str,
        events: Vec<Value>,
        idempotency_key: Option<&str>,
    ) -> Result<AppendEventsOut, ClientError> {
        let mut req = self
            .http
            .post(self.url(&format!("/v1/sessions/{session_id}/events")))
            .header("x-api-key", &self.api_key)
            .json(&json!({
                "thread_id": thread_id,
                "events": events,
            }))
            .timeout(Duration::from_secs(30));
        if let Some(ik) = idempotency_key {
            req = req.header("idempotency-key", ik);
        }
        let resp = req.send().await?;
        Self::decode_json(resp).await
    }

    pub async fn list_events_page(
        &self,
        session_id: &str,
        page: Option<&str>,
        limit: usize,
    ) -> Result<EventsPage, ClientError> {
        let mut url = format!(
            "{}/v1/sessions/{session_id}/events?limit={limit}",
            self.base_url
        );
        if let Some(p) = page.filter(|s| !s.is_empty()) {
            url.push_str("&page=");
            url.push_str(p);
        }
        let resp = self
            .http
            .get(&url)
            .header("x-api-key", &self.api_key)
            .timeout(Duration::from_secs(20))
            .send()
            .await?;
        Self::decode_json(resp).await
    }

    pub async fn read_thread_head(
        &self,
        session_id: &str,
        thread_id: &str,
    ) -> Result<SessionThreadHead, ClientError> {
        let resp = self
            .http
            .get(self.url(&format!("/v1/sessions/{session_id}/threads/{thread_id}")))
            .header("x-api-key", &self.api_key)
            .timeout(Duration::from_secs(15))
            .send()
            .await?;
        Self::decode_json(resp).await
    }

    pub async fn get_session_usage(&self, session_id: &str) -> Result<UsageTotals, ClientError> {
        #[derive(Deserialize)]
        struct Resp {
            #[serde(default)]
            totals: UsageTotals,
        }
        let resp = self
            .http
            .get(self.url(&format!("/v1/usage?session_id={session_id}")))
            .header("x-api-key", &self.api_key)
            .timeout(Duration::from_secs(15))
            .send()
            .await?;
        Ok(Self::decode_json::<Resp>(resp).await?.totals)
    }

    /// Opens an SSE stream (`GET /v1/sessions/{id}/events/stream`) with official CMA
    /// `event_deltas[]=agent.message&event_deltas[]=agent.thinking` opt-in and feeds parsed
    /// `SseWireItem` items into an mpsc receiver until the server closes the stream
    /// (immediate EOF on Cloudflare/Vercel after drain; long-lived live tail on `openma-host`).
    pub async fn open_events_sse(
        &self,
        session_id: &str,
        page: Option<&str>,
        replay: bool,
    ) -> Result<mpsc::Receiver<SseWireItem>, ClientError> {
        let mut url = format!(
            "{}/v1/sessions/{session_id}/events/stream?replay={}&event_deltas%5B%5D=agent.message&event_deltas%5B%5D=agent.thinking",
            self.base_url,
            if replay { 1 } else { 0 }
        );
        if let Some(p) = page.filter(|s| !s.is_empty()) {
            url.push_str("&page=");
            url.push_str(p);
        }
        let resp = self
            .http
            .get(&url)
            .header("x-api-key", &self.api_key)
            .header("accept", "text/event-stream")
            .send()
            .await?;
        let status = resp.status();
        if !status.is_success() {
            let body = resp.text().await.unwrap_or_default();
            return Err(ClientError::HttpStatus {
                status: status.as_u16(),
                body,
            });
        }

        let (tx, rx) = mpsc::channel::<SseWireItem>(256);
        let mut bytes_stream = resp.bytes_stream();
        tokio::spawn(async move {
            let mut buf = String::new();
            while let Some(chunk) = bytes_stream.next().await {
                let Ok(bytes) = chunk else { break };
                let text = String::from_utf8_lossy(&bytes);
                if text.contains('\r') {
                    buf.push_str(&text.replace("\r\n", "\n"));
                } else {
                    buf.push_str(&text);
                }
                while let Some(pos) = buf.find("\n\n") {
                    let frame = buf[..pos].to_string();
                    buf.drain(..pos + 2);
                    if let Some(ev) = parse_sse_frame(&frame)
                        && tx.send(ev).await.is_err()
                    {
                        return;
                    }
                }
            }
            if !buf.trim().is_empty()
                && let Some(ev) = parse_sse_frame(&buf)
            {
                let _ = tx.send(ev).await;
            }
        });
        Ok(rx)
    }
}

fn parse_sse_frame(frame: &str) -> Option<SseWireItem> {
    let mut data_lines: Vec<&str> = Vec::new();
    for line in frame.lines() {
        if let Some(rest) = line.strip_prefix("data:") {
            data_lines.push(rest.trim_start());
        }
    }
    if data_lines.is_empty() {
        return None;
    }
    let joined = data_lines.join("\n");
    if let Ok(rec) = serde_json::from_str::<SessionEventRecord>(&joined) {
        return Some(SseWireItem::Canonical(rec));
    }
    let val = serde_json::from_str::<Value>(&joined).ok()?;
    match val.get("type").and_then(Value::as_str) {
        Some("event_start" | "event_delta") => Some(SseWireItem::Ephemeral(val)),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_multiline_sse_data_frame_and_cma_ephemeral_deltas() {
        let frame = "id: sevt_1\nevent: agent.message\ndata: {\"workspace_id\":\"w\",\"session_id\":\"s\",\"thread_id\":\"main\",\"thread_seq\":2,\"event_id\":\"sevt_1\",\"event_type\":\"agent.message\",\"payload\":{\"content\":{\"text\":\"ok\"}},\"created_at_ms\":10}";
        let item = parse_sse_frame(frame).expect("valid sse event");
        match item {
            SseWireItem::Canonical(ev) => {
                assert_eq!(ev.event_id, "sevt_1");
                assert_eq!(ev.thread_seq, 2);
                assert_eq!(ev.event_type, "agent.message");
            }
            SseWireItem::Ephemeral(_) => panic!("expected canonical record"),
        }

        let delta_frame = "event: event_delta\ndata: {\"type\":\"event_delta\",\"event_id\":\"msg_1\",\"delta\":{\"type\":\"content_delta\",\"index\":0,\"content\":{\"type\":\"text\",\"text\":\"Hel\"}}}";
        match parse_sse_frame(delta_frame).expect("valid cma delta") {
            SseWireItem::Ephemeral(v) => {
                assert_eq!(v["type"], "event_delta");
                assert_eq!(v["event_id"], "msg_1");
                assert_eq!(v["delta"]["content"]["text"], "Hel");
            }
            SseWireItem::Canonical(_) => panic!("expected ephemeral preview"),
        }
    }
}
