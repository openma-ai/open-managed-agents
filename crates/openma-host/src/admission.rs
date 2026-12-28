//! Ring 3 Governance, White-Box Pricing, Workspace Quota (`budget_reached`), and Pluggable
//! External Billing Admission Hook (Issue #451 / PR #746).
//!
//! Keeps commercial billing/wallets 100% outside the open-source kernel:
//! - `WorkspaceQuotaAdmissionHook`: evaluates per-workspace `WorkspaceQuotaPolicy` stored cleanly
//!   in `bonds` (`kind = "workspace_quota"`, zero new kernel tables) against durable `usage_events`.
//! - `HttpWebhookAdmissionHook`: optional external HTTP webhook (`OPENMA_ADMISSION_WEBHOOK_URL`)
//!   allowing hosted/enterprise billing planes to approve or deny (`budget_reached`) turns.
//! - `CompositeAdmissionHook`: runs local workspace quota first, then optional external hook.

use std::sync::Arc;
use std::time::Duration;

use async_trait::async_trait;
use openma_core::metering::{
    AdmissionDecision, WhiteBoxPricingTable, WorkspaceQuotaPolicy, evaluate_workspace_quota,
};
use openma_core::protocol::BondRecord;
use openma_storage::StoragePort;

use crate::ports::{AdmissionAction, AdmissionCheckContext, AdmissionHookPort};

pub const WORKSPACE_QUOTA_BOND_KIND: &str = "workspace_quota";
pub const WORKSPACE_QUOTA_BOND_ID: &str = "quota_policy";
pub const WHITEBOX_PRICING_BOND_KIND: &str = "whitebox_pricing";
pub const WHITEBOX_PRICING_BOND_ID: &str = "pricing_table";

#[derive(Debug, Clone, Default, serde::Serialize)]
pub struct WorkspaceUsageSummary {
    pub events_count: u64,
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub total_tokens: u64,
    pub spent_cost_picodollars: u64,
    pub active_sessions: u64,
}

pub async fn load_workspace_quota(
    storage: &dyn StoragePort,
    workspace_id: &str,
) -> WorkspaceQuotaPolicy {
    if let Ok(Some(bond)) = storage
        .get_bond(workspace_id, WORKSPACE_QUOTA_BOND_ID)
        .await
        && bond.kind == WORKSPACE_QUOTA_BOND_KIND
        && let Ok(policy) = serde_json::from_value::<WorkspaceQuotaPolicy>(bond.config)
    {
        return policy;
    }
    WorkspaceQuotaPolicy::default()
}

pub async fn save_workspace_quota(
    storage: &dyn StoragePort,
    workspace_id: &str,
    policy: &WorkspaceQuotaPolicy,
    now_ms: i64,
) -> Result<WorkspaceQuotaPolicy, openma_storage::StorageError> {
    let bond = BondRecord {
        workspace_id: workspace_id.to_string(),
        bond_id: WORKSPACE_QUOTA_BOND_ID.to_string(),
        kind: WORKSPACE_QUOTA_BOND_KIND.to_string(),
        endpoint: "local://quota".to_string(),
        config: serde_json::to_value(policy).unwrap_or_else(|_| serde_json::json!({})),
        status: "active".to_string(),
        created_at_ms: now_ms,
        updated_at_ms: now_ms,
    };
    storage.upsert_bond(bond).await?;
    Ok(policy.clone())
}

pub async fn load_workspace_pricing(
    storage: &dyn StoragePort,
    workspace_id: &str,
) -> WhiteBoxPricingTable {
    if let Ok(Some(bond)) = storage
        .get_bond(workspace_id, WHITEBOX_PRICING_BOND_ID)
        .await
        && bond.kind == WHITEBOX_PRICING_BOND_KIND
        && let Ok(table) = serde_json::from_value::<WhiteBoxPricingTable>(bond.config)
    {
        return table;
    }
    if let Ok(raw) = std::env::var("OPENMA_PRICING_OVERRIDES_JSON")
        && let Ok(table) = serde_json::from_str::<WhiteBoxPricingTable>(raw.trim())
    {
        return table;
    }
    WhiteBoxPricingTable::default()
}

pub async fn save_workspace_pricing(
    storage: &dyn StoragePort,
    workspace_id: &str,
    table: &WhiteBoxPricingTable,
    now_ms: i64,
) -> Result<WhiteBoxPricingTable, openma_storage::StorageError> {
    let bond = BondRecord {
        workspace_id: workspace_id.to_string(),
        bond_id: WHITEBOX_PRICING_BOND_ID.to_string(),
        kind: WHITEBOX_PRICING_BOND_KIND.to_string(),
        endpoint: "local://pricing".to_string(),
        config: serde_json::to_value(table).unwrap_or_else(|_| serde_json::json!({})),
        status: "active".to_string(),
        created_at_ms: now_ms,
        updated_at_ms: now_ms,
    };
    storage.upsert_bond(bond).await?;
    Ok(table.clone())
}

pub async fn summarize_workspace_usage(
    storage: &dyn StoragePort,
    workspace_id: &str,
) -> WorkspaceUsageSummary {
    let usage = storage
        .list_usage_events(workspace_id, None)
        .await
        .unwrap_or_default();
    let sessions = storage
        .list_sessions(workspace_id)
        .await
        .unwrap_or_default();
    let active_sessions = sessions
        .iter()
        .filter(|s| s.status != "archived")
        .count() as u64;
    let mut out = WorkspaceUsageSummary {
        active_sessions,
        ..Default::default()
    };
    for u in usage {
        out.events_count = out.events_count.saturating_add(1);
        out.input_tokens = out.input_tokens.saturating_add(u.input_tokens);
        out.output_tokens = out.output_tokens.saturating_add(u.output_tokens);
        out.spent_cost_picodollars = out
            .spent_cost_picodollars
            .saturating_add(u.cost_picodollars);
    }
    out.total_tokens = out.input_tokens.saturating_add(out.output_tokens);
    out
}

/// Built-in open-source workspace quota evaluator (`budget_reached` guardrail).
pub struct WorkspaceQuotaAdmissionHook {
    storage: Arc<dyn StoragePort>,
}

impl WorkspaceQuotaAdmissionHook {
    pub fn new(storage: Arc<dyn StoragePort>) -> Self {
        Self { storage }
    }
}

#[async_trait]
impl AdmissionHookPort for WorkspaceQuotaAdmissionHook {
    async fn check_admission(&self, ctx: &AdmissionCheckContext) -> AdmissionDecision {
        let policy = load_workspace_quota(self.storage.as_ref(), &ctx.workspace_id).await;
        if policy.max_cost_picodollars.is_none()
            && policy.max_total_tokens.is_none()
            && policy.max_active_sessions.is_none()
        {
            return AdmissionDecision::Allow {
                remaining_cost_picodollars: None,
                warning: None,
            };
        }
        let summary = summarize_workspace_usage(self.storage.as_ref(), &ctx.workspace_id).await;
        let active_for_check = match ctx.action {
            AdmissionAction::CreateSession => summary.active_sessions,
            // Existing sessions already exist; do not block their inputs/turns on max_active_sessions.
            AdmissionAction::SubmitUserInput | AdmissionAction::ModelInferenceStep => 0,
        };
        evaluate_workspace_quota(
            &policy,
            summary.spent_cost_picodollars,
            summary.total_tokens,
            active_for_check,
            ctx.projected_cost_picodollars,
        )
    }
}

/// Optional external HTTP Admission Hook (`OPENMA_ADMISSION_WEBHOOK_URL`) allowing commercial
/// wallets / enterprise policy servers to plug in cleanly without touching open-source kernel code.
pub struct HttpWebhookAdmissionHook {
    http: reqwest::Client,
    url: String,
    secret: Option<String>,
    fail_closed: bool,
}

impl HttpWebhookAdmissionHook {
    pub fn new(url: impl Into<String>, secret: Option<String>, fail_closed: bool) -> Self {
        Self {
            http: reqwest::Client::builder()
                .timeout(Duration::from_secs(3))
                .build()
                .unwrap_or_else(|_| reqwest::Client::new()),
            url: url.into(),
            secret,
            fail_closed,
        }
    }

    pub fn from_env() -> Option<Self> {
        let url = std::env::var("OPENMA_ADMISSION_WEBHOOK_URL")
            .ok()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())?;
        let secret = std::env::var("OPENMA_ADMISSION_WEBHOOK_SECRET")
            .ok()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        let fail_closed = std::env::var("OPENMA_ADMISSION_FAIL_CLOSED")
            .ok()
            .map(|s| !matches!(s.trim().to_ascii_lowercase().as_str(), "0" | "false" | "no"))
            .unwrap_or(true);
        Some(Self::new(url, secret, fail_closed))
    }
}

#[async_trait]
impl AdmissionHookPort for HttpWebhookAdmissionHook {
    async fn check_admission(&self, ctx: &AdmissionCheckContext) -> AdmissionDecision {
        let mut req = self.http.post(&self.url).json(ctx);
        if let Some(ref sec) = self.secret {
            req = req.header("x-openma-admission-secret", sec);
        }
        match req.send().await {
            Ok(resp) if resp.status().is_success() => resp
                .json::<AdmissionDecision>()
                .await
                .unwrap_or_else(|_| AdmissionDecision::Allow {
                    remaining_cost_picodollars: None,
                    warning: None,
                }),
            Ok(resp) => {
                let status = resp.status();
                if let Ok(dec) = resp.json::<AdmissionDecision>().await {
                    return dec;
                }
                AdmissionDecision::Deny {
                    code: if status.as_u16() == 402 {
                        "budget_reached".to_string()
                    } else {
                        "admission_denied".to_string()
                    },
                    reason: format!("external admission webhook rejected request (HTTP {status})"),
                    retry_after_ms: None,
                }
            }
            Err(err) => {
                if self.fail_closed {
                    AdmissionDecision::Deny {
                        code: "admission_unavailable".to_string(),
                        reason: format!("external admission webhook unreachable (fail-closed): {err}"),
                        retry_after_ms: Some(1_000),
                    }
                } else {
                    AdmissionDecision::Allow {
                        remaining_cost_picodollars: None,
                        warning: Some(format!("admission webhook unreachable (fail-open): {err}")),
                    }
                }
            }
        }
    }
}

/// Composes local WorkspaceQuota + optional external HTTP Admission Webhook.
pub struct CompositeAdmissionHook {
    hooks: Vec<Arc<dyn AdmissionHookPort>>,
}

impl CompositeAdmissionHook {
    pub fn from_env(storage: Arc<dyn StoragePort>) -> Self {
        let mut hooks: Vec<Arc<dyn AdmissionHookPort>> =
            vec![Arc::new(WorkspaceQuotaAdmissionHook::new(storage))];
        if let Some(webhook) = HttpWebhookAdmissionHook::from_env() {
            hooks.push(Arc::new(webhook));
        }
        Self { hooks }
    }

    pub fn with_hook(mut self, hook: Arc<dyn AdmissionHookPort>) -> Self {
        self.hooks.push(hook);
        self
    }
}

#[async_trait]
impl AdmissionHookPort for CompositeAdmissionHook {
    async fn check_admission(&self, ctx: &AdmissionCheckContext) -> AdmissionDecision {
        let mut last_allow = AdmissionDecision::Allow {
            remaining_cost_picodollars: None,
            warning: None,
        };
        for h in &self.hooks {
            match h.check_admission(ctx).await {
                deny @ AdmissionDecision::Deny { .. } => return deny,
                allow @ AdmissionDecision::Allow { .. } => last_allow = allow,
            }
        }
        last_allow
    }
}
