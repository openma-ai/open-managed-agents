//! Pure Ring 1 Sans-I/O Multi-Thread Sub-Agent & Callable Agent Delegation Core (`INV-S4`, `INV-S15`).
//!
//! Aligns wire tool naming with OpenMA v1 / AMA (`general_subagent`, `call_agent_<slug>`),
//! strictly enforces single-level delegation depth (`depth <= 1`), Shield lattice monotonicity
//! (`child <= parent`), Assume-Guarantee budget conservation (`parent.can_delegate(child)`),
//! and online runtime verification against the compiled `subagent_delegation_v1` ILVM core.

use serde::{Deserialize, Serialize};

use crate::generated::subagent_delegation_v1 as sub_ilvm;
use crate::pomdp::{Budget, ShieldLevel};

pub const PRIMARY_THREAD_ID: &str = "main";
pub const GENERAL_SUBAGENT_TOOL_NAME: &str = "general_subagent";
pub const GENERAL_SUBAGENT_AGENT_ID: &str = "general";
pub const CALL_AGENT_TOOL_PREFIX: &str = "call_agent_";
pub const DEFAULT_SUBAGENT_MAX_STEPS: u64 = 4;

/// Curated callable sub-agent entry declared inside `agent.spec.callable_agents`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CallableAgentConfig {
    pub agent_id: String,
    pub name: String,
    #[serde(default)]
    pub description: String,
    pub tool_name: String,
    #[serde(default)]
    pub shield_level: Option<ShieldLevel>,
    #[serde(default)]
    pub max_steps: Option<u64>,
    #[serde(default)]
    pub max_cost_picodollars: Option<u64>,
}

/// Parent agent delegation roster parsed deterministically from `agent.spec`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct DelegationConfig {
    pub enable_general_subagent: bool,
    pub callable_agents: Vec<CallableAgentConfig>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DelegationTarget {
    General,
    Callable(CallableAgentConfig),
}

/// Formally admitted child sub-agent parameters verified against `INV-S4` + `subagent_delegation_v1`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AdmittedDelegation {
    pub child_depth: u64,
    pub child_shield: ShieldLevel,
    pub child_budget: Budget,
}

/// Converts a human-readable agent name or ID into a deterministic `call_agent_<slug>` tool name.
pub fn callable_agent_tool_name(name_or_id: &str) -> String {
    let mut slug = String::with_capacity(name_or_id.len());
    let mut prev_underscore = false;
    for ch in name_or_id.trim().chars() {
        if ch.is_ascii_alphanumeric() {
            slug.push(ch.to_ascii_lowercase());
            prev_underscore = false;
        } else if !prev_underscore && !slug.is_empty() {
            slug.push('_');
            prev_underscore = true;
        }
    }
    let clean = slug.trim_matches('_');
    if clean.is_empty() {
        format!("{CALL_AGENT_TOOL_PREFIX}worker")
    } else {
        format!("{CALL_AGENT_TOOL_PREFIX}{clean}")
    }
}

pub fn parse_shield_level(raw: &str) -> Option<ShieldLevel> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "read_only" | "readonly" | "strict" => Some(ShieldLevel::ReadOnly),
        "ask_before_mutate" | "askbeforemutate" | "ask" => Some(ShieldLevel::AskBeforeMutate),
        "standard" | "full" => Some(ShieldLevel::Standard),
        _ => None,
    }
}

pub fn shield_level_rank(level: ShieldLevel) -> u64 {
    match level {
        ShieldLevel::ReadOnly => 0,
        ShieldLevel::AskBeforeMutate => 1,
        ShieldLevel::Standard => 2,
    }
}

pub fn shield_level_label(level: ShieldLevel) -> &'static str {
    match level {
        ShieldLevel::ReadOnly => "read_only",
        ShieldLevel::AskBeforeMutate => "ask_before_mutate",
        ShieldLevel::Standard => "standard",
    }
}

impl DelegationConfig {
    /// Extracts delegation settings from `agent.spec` (`enable_general_subagent`, `callable_agents`).
    pub fn from_agent_spec(spec: &serde_json::Value) -> Self {
        let enable_general_subagent = spec
            .get("enable_general_subagent")
            .and_then(|v| v.as_bool())
            .unwrap_or(false);

        let mut callable_agents = Vec::new();
        if let Some(arr) = spec.get("callable_agents").and_then(|v| v.as_array()) {
            for entry in arr {
                let Some(agent_id) = entry
                    .get("agent_id")
                    .or_else(|| entry.get("id"))
                    .and_then(|v| v.as_str())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                else {
                    continue;
                };
                let name = entry
                    .get("name")
                    .and_then(|v| v.as_str())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .unwrap_or(agent_id)
                    .to_string();
                let description = entry
                    .get("description")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .trim()
                    .to_string();
                let explicit_tool = entry
                    .get("tool_name")
                    .and_then(|v| v.as_str())
                    .map(str::trim)
                    .filter(|s| s.starts_with(CALL_AGENT_TOOL_PREFIX))
                    .map(str::to_string);
                let tool_name = explicit_tool.unwrap_or_else(|| callable_agent_tool_name(&name));
                let shield_level = entry
                    .get("shield_level")
                    .and_then(|v| v.as_str())
                    .and_then(parse_shield_level);
                let max_steps = entry.get("max_steps").and_then(|v| v.as_u64());
                let max_cost_picodollars =
                    entry.get("max_cost_picodollars").and_then(|v| v.as_u64());

                callable_agents.push(CallableAgentConfig {
                    agent_id: agent_id.to_string(),
                    name,
                    description,
                    tool_name,
                    shield_level,
                    max_steps,
                    max_cost_picodollars,
                });
            }
        }

        Self {
            enable_general_subagent,
            callable_agents,
        }
    }

    pub fn is_enabled(&self) -> bool {
        self.enable_general_subagent || !self.callable_agents.is_empty()
    }

    pub fn resolve_target(&self, action_kind: &str) -> Option<DelegationTarget> {
        if action_kind == GENERAL_SUBAGENT_TOOL_NAME && self.enable_general_subagent {
            return Some(DelegationTarget::General);
        }
        if action_kind.starts_with(CALL_AGENT_TOOL_PREFIX) {
            if let Some(found) = self
                .callable_agents
                .iter()
                .find(|c| c.tool_name == action_kind)
            {
                return Some(DelegationTarget::Callable(found.clone()));
            }
        }
        None
    }

    /// Generates provider-agnostic JSON tool schemas exposed to the parent LLM policy.
    /// Child sub-agents (`depth >= 1`) MUST pass an empty `DelegationConfig::default()` so they
    /// never receive delegation tools (single-level delegation guard).
    pub fn tool_schemas(&self) -> Vec<serde_json::Value> {
        let mut out = Vec::new();
        if self.enable_general_subagent {
            out.push(serde_json::json!({
                "name": GENERAL_SUBAGENT_TOOL_NAME,
                "description": "Delegate a focused, well-scoped sub-task to a fresh general sub-agent running in an isolated child thread with shared sandbox access. Cannot delegate further.",
                "input_schema": {
                    "type": "object",
                    "properties": {
                        "task": {
                            "type": "string",
                            "description": "Specific sub-task instructions for the sub-agent."
                        },
                        "shield_level": {
                            "type": "string",
                            "enum": ["read_only", "ask_before_mutate", "standard"],
                            "description": "Optional stricter shield level for the sub-agent (never escalates above parent)."
                        }
                    },
                    "required": ["task"]
                }
            }));
        }
        for c in &self.callable_agents {
            let desc = if c.description.is_empty() {
                format!(
                    "Delegate a focused sub-task to callable agent `{}` ({}) in an isolated child thread.",
                    c.name, c.agent_id
                )
            } else {
                c.description.clone()
            };
            out.push(serde_json::json!({
                "name": c.tool_name,
                "description": desc,
                "input_schema": {
                    "type": "object",
                    "properties": {
                        "task": {
                            "type": "string",
                            "description": "Specific task prompt for the delegated specialist agent."
                        }
                    },
                    "required": ["task"]
                }
            }));
        }
        out
    }
}

pub fn is_delegation_action_kind(kind: &str) -> bool {
    kind == GENERAL_SUBAGENT_TOOL_NAME || kind.starts_with(CALL_AGENT_TOOL_PREFIX)
}

/// Validates whether a thread ID may be archived (`INV-S15`: primary thread is NEVER archived).
pub fn validate_thread_archive(thread_id: &str) -> Result<(), &'static str> {
    let trimmed = thread_id.trim();
    if trimmed.is_empty() {
        return Err("thread_id cannot be empty");
    }
    if trimmed == PRIMARY_THREAD_ID || trimmed == "sthr_primary" {
        return Err("primary thread cannot be archived");
    }
    Ok(())
}

/// Formally checks & admits a single-level sub-agent delegation against `INV-S4` + `INV-S15`:
/// - Rejects nested delegation (`parent_depth >= 1`)
/// - Rejects ShieldLevel escalation (`!ShieldLevel::dominates(parent_shield, requested_shield)`)
/// - Rejects zero remaining parent budget and clamps/validates child budget `<= parent.remaining()`
/// - Cross-checks an instantiated `subagent_delegation_v1::SubagentDelegation` state against all
///   compiled Ring 0 ILVM invariants (`INV_SUB_*`).
pub fn admit_subagent_delegation(
    parent_depth: u64,
    parent_shield: ShieldLevel,
    parent_budget: Budget,
    requested_shield: Option<ShieldLevel>,
    requested_max_steps: Option<u64>,
    requested_max_cost_picodollars: Option<u64>,
) -> Result<AdmittedDelegation, String> {
    if parent_depth >= 1 {
        return Err(format!(
            "INV-S15: recursive sub-agent delegation forbidden (parent_depth={parent_depth}, max_depth=1)"
        ));
    }

    let child_shield = requested_shield.unwrap_or(parent_shield);
    if !ShieldLevel::dominates(parent_shield, child_shield) {
        return Err(format!(
            "INV-S4: sub-agent shield escalation forbidden (parent={parent_shield:?}, child={child_shield:?})"
        ));
    }

    let rem_steps = parent_budget.remaining_steps();
    let rem_cost = parent_budget.remaining_cost_picodollars();
    if rem_steps == 0 || rem_cost == 0 {
        return Err(format!(
            "INV-S4: parent budget exhausted (remaining_steps={rem_steps}, remaining_cost_picodollars={rem_cost})"
        ));
    }

    let child_steps = match requested_max_steps {
        Some(req) if req == 0 => {
            return Err("INV-S4: child max_steps must be >= 1".to_string());
        }
        Some(req) if req > rem_steps => {
            return Err(format!(
                "INV-S4: child max_steps ({req}) exceeds parent remaining_steps ({rem_steps})"
            ));
        }
        Some(req) => req,
        None => DEFAULT_SUBAGENT_MAX_STEPS.min(rem_steps),
    };

    let child_cost = match requested_max_cost_picodollars {
        Some(req) if req == 0 => {
            return Err("INV-S4: child max_cost_picodollars must be >= 1".to_string());
        }
        Some(req) if req > rem_cost => {
            return Err(format!(
                "INV-S4: child max_cost_picodollars ({req}) exceeds parent remaining_cost ({rem_cost})"
            ));
        }
        Some(req) => req,
        None => rem_cost,
    };

    let child_budget = Budget::new(child_steps, child_cost);
    if !parent_budget.can_delegate(child_budget) {
        return Err("INV-S4: parent budget cannot delegate requested child budget".to_string());
    }

    // Online Runtime Verification against Ring 0 compiled `subagent_delegation_v1` ILVM invariants
    let mut rv_state = sub_ilvm::SubagentDelegation::initial();
    rv_state.parent_phase = sub_ilvm::ParentPhase::Delegating;
    rv_state.child_phase = sub_ilvm::ChildPhase::Running;
    rv_state.parent_shield = shield_level_rank(parent_shield);
    rv_state.child_shield = shield_level_rank(child_shield);
    rv_state.child_depth = 1;
    rv_state.child_budget_alloc = 1;
    rv_state.children_spawned = 1;
    sub_ilvm::check_state_invariants(&rv_state)
        .map_err(|(id, desc)| format!("INV-S15 ILVM RV violation {id}: {desc}"))?;

    Ok(AdmittedDelegation {
        child_depth: 1,
        child_shield,
        child_budget,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn subagent_delegation_ilvm_anti_vacuity_catches_shield_escalation_and_primary_archive() {
        // 1. Escalating child shield above parent MUST violate `INV_SUB_SHIELD_AND_DEPTH`
        let mut escalated = sub_ilvm::SubagentDelegation::initial();
        escalated.parent_phase = sub_ilvm::ParentPhase::Delegating;
        escalated.child_phase = sub_ilvm::ChildPhase::Running;
        escalated.parent_shield = 0; // ReadOnly
        escalated.child_shield = 2; // Standard (illegal escalation!)
        escalated.child_depth = 1;
        escalated.child_budget_alloc = 1;
        escalated.children_spawned = 1;
        let err_id = sub_ilvm::check_state_invariants(&escalated)
            .expect_err("shield escalation must fail ILVM invariant")
            .0;
        assert_eq!(err_id, "INV_SUB_SHIELD_AND_DEPTH");

        // 2. Archiving primary thread MUST violate `INV_SUB_ARCHIVE_GUARDS`
        let mut prim = sub_ilvm::SubagentDelegation::initial();
        prim.primary_archived = true;
        let err_id2 = sub_ilvm::check_state_invariants(&prim)
            .expect_err("archiving primary thread must fail ILVM invariant")
            .0;
        assert_eq!(err_id2, "INV_SUB_ARCHIVE_GUARDS");

        // 3. Domain admission enforces single-level depth, shield monotonicity, and budget cap
        let parent_budget = Budget::new(6, 10_000);
        let ok = admit_subagent_delegation(
            0,
            ShieldLevel::AskBeforeMutate,
            parent_budget,
            Some(ShieldLevel::ReadOnly),
            Some(3),
            Some(4_000),
        )
        .expect("stricter child must be admitted");
        assert_eq!(ok.child_shield, ShieldLevel::ReadOnly);
        assert_eq!(ok.child_budget.max_steps, 3);

        assert!(
            admit_subagent_delegation(
                1,
                ShieldLevel::Standard,
                parent_budget,
                None,
                None,
                None
            )
            .is_err(),
            "depth >= 1 must be rejected"
        );
        assert!(
            admit_subagent_delegation(
                0,
                ShieldLevel::ReadOnly,
                parent_budget,
                Some(ShieldLevel::Standard),
                None,
                None
            )
            .is_err(),
            "shield escalation must be rejected"
        );
        assert!(validate_thread_archive("main").is_err());
        assert!(validate_thread_archive("sthr_primary").is_err());
        assert!(validate_thread_archive("sthr_sub_1").is_ok());
    }
}
