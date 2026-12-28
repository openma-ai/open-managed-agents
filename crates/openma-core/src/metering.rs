//! Pure Sans-I/O Fixed-Point Picodollar Metering, White-Box Pricing, Workspace Quota Policy,
//! Memory Path Normalization, and Strong-Consistent Memory Audit Online RV (`INV-S12`, `INV-L10`).
//!
//! Zero floating-point non-determinism, zero I/O, `#![forbid(unsafe_code)]`, `wasm32`-clean.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

/// 1 USD = 10^12 picodollars ($1.00 / 1_000_000 tokens = 1_000_000 picodollars / token).
pub const PICODOLLARS_PER_DOLLAR: u64 = 1_000_000_000_000;

/// Deterministic fixed-point per-token rates (picodollars per token).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct ModelRateCard {
    pub input_per_token: u64,
    pub output_per_token: u64,
    pub cache_read_per_token: u64,
    pub cache_creation_per_token: u64,
}

/// Open-source white-box pricing override table (zero opaque commercial billing formulas).
/// Keys match in order: `"provider:model"` (lowercased), `"model"`, `"provider:*"`, `"*"`,
/// falling back to the built-in `resolve_model_rate_card(provider, model)`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct WhiteBoxPricingTable {
    #[serde(default)]
    pub overrides: BTreeMap<String, ModelRateCard>,
}

impl WhiteBoxPricingTable {
    pub fn resolve_rate_card(&self, provider: &str, model: &str) -> ModelRateCard {
        let p = provider.trim().to_ascii_lowercase();
        let m = model.trim().to_ascii_lowercase();
        let exact = format!("{p}:{m}");
        let prov_wild = format!("{p}:*");
        if let Some(&card) = self
            .overrides
            .get(&exact)
            .or_else(|| self.overrides.get(&m))
            .or_else(|| self.overrides.get(&prov_wild))
            .or_else(|| self.overrides.get("*"))
        {
            return card;
        }
        resolve_model_rate_card(provider, model)
    }

    pub fn estimate_turn_cost_picodollars(
        &self,
        provider: &str,
        model: &str,
        input_tokens: u64,
        output_tokens: u64,
        cache_read_input_tokens: u64,
        cache_creation_input_tokens: u64,
    ) -> u64 {
        let rates = self.resolve_rate_card(provider, model);
        let p = provider.trim().to_ascii_lowercase();
        let non_cached_input = if p == "anthropic" {
            input_tokens
        } else {
            input_tokens
                .saturating_sub(cache_read_input_tokens)
                .saturating_sub(cache_creation_input_tokens)
        };
        non_cached_input
            .saturating_mul(rates.input_per_token)
            .saturating_add(output_tokens.saturating_mul(rates.output_per_token))
            .saturating_add(cache_read_input_tokens.saturating_mul(rates.cache_read_per_token))
            .saturating_add(
                cache_creation_input_tokens.saturating_mul(rates.cache_creation_per_token),
            )
    }
}

/// Optional per-workspace open-source governance quota policy (`budget_reached` guardrail).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct WorkspaceQuotaPolicy {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_cost_picodollars: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_total_tokens: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_active_sessions: Option<u64>,
    /// Optional soft-warning threshold in basis points (e.g. `8000` = 80%).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub soft_warning_ratio_bps: Option<u64>,
}

/// Deterministic Admission Hook outcome (`Allow` vs `Deny` with canonical `budget_reached` code).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "decision", rename_all = "snake_case")]
pub enum AdmissionDecision {
    Allow {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        remaining_cost_picodollars: Option<u64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        warning: Option<String>,
    },
    Deny {
        code: String,
        reason: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        retry_after_ms: Option<u64>,
    },
}

impl AdmissionDecision {
    pub fn is_allowed(&self) -> bool {
        matches!(self, Self::Allow { .. })
    }
}

/// Pure deterministic Workspace Quota evaluator (zero floats, zero I/O, `wasm32`-clean).
pub fn evaluate_workspace_quota(
    policy: &WorkspaceQuotaPolicy,
    spent_cost_picodollars: u64,
    spent_total_tokens: u64,
    active_sessions: u64,
    projected_additional_cost_picodollars: u64,
) -> AdmissionDecision {
    let projected_cost = spent_cost_picodollars.saturating_add(projected_additional_cost_picodollars);
    if let Some(max_cost) = policy.max_cost_picodollars
        && projected_cost >= max_cost
    {
        return AdmissionDecision::Deny {
            code: "budget_reached".to_string(),
            reason: format!(
                "workspace cost quota exceeded (spent={spent_cost_picodollars} pd, projected={projected_cost} pd, limit={max_cost} pd)"
            ),
            retry_after_ms: None,
        };
    }
    if let Some(max_tokens) = policy.max_total_tokens
        && spent_total_tokens >= max_tokens
    {
        return AdmissionDecision::Deny {
            code: "budget_reached".to_string(),
            reason: format!(
                "workspace token quota exceeded (spent={spent_total_tokens} tokens, limit={max_tokens} tokens)"
            ),
            retry_after_ms: None,
        };
    }
    if let Some(max_sessions) = policy.max_active_sessions
        && active_sessions >= max_sessions
    {
        return AdmissionDecision::Deny {
            code: "quota_sessions_exceeded".to_string(),
            reason: format!(
                "workspace active session limit reached (active={active_sessions}, limit={max_sessions})"
            ),
            retry_after_ms: Some(5_000),
        };
    }

    let remaining = policy
        .max_cost_picodollars
        .map(|limit| limit.saturating_sub(spent_cost_picodollars));
    let mut warning = None;
    if let (Some(max_cost), Some(warn_bps)) = (
        policy.max_cost_picodollars,
        policy.soft_warning_ratio_bps,
    ) && max_cost > 0
    {
        let ratio_bps = ((spent_cost_picodollars as u128).saturating_mul(10_000))
            / (max_cost as u128);
        if ratio_bps >= (warn_bps as u128) {
            warning = Some(format!(
                "workspace cost reached {}% of quota ({spent_cost_picodollars}/{max_cost} pd)",
                ratio_bps / 100
            ));
        }
    }
    AdmissionDecision::Allow {
        remaining_cost_picodollars: remaining,
        warning,
    }
}

/// Resolves deterministic fixed-point picodollar rates for `(provider, model)`.
pub fn resolve_model_rate_card(provider: &str, model: &str) -> ModelRateCard {
    let p = provider.trim().to_ascii_lowercase();
    let m = model.trim().to_ascii_lowercase();
    if p == "local-demo" || m.starts_with("local-demo") {
        // Synthetic deterministic unit metering for local demo trials (1000 pd/in, 2000 pd/out)
        return ModelRateCard {
            input_per_token: 1_000,
            output_per_token: 2_000,
            cache_read_per_token: 100,
            cache_creation_per_token: 1_250,
        };
    }
    if m.contains("opus") {
        // $15 / 1M in, $75 / 1M out, $1.50 / 1M cache read, $18.75 / 1M cache write
        return ModelRateCard {
            input_per_token: 15_000_000,
            output_per_token: 75_000_000,
            cache_read_per_token: 1_500_000,
            cache_creation_per_token: 18_750_000,
        };
    }
    if m.contains("haiku") || m.contains("flash") || m.contains("mini") {
        // $0.80 / 1M in, $4 / 1M out, $0.08 / 1M cache read, $1.00 / 1M cache write
        return ModelRateCard {
            input_per_token: 800_000,
            output_per_token: 4_000_000,
            cache_read_per_token: 80_000,
            cache_creation_per_token: 1_000_000,
        };
    }
    // Default frontier tier (Sonnet / GPT-4.1 / Gemini Pro): $3 / 1M in, $15 / 1M out
    ModelRateCard {
        input_per_token: 3_000_000,
        output_per_token: 15_000_000,
        cache_read_per_token: 300_000,
        cache_creation_per_token: 3_750_000,
    }
}

/// Computes deterministic saturating `u64` picodollar cost for one LLM turn (zero floats!).
///
/// Provider wire semantics (verified against `@anthropic-ai/sdk` & `@ai-sdk/{anthropic,openai,google}`):
/// - **Anthropic**: `input_tokens` is **exclusive** of `cache_read_input_tokens` and
///   `cache_creation_input_tokens` (`total_input = input_tokens + cache_read + cache_creation`).
/// - **OpenAI / OpenAI Responses / Gemini**: `input_tokens` (`prompt_tokens` / `promptTokenCount`)
///   is **inclusive** of `cache_read_input_tokens`, so non-cached input is `input_tokens - cache_read`.
pub fn estimate_turn_cost_picodollars(
    provider: &str,
    model: &str,
    input_tokens: u64,
    output_tokens: u64,
    cache_read_input_tokens: u64,
    cache_creation_input_tokens: u64,
) -> u64 {
    let rates = resolve_model_rate_card(provider, model);
    let p = provider.trim().to_ascii_lowercase();
    let non_cached_input = if p == "anthropic" {
        input_tokens
    } else {
        input_tokens
            .saturating_sub(cache_read_input_tokens)
            .saturating_sub(cache_creation_input_tokens)
    };
    non_cached_input
        .saturating_mul(rates.input_per_token)
        .saturating_add(output_tokens.saturating_mul(rates.output_per_token))
        .saturating_add(cache_read_input_tokens.saturating_mul(rates.cache_read_per_token))
        .saturating_add(cache_creation_input_tokens.saturating_mul(rates.cache_creation_per_token))
}

/// Normalizes and validates a logical Memory Store path (e.g. `"/notes/architecture.md"`).
/// Enforces: non-empty, UTF-8 <= 191 bytes (MySQL `VARCHAR(191) utf8mb4_bin` index parity),
/// forward slashes only, zero `..` traversal segments, zero NUL bytes.
pub fn normalize_memory_path(raw: &str) -> Result<String, &'static str> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("memory path cannot be empty");
    }
    if trimmed.contains('\0') || trimmed.contains('\\') {
        return Err("memory path cannot contain NUL bytes or backslashes");
    }
    let mut parts: Vec<&str> = Vec::new();
    for seg in trimmed.split('/') {
        if seg.is_empty() || seg == "." {
            continue;
        }
        if seg == ".." {
            return Err("memory path cannot contain parent traversal (`..`)");
        }
        parts.push(seg);
    }
    if parts.is_empty() {
        return Err("memory path must contain at least one path segment");
    }
    let normalized = format!("/{}", parts.join("/"));
    if normalized.len() > 191 {
        return Err("memory path exceeds 191-byte cross-dialect key bound");
    }
    Ok(normalized)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MemoryAuditOp {
    WriteVersion,
    RedactHead,
    RedactHistorical,
}

/// Online Runtime Verification (RV) binding strong-consistent memory CAS writes and absorbing
/// redactions to the Z3-proved `memory_version_audit_v1::Machine` (`PROVED_UNBOUNDED`).
pub fn verify_memory_audit_rv(op: MemoryAuditOp) -> Result<(), &'static str> {
    use crate::generated::memory_version_audit_v1 as mem;

    let mut m = mem::Machine::new();
    // Establish initial committed version v1
    m.step_into(mem::Input::StartWriteVersionCas, |_| {})
        .map_err(|_| "ILVM monitor rejected WriteVersionCas(v1)")?;
    m.step_into(
        mem::Input::Resume(mem::EffectOutcome::CasWriteMemoryVersionOk(true)),
        |_| {},
    )
    .map_err(|_| "ILVM monitor rejected CasWriteMemoryVersionOk(v1)")?;

    match op {
        MemoryAuditOp::WriteVersion => {}
        MemoryAuditOp::RedactHead => {
            m.step_into(mem::Input::StartRedactHeadVersion, |_| {})
                .map_err(|_| "ILVM monitor rejected RedactHeadVersion")?;
            m.step_into(
                mem::Input::Resume(mem::EffectOutcome::RedactAuditVersionOk(true)),
                |_| {},
            )
            .map_err(|_| "ILVM monitor rejected RedactAuditVersionOk(head)")?;
        }
        MemoryAuditOp::RedactHistorical => {
            m.step_into(mem::Input::StartWriteVersionCas, |_| {})
                .map_err(|_| "ILVM monitor rejected WriteVersionCas(v2)")?;
            m.step_into(
                mem::Input::Resume(mem::EffectOutcome::CasWriteMemoryVersionOk(true)),
                |_| {},
            )
            .map_err(|_| "ILVM monitor rejected CasWriteMemoryVersionOk(v2)")?;
            m.step_into(mem::Input::StartRedactHistoricalVersion, |_| {})
                .map_err(|_| "ILVM monitor rejected RedactHistoricalVersion")?;
            m.step_into(
                mem::Input::Resume(mem::EffectOutcome::RedactAuditVersionOk(true)),
                |_| {},
            )
            .map_err(|_| "ILVM monitor rejected RedactAuditVersionOk(hist)")?;
        }
    }
    m.check_invariants().map_err(|(id, _)| id)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::generated::memory_version_audit_v1 as mem;

    #[test]
    fn fixed_point_picodollar_metering_rewards_prompt_cache_hits() {
        // Anthropic: `input_tokens` is exclusive of cache read/creation tokens.
        // Same 10,000-token prompt: 10,000 uncached vs (1,000 uncached + 9,000 cache_read).
        let ant_uncached =
            estimate_turn_cost_picodollars("anthropic", "claude-sonnet-4-6", 10_000, 500, 0, 0);
        let ant_cached =
            estimate_turn_cost_picodollars("anthropic", "claude-sonnet-4-6", 1_000, 500, 9_000, 0);
        assert!(
            ant_cached < ant_uncached,
            "Anthropic prompt cache reads must strictly reduce picodollar cost"
        );
        assert_eq!(
            estimate_turn_cost_picodollars("anthropic", "claude-sonnet-4-6", 1, 1, 0, 1),
            3_000_000 + 15_000_000 + 3_750_000
        );

        // OpenAI / Gemini: `input_tokens` is inclusive of `cache_read_input_tokens`.
        let oai_uncached = estimate_turn_cost_picodollars("openai", "gpt-4o", 10_000, 500, 0, 0);
        let oai_cached =
            estimate_turn_cost_picodollars("openai", "gpt-4o", 10_000, 500, 9_000, 0);
        assert!(
            oai_cached < oai_uncached,
            "OpenAI prompt cache reads must strictly reduce picodollar cost"
        );
        assert_eq!(oai_cached, ant_cached);

        assert_eq!(
            estimate_turn_cost_picodollars("local-demo", "local-demo-v2", 100, 20, 0, 0),
            100 * 1_000 + 20 * 2_000
        );
    }

    #[test]
    fn memory_path_normalizer_enforces_safety_and_mysql_key_bounds() {
        assert_eq!(normalize_memory_path("notes//arch.md").unwrap(), "/notes/arch.md");
        assert_eq!(normalize_memory_path("/a/./b/").unwrap(), "/a/b");
        assert!(normalize_memory_path("../secret").is_err());
        assert!(normalize_memory_path("a\\b").is_err());
        assert!(normalize_memory_path("").is_err());
        assert!(normalize_memory_path(&"a".repeat(200)).is_err());
    }

    #[test]
    fn memory_version_audit_ilvm_anti_vacuity_catches_version_drift_and_redaction_violation() {
        // 1. head_version != version_rows -> MUST fail INV_MEM_VERSION_AUDIT_CONSERVATION
        let mut bad_drift = mem::MemoryVersionAudit::initial();
        bad_drift.exists = true;
        bad_drift.head_version = 2;
        bad_drift.version_rows = 1;
        assert_eq!(
            mem::check_state_invariants(&bad_drift).unwrap_err().0,
            "INV_MEM_VERSION_AUDIT_CONSERVATION"
        );

        // 2. redacted_rows > version_rows -> MUST fail INV_MEM_VERSION_AUDIT_CONSERVATION
        let mut bad_red = mem::MemoryVersionAudit::initial();
        bad_red.exists = true;
        bad_red.head_version = 1;
        bad_red.version_rows = 1;
        bad_red.redacted_rows = 2;
        bad_red.head_redacted = true;
        assert_eq!(
            mem::check_state_invariants(&bad_red).unwrap_err().0,
            "INV_MEM_VERSION_AUDIT_CONSERVATION"
        );

        // 3. Online RV monitor verifies all 3 valid operations
        verify_memory_audit_rv(MemoryAuditOp::WriteVersion).unwrap();
        verify_memory_audit_rv(MemoryAuditOp::RedactHead).unwrap();
        verify_memory_audit_rv(MemoryAuditOp::RedactHistorical).unwrap();
    }

    #[test]
    fn white_box_pricing_and_workspace_quota_enforce_budget_reached_deterministically() {
        let mut pricing = WhiteBoxPricingTable::default();
        pricing.overrides.insert(
            "anthropic:claude-sonnet-4-6".to_string(),
            ModelRateCard {
                input_per_token: 2_000_000,
                output_per_token: 10_000_000,
                cache_read_per_token: 200_000,
                cache_creation_per_token: 2_500_000,
            },
        );
        assert_eq!(
            pricing.estimate_turn_cost_picodollars("anthropic", "claude-sonnet-4-6", 10, 5, 0, 0),
            10 * 2_000_000 + 5 * 10_000_000
        );

        let policy = WorkspaceQuotaPolicy {
            max_cost_picodollars: Some(1_000_000),
            max_total_tokens: Some(10_000),
            max_active_sessions: Some(5),
            soft_warning_ratio_bps: Some(8_000),
        };
        let warn = evaluate_workspace_quota(&policy, 850_000, 1_000, 1, 0);
        match warn {
            AdmissionDecision::Allow {
                remaining_cost_picodollars,
                warning,
            } => {
                assert_eq!(remaining_cost_picodollars, Some(150_000));
                assert!(warning.is_some());
            }
            other => panic!("expected Allow with warning, got {other:?}"),
        }

        let denied = evaluate_workspace_quota(&policy, 1_000_000, 1_000, 1, 0);
        match denied {
            AdmissionDecision::Deny { code, .. } => assert_eq!(code, "budget_reached"),
            other => panic!("expected Deny(budget_reached), got {other:?}"),
        }
    }
}
