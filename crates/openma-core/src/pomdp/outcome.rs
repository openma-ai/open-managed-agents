//! Pure Ring 1 Sans-I/O Independent Outcome Evaluator Core (`INV-S16`, `INV-L14`).
//!
//! Aligns 1:1 with Anthropic Managed Agents (AMA) / OpenMA v1 PR #748 outcome wire contracts
//! (`user.define_outcome`, `span.outcome_evaluation_start`, `span.outcome_evaluation_end`,
//! `user.outcome_revision`) while unifying Grader execution over the exact same isolated
//! child-thread substrate (`depth = 1`, `ShieldLevel::ReadOnly`, zero workspace mutation,
//! per-thread `usage_events` attribution with zero double-billing).

use serde::{Deserialize, Serialize};

use crate::generated::outcome_evaluation_v1 as out_ilvm;
use crate::protocol::SessionEventRecord;

pub const OUTCOME_GRADER_AGENT_ID: &str = "outcome_grader";
pub const OUTCOME_GRADER_AGENT_NAME: &str = "Outcome Grader";
pub const SUBMIT_OUTCOME_VERDICT_TOOL_NAME: &str = "submit_outcome_verdict";
pub const VERIFY_COMMAND_TOOL_NAME: &str = "verify_command";
pub const DEFAULT_OUTCOME_MAX_ITERATIONS: u64 = 3;
pub const MAX_OUTCOME_ITERATIONS: u64 = 20;
pub const DEFAULT_OUTCOME_GRADER_MAX_STEPS: u64 = 6;

/// AMA rubric specification carried on `user.define_outcome`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum OutcomeRubric {
    Text { content: String },
    File { file_id: String },
}

/// Active outcome reconstructed purely from canonical append-only `session_events`
/// (zero hidden RAM state; survives restarts, Cold Hibernation, and compaction).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ActiveOutcomeSpec {
    pub outcome_id: String,
    pub outcome_seq: u64,
    pub description: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rubric: Option<OutcomeRubric>,
    pub max_iterations: u64,
    pub current_iteration: u64,
}

/// Official AMA `span.outcome_evaluation_end.result` enum.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum OutcomeResultKind {
    Satisfied,
    NeedsRevision,
    MaxIterationsReached,
    Failed,
    Interrupted,
}

impl OutcomeResultKind {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Satisfied => "satisfied",
            Self::NeedsRevision => "needs_revision",
            Self::MaxIterationsReached => "max_iterations_reached",
            Self::Failed => "failed",
            Self::Interrupted => "interrupted",
        }
    }

    pub const fn is_terminal(self) -> bool {
        !matches!(self, Self::NeedsRevision)
    }

    pub fn parse(raw: &str) -> Option<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "satisfied" | "pass" | "passed" => Some(Self::Satisfied),
            "needs_revision" | "revision" | "unsatisfied" => Some(Self::NeedsRevision),
            "max_iterations_reached" => Some(Self::MaxIterationsReached),
            "failed" | "fail" | "error" => Some(Self::Failed),
            "interrupted" | "cancelled" | "canceled" => Some(Self::Interrupted),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum OutcomeEvidenceKind {
    Command,
    File,
    Trajectory,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct OutcomeEvidenceEntry {
    pub kind: OutcomeEvidenceKind,
    pub target: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub exit_code: Option<i32>,
    pub summary: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum OutcomeEvidenceCompleteness {
    Complete,
    Partial,
}

/// AMA `span.outcome_evaluation_end.usage` summary (attributed strictly to `grader_thread_id`).
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct OutcomeUsageSummary {
    pub input_tokens: u64,
    pub output_tokens: u64,
    #[serde(default)]
    pub cache_creation_input_tokens: u64,
    #[serde(default)]
    pub cache_read_input_tokens: u64,
    #[serde(default)]
    pub cost_picodollars: u64,
}

impl OutcomeUsageSummary {
    pub fn add_step(
        &mut self,
        input_tokens: u64,
        output_tokens: u64,
        cache_creation_input_tokens: u64,
        cache_read_input_tokens: u64,
        cost_picodollars: u64,
    ) {
        self.input_tokens = self.input_tokens.saturating_add(input_tokens);
        self.output_tokens = self.output_tokens.saturating_add(output_tokens);
        self.cache_creation_input_tokens = self
            .cache_creation_input_tokens
            .saturating_add(cache_creation_input_tokens);
        self.cache_read_input_tokens = self
            .cache_read_input_tokens
            .saturating_add(cache_read_input_tokens);
        self.cost_picodollars = self.cost_picodollars.saturating_add(cost_picodollars);
    }

    pub const fn is_zero(&self) -> bool {
        self.input_tokens == 0 && self.output_tokens == 0 && self.cost_picodollars == 0
    }
}

/// Complete durable outcome evaluation record emitted on `span.outcome_evaluation_end`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct OutcomeVerdict {
    pub outcome_id: String,
    pub result: OutcomeResultKind,
    pub iteration: u64,
    pub explanation: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub grader_thread_id: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub evidence: Vec<OutcomeEvidenceEntry>,
    pub completeness: OutcomeEvidenceCompleteness,
    #[serde(default)]
    pub usage: OutcomeUsageSummary,
}

/// Aggregate session outcome projection served by `GET /v1/sessions/:id/outcomes`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct SessionOutcomeSummary {
    pub active_outcome: Option<ActiveOutcomeSpec>,
    pub evaluations: Vec<OutcomeVerdict>,
}

fn parse_rubric_value(raw: &serde_json::Value) -> Option<OutcomeRubric> {
    if let Some(s) = raw.as_str() {
        let trimmed = s.trim();
        if !trimmed.is_empty() {
            return Some(OutcomeRubric::Text {
                content: trimmed.to_string(),
            });
        }
        return None;
    }
    let obj = raw.as_object()?;
    let kind = obj.get("type").and_then(|v| v.as_str()).unwrap_or("text");
    match kind {
        "file" => {
            let file_id = obj
                .get("file_id")
                .or_else(|| obj.get("fileId"))
                .and_then(|v| v.as_str())?
                .trim();
            if file_id.is_empty() {
                None
            } else {
                Some(OutcomeRubric::File {
                    file_id: file_id.to_string(),
                })
            }
        }
        _ => {
            let content = obj
                .get("content")
                .or_else(|| obj.get("text"))
                .and_then(|v| v.as_str())?
                .trim();
            if content.is_empty() {
                None
            } else {
                Some(OutcomeRubric::Text {
                    content: content.to_string(),
                })
            }
        }
    }
}

/// Reconstructs both the active outcome and all historical evaluations purely from
/// canonical primary-thread `session_events` (event-sourced SSoT, zero RAM drift).
pub fn summarize_session_outcomes(events: &[SessionEventRecord]) -> SessionOutcomeSummary {
    let mut active: Option<ActiveOutcomeSpec> = None;
    let mut evaluations: Vec<OutcomeVerdict> = Vec::new();

    for ev in events {
        if ev.thread_id != "main" && ev.thread_id != "sthr_primary" {
            continue;
        }
        match ev.event_type.as_str() {
            "user.define_outcome" => {
                let outcome_id = ev
                    .payload
                    .get("outcome_id")
                    .or_else(|| ev.payload.get("id"))
                    .and_then(|v| v.as_str())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string)
                    .unwrap_or_else(|| ev.event_id.clone());
                let description = ev
                    .payload
                    .get("description")
                    .or_else(|| ev.payload.get("text"))
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .trim()
                    .to_string();
                let rubric = ev.payload.get("rubric").and_then(parse_rubric_value);
                let max_iterations = ev
                    .payload
                    .get("max_iterations")
                    .or_else(|| ev.payload.get("maxIterations"))
                    .and_then(|v| v.as_u64())
                    .unwrap_or(DEFAULT_OUTCOME_MAX_ITERATIONS)
                    .clamp(1, MAX_OUTCOME_ITERATIONS);

                active = Some(ActiveOutcomeSpec {
                    outcome_id,
                    outcome_seq: ev.thread_seq,
                    description,
                    rubric,
                    max_iterations,
                    current_iteration: 0,
                });
            }
            "span.outcome_evaluation_end" => {
                let oid = ev
                    .payload
                    .get("outcome_id")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                let result = ev
                    .payload
                    .get("result")
                    .and_then(|v| v.as_str())
                    .and_then(OutcomeResultKind::parse)
                    .unwrap_or(OutcomeResultKind::Failed);
                let iteration = ev
                    .payload
                    .get("iteration")
                    .and_then(|v| v.as_u64())
                    .unwrap_or(0);
                let explanation = ev
                    .payload
                    .get("explanation")
                    .or_else(|| ev.payload.get("feedback"))
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                let grader_thread_id = ev
                    .payload
                    .get("grader_thread_id")
                    .and_then(|v| v.as_str())
                    .map(str::to_string);
                let evidence = ev
                    .payload
                    .get("evidence")
                    .and_then(|v| serde_json::from_value::<Vec<OutcomeEvidenceEntry>>(v.clone()).ok())
                    .unwrap_or_default();
                let completeness = ev
                    .payload
                    .get("completeness")
                    .and_then(|v| serde_json::from_value::<OutcomeEvidenceCompleteness>(v.clone()).ok())
                    .unwrap_or(OutcomeEvidenceCompleteness::Complete);
                let usage = ev
                    .payload
                    .get("usage")
                    .and_then(|v| serde_json::from_value::<OutcomeUsageSummary>(v.clone()).ok())
                    .unwrap_or_default();

                evaluations.push(OutcomeVerdict {
                    outcome_id: oid.clone(),
                    result,
                    iteration,
                    explanation,
                    grader_thread_id,
                    evidence,
                    completeness,
                    usage,
                });

                if let Some(cur) = active.as_mut()
                    && (oid.is_empty() || cur.outcome_id == oid)
                {
                    if result.is_terminal() {
                        active = None;
                    } else {
                        cur.current_iteration = iteration.saturating_add(1);
                    }
                }
            }
            _ => {}
        }
    }

    SessionOutcomeSummary {
        active_outcome: active,
        evaluations,
    }
}

/// Convenience helper returning the currently active (non-terminal) outcome for a thread.
pub fn extract_active_outcome_from_events(events: &[SessionEventRecord]) -> Option<ActiveOutcomeSpec> {
    summarize_session_outcomes(events).active_outcome
}

/// Normalizes a raw Grader verdict (from `submit_outcome_verdict` tool params or JSON/text
/// response) into a valid AMA `OutcomeVerdict`, enforcing `max_iterations_reached` on exhaustion.
#[allow(clippy::too_many_arguments)]
pub fn finalize_grader_verdict(
    outcome_id: &str,
    iteration: u64,
    max_iterations: u64,
    grader_thread_id: &str,
    submitted_tool_payload: Option<&serde_json::Value>,
    final_text: &str,
    mut evidence: Vec<OutcomeEvidenceEntry>,
    usage: OutcomeUsageSummary,
) -> OutcomeVerdict {
    let parsed_json: Option<serde_json::Value> = submitted_tool_payload.cloned().or_else(|| {
        let trimmed = final_text.trim();
        if trimmed.is_empty() {
            return None;
        }
        if let Ok(v) = serde_json::from_str::<serde_json::Value>(trimmed)
            && v.is_object()
        {
            return Some(v);
        }
        // Extract fenced ```json ... ``` or outermost `{ ... }` object if wrapped in prose.
        let start = trimmed.find('{')?;
        let end = trimmed.rfind('}')?;
        if end > start {
            serde_json::from_str::<serde_json::Value>(&trimmed[start..=end]).ok()
        } else {
            None
        }
    });

    let (raw_result, explanation, completeness) = if let Some(obj) =
        parsed_json.as_ref().and_then(|v| v.as_object())
    {
        let res = obj
            .get("result")
            .or_else(|| obj.get("verdict"))
            .and_then(|v| v.as_str())
            .and_then(OutcomeResultKind::parse)
            .unwrap_or(OutcomeResultKind::Failed);
        let exp = obj
            .get("explanation")
            .or_else(|| obj.get("feedback"))
            .or_else(|| obj.get("reason"))
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim()
            .to_string();
        let comp = obj
            .get("completeness")
            .and_then(|v| serde_json::from_value::<OutcomeEvidenceCompleteness>(v.clone()).ok())
            .unwrap_or({
                if evidence.is_empty() {
                    OutcomeEvidenceCompleteness::Partial
                } else {
                    OutcomeEvidenceCompleteness::Complete
                }
            });
        if let Some(extra_ev) = obj
            .get("evidence")
            .and_then(|v| serde_json::from_value::<Vec<OutcomeEvidenceEntry>>(v.clone()).ok())
        {
            for entry in extra_ev {
                if evidence.len() < 32 {
                    evidence.push(entry);
                }
            }
        }
        (
            res,
            if exp.is_empty() {
                "Outcome evaluated by independent grader.".to_string()
            } else {
                exp
            },
            comp,
        )
    } else {
        (
            OutcomeResultKind::Failed,
            format!(
                "Independent grader did not return a structured verdict (got: {})",
                truncate_chars(final_text.trim(), 240)
            ),
            OutcomeEvidenceCompleteness::Partial,
        )
    };

    // Enforce bounded revision iterations (`INV-S16`): final `needs_revision` becomes `max_iterations_reached`.
    let normalized_result = match raw_result {
        OutcomeResultKind::NeedsRevision if iteration.saturating_add(1) >= max_iterations.max(1) => {
            OutcomeResultKind::MaxIterationsReached
        }
        other => other,
    };

    OutcomeVerdict {
        outcome_id: outcome_id.to_string(),
        result: normalized_result,
        iteration,
        explanation,
        grader_thread_id: Some(grader_thread_id.to_string()),
        evidence,
        completeness,
        usage,
    }
}

/// Builds the independent Grader prompt for a read-only child thread (`depth = 1`).
pub fn build_outcome_grader_prompt(
    spec: &ActiveOutcomeSpec,
    resolved_rubric: Option<&str>,
    parent_events: &[SessionEventRecord],
) -> String {
    let mut trajectory_lines = Vec::new();
    for ev in parent_events.iter().rev().take(24).rev() {
        match ev.event_type.as_str() {
            "user.message" | "user.outcome_revision" => {
                if let Some(t) = ev.payload.get("text").and_then(|v| v.as_str()) {
                    trajectory_lines.push(format!("[{}] {}", ev.event_type, truncate_chars(t, 300)));
                }
            }
            "agent.message" => {
                let t = ev
                    .payload
                    .get("content")
                    .and_then(|c| c.get("text").or(Some(c)))
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                if !t.is_empty() {
                    trajectory_lines.push(format!("[agent.message] {}", truncate_chars(t, 400)));
                }
            }
            "agent.tool_use" => {
                let name = ev
                    .payload
                    .get("name")
                    .and_then(|v| v.as_str())
                    .unwrap_or("tool");
                trajectory_lines.push(format!("[agent.tool_use] {name}"));
            }
            "agent.tool_result" => {
                let name = ev
                    .payload
                    .get("name")
                    .and_then(|v| v.as_str())
                    .unwrap_or("tool");
                trajectory_lines.push(format!("[agent.tool_result] {name}"));
            }
            _ => {}
        }
    }

    let rubric_section = match resolved_rubric {
        Some(r) if !r.trim().is_empty() => format!("\n\n## Evaluation Rubric\n{}", r.trim()),
        _ => String::new(),
    };

    format!(
        "You are an independent read-only Outcome Grader running on an isolated evaluation thread \
         (iteration {iter} of {max_iter}).\n\
         Do NOT trust the primary agent's self-report alone — verify the workspace directly using \
         `list_dir`, `read_file`, and zero-side-effect `verify_command` (which runs in an ephemeral CoW snapshot), \
         then call `submit_outcome_verdict` with `result` (`satisfied` | `needs_revision` | `failed`) and a concrete `explanation`.\n\n\
         ## Target Outcome ({oid})\n\
         {desc}{rubric}\n\n\
         ## Recent Primary Thread Trajectory\n\
         {traj}",
        iter = spec.current_iteration + 1,
        max_iter = spec.max_iterations,
        oid = spec.outcome_id,
        desc = spec.description,
        rubric = rubric_section,
        traj = if trajectory_lines.is_empty() {
            "(no trajectory events recorded)".to_string()
        } else {
            trajectory_lines.join("\n")
        },
    )
}

/// Returns the read-only Grader tool schemas injected into `Belief.projected_context["grader_tools"]`.
pub fn outcome_grader_tool_schemas() -> Vec<serde_json::Value> {
    vec![
        serde_json::json!({
            "name": VERIFY_COMMAND_TOOL_NAME,
            "description": "Run a verification command (e.g. tests or diff) inside an ephemeral copy-on-write snapshot of the workspace. Any writes inside the snapshot are discarded immediately; the real workspace is never mutated.",
            "input_schema": {
                "type": "object",
                "properties": {
                    "command": { "type": "string", "description": "Shell verification command to execute inside the ephemeral CoW snapshot" }
                },
                "required": ["command"]
            }
        }),
        serde_json::json!({
            "name": SUBMIT_OUTCOME_VERDICT_TOOL_NAME,
            "description": "Submit the final structured outcome evaluation verdict (`satisfied`, `needs_revision`, or `failed`) after inspecting workspace evidence.",
            "input_schema": {
                "type": "object",
                "properties": {
                    "result": {
                        "type": "string",
                        "enum": ["satisfied", "needs_revision", "failed"]
                    },
                    "explanation": {
                        "type": "string",
                        "description": "Concise evidence-backed justification (or actionable revision instructions when needs_revision)"
                    },
                    "completeness": {
                        "type": "string",
                        "enum": ["complete", "partial"]
                    }
                },
                "required": ["result", "explanation"]
            }
        }),
    ]
}

/// Online Runtime Verification (RV) check against compiled `outcome_evaluation_v1` ILVM core
/// verifying `INV-S16` before emitting a start/end evaluation span.
pub fn verify_outcome_evaluation_rv(
    iteration: u64,
    max_iterations: u64,
    parent_authority_valid: bool,
    grader_is_readonly: bool,
    workspace_mutated: bool,
    double_billed: bool,
) -> Result<(), String> {
    if !parent_authority_valid {
        return Err("INV-S16: parent lease authority lost — stale outcome verdict forbidden".to_string());
    }
    if !grader_is_readonly || workspace_mutated {
        return Err("INV-S16: outcome grader must execute strictly ReadOnly with zero workspace mutation".to_string());
    }
    if double_billed {
        return Err("INV-S16: grader usage must be attributed strictly to grader_thread_id (zero double-billing)".to_string());
    }
    if iteration >= max_iterations.max(1) {
        return Err(format!(
            "INV-S16: outcome iteration {iteration} reached max_iterations {max_iterations}"
        ));
    }
    let mut machine = out_ilvm::Machine::new();
    let _ = machine.step(out_ilvm::Input::StartDefineOutcome);
    let _ = machine.step(out_ilvm::Input::StartStartGradingOnTerminate);
    let _ = machine.step(out_ilvm::Input::Resume(
        out_ilvm::EffectOutcome::CommitEvalStartOk(true),
    ));
    let _ = machine.step(out_ilvm::Input::StartGraderReadonlyInspect);
    let _ = machine.step(out_ilvm::Input::Resume(
        out_ilvm::EffectOutcome::ExecuteGraderInspectOk(true),
    ));
    let _ = machine.step(out_ilvm::Input::StartFinishGraderSatisfied);
    let _ = machine.step(out_ilvm::Input::Resume(
        out_ilvm::EffectOutcome::CommitEvalEndOk(true),
    ));
    out_ilvm::check_state_invariants(&machine.state).map_err(|(id, msg)| format!("{id}: {msg}"))
}

fn truncate_chars(s: &str, max_chars: usize) -> String {
    let mut iter = s.chars();
    let prefix: String = iter.by_ref().take(max_chars).collect();
    if iter.next().is_some() {
        format!("{prefix}…")
    } else {
        prefix
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn mk_ev(seq: u64, thread_id: &str, event_type: &str, payload: serde_json::Value) -> SessionEventRecord {
        SessionEventRecord {
            workspace_id: "default".to_string(),
            session_id: "sess_1".to_string(),
            thread_id: thread_id.to_string(),
            thread_seq: seq,
            event_id: format!("ev_{seq}"),
            event_type: event_type.to_string(),
            dedupe_key: None,
            payload,
            created_at_ms: 1000 + seq as i64,
        }
    }

    #[test]
    fn outcome_evaluation_ilvm_anti_vacuity_catches_stale_authority_and_grader_mutation() {
        assert!(verify_outcome_evaluation_rv(0, 3, true, true, false, false).is_ok());

        // Anti-vacuity 1: ILVM machine catches grader workspace mutation directly
        let mut mutated = out_ilvm::OutcomeEvaluation::initial();
        mutated.workspace_mutated_by_grader = true;
        assert_eq!(
            out_ilvm::check_state_invariants(&mutated).map_err(|(id, _)| id),
            Err("INV_OUT_GRADER_ISOLATED_AND_READONLY")
        );

        // Anti-vacuity 2: ILVM machine catches double-billing directly
        let mut dbl = out_ilvm::OutcomeEvaluation::initial();
        dbl.double_billed = true;
        assert_eq!(
            out_ilvm::check_state_invariants(&dbl).map_err(|(id, _)| id),
            Err("INV_OUT_GRADER_ISOLATED_AND_READONLY")
        );

        // Anti-vacuity 3: ILVM machine catches stale parent authority leaving active outcome open
        let mut stale = out_ilvm::OutcomeEvaluation::initial();
        stale.active_outcome = true;
        stale.parent_authority_valid = false;
        assert_eq!(
            out_ilvm::check_state_invariants(&stale).map_err(|(id, _)| id),
            Err("INV_OUT_SPAN_PAIRING_AND_AUTHORITY")
        );

        // Anti-vacuity 4: RV rejects stale authority, non-readonly grader, and double-billing
        assert!(verify_outcome_evaluation_rv(0, 3, false, true, false, false).is_err());
        assert!(verify_outcome_evaluation_rv(0, 3, true, false, false, false).is_err());
        assert!(verify_outcome_evaluation_rv(0, 3, true, true, true, false).is_err());
        assert!(verify_outcome_evaluation_rv(0, 3, true, true, false, true).is_err());
    }

    #[test]
    fn event_sourced_outcome_projection_tracks_revisions_and_clears_on_terminal() {
        let events = vec![
            mk_ev(
                1,
                "main",
                "user.define_outcome",
                serde_json::json!({
                    "outcome_id": "out_1",
                    "description": "All tests pass",
                    "rubric": { "type": "text", "content": "Check cargo test" },
                    "max_iterations": 2
                }),
            ),
            mk_ev(
                2,
                "main",
                "span.outcome_evaluation_end",
                serde_json::json!({
                    "outcome_id": "out_1",
                    "result": "needs_revision",
                    "iteration": 0,
                    "explanation": "Missing edge case test"
                }),
            ),
        ];

        let summary = summarize_session_outcomes(&events);
        let active = summary.active_outcome.expect("outcome stays active after needs_revision");
        assert_eq!(active.outcome_id, "out_1");
        assert_eq!(active.current_iteration, 1);
        assert_eq!(active.max_iterations, 2);
        assert_eq!(summary.evaluations.len(), 1);

        // Next iteration at max_iterations=2 normalizes `needs_revision` -> `max_iterations_reached`
        let verdict = finalize_grader_verdict(
            "out_1",
            1,
            2,
            "eval_out_1_i1",
            Some(&serde_json::json!({
                "result": "needs_revision",
                "explanation": "Still failing"
            })),
            "",
            vec![],
            OutcomeUsageSummary::default(),
        );
        assert_eq!(verdict.result, OutcomeResultKind::MaxIterationsReached);

        let mut events2 = events;
        events2.push(mk_ev(
            3,
            "main",
            "span.outcome_evaluation_end",
            serde_json::json!({
                "outcome_id": "out_1",
                "result": "max_iterations_reached",
                "iteration": 1,
                "explanation": "Still failing"
            }),
        ));
        let summary2 = summarize_session_outcomes(&events2);
        assert!(summary2.active_outcome.is_none());
        assert_eq!(summary2.evaluations.len(), 2);
    }
}
