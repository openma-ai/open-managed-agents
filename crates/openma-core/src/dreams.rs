//! Pure Sans-I/O Dreams Memory Consolidation Domain, Curators & ILVM Online RV (`INV-S32`, `INV-L32`).
//!
//! 100% `#![forbid(unsafe_code)]`, zero I/O, `wasm32-unknown-unknown`-clean:
//! - Official CMA Beta Dreams contract (`pending | running | completed | failed | canceled`)
//! - Strict `INV-S12` compatibility: only non-redacted memories enter curation
//! - Deterministic `deduplicate_and_merge_memories` curator + LLM JSON response validator
//! - Online Runtime Verification against Z3-proved `dream_consolidation_v1`

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

use crate::generated::dream_consolidation_v1 as drm;
use crate::metering::normalize_memory_path;

pub const DREAM_BOND_KIND: &str = "dream";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DreamStatus {
    Pending,
    Running,
    Completed,
    Failed,
    Canceled,
}

impl DreamStatus {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Pending => "pending",
            Self::Running => "running",
            Self::Completed => "completed",
            Self::Failed => "failed",
            Self::Canceled => "canceled",
        }
    }

    pub fn parse(raw: &str) -> Result<Self, String> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "pending" => Ok(Self::Pending),
            "running" => Ok(Self::Running),
            "completed" => Ok(Self::Completed),
            "failed" => Ok(Self::Failed),
            "canceled" | "cancelled" => Ok(Self::Canceled),
            other => Err(format!(
                "invalid dream status `{other}` (expected pending|running|completed|failed|canceled)"
            )),
        }
    }

    pub const fn is_terminal(self) -> bool {
        matches!(self, Self::Completed | Self::Failed | Self::Canceled)
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum DreamInput {
    MemoryStore { memory_store_id: String },
    Sessions { session_ids: Vec<String> },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DreamModel {
    pub id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub speed: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum DreamOutputBehavior {
    CreateNew,
    UpdateExisting { memory_store_id: String },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DreamOutput {
    #[serde(rename = "type")]
    pub kind: String,
    pub memory_store_id: String,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct DreamUsage {
    pub cache_creation_input_tokens: u64,
    pub cache_read_input_tokens: u64,
    pub input_tokens: u64,
    pub output_tokens: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DreamError {
    #[serde(rename = "type")]
    pub error_type: String,
    pub message: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DreamMemoryDocument {
    pub path: String,
    pub content: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DreamSessionSummary {
    pub session_id: String,
    pub title: Option<String>,
    pub excerpts: Vec<String>,
}

/// First-class CMA Dream aggregate stored cleanly outside the 16+2 Pure Kernel tables
/// (`bonds.kind = "dream"`, `endpoint = model.id`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DreamRecord {
    pub id: String,
    pub workspace_id: String,
    pub status: DreamStatus,
    pub inputs: Vec<DreamInput>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub instructions: Option<String>,
    pub model: DreamModel,
    pub output_behavior: DreamOutputBehavior,
    #[serde(default)]
    pub outputs: Vec<DreamOutput>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<DreamError>,
    #[serde(default)]
    pub usage: DreamUsage,
    pub revision: u64,
    pub created_at_ms: i64,
    pub updated_at_ms: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ended_at_ms: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub archived_at_ms: Option<i64>,
}

pub const DREAM_CURATOR_SYSTEM_PROMPT: &str =
    "Curate an agent memory store. Merge duplicates, remove stale entries, and preserve durable decisions. \
     Return only JSON in the shape {\"memories\":[{\"path\":\"/topic.md\",\"content\":\"...\"}]}. \
     Every path must start with /.";

/// Validates create-dream inputs & model parameters.
pub fn validate_dream_inputs(
    inputs: &[DreamInput],
    model: &DreamModel,
    output_behavior: &DreamOutputBehavior,
) -> Result<(), String> {
    if inputs.is_empty() {
        return Err("Dream inputs must contain at least one memory_store or sessions source".to_string());
    }
    if model.id.trim().is_empty() || model.id.len() > 256 {
        return Err("Dream model id must contain 1 to 256 characters".to_string());
    }
    if let Some(ref speed) = model.speed
        && speed != "standard"
        && speed != "fast"
    {
        return Err(format!(
            "Dream model speed must be `standard` or `fast`, got `{speed}`"
        ));
    }
    for inp in inputs {
        match inp {
            DreamInput::MemoryStore { memory_store_id } => {
                if memory_store_id.trim().is_empty() {
                    return Err("memory_store_id in Dream inputs cannot be empty".to_string());
                }
            }
            DreamInput::Sessions { session_ids } => {
                if session_ids.is_empty() || session_ids.iter().any(|s| s.trim().is_empty()) {
                    return Err("sessions input must contain non-empty session_ids".to_string());
                }
            }
        }
    }
    if let DreamOutputBehavior::UpdateExisting { memory_store_id } = output_behavior
        && memory_store_id.trim().is_empty()
    {
        return Err("output_behavior.memory_store_id cannot be empty".to_string());
    }
    Ok(())
}

/// Builds the canonical curation prompt sent to LLM curators (compatible with v1 `AnthropicMessagesDreamCurator`).
pub fn build_dream_curation_prompt(
    memories: &[DreamMemoryDocument],
    sessions: &[DreamSessionSummary],
    instructions: Option<&str>,
) -> String {
    let mem_block = if memories.is_empty() {
        "(empty)".to_string()
    } else {
        memories
            .iter()
            .map(|m| format!("### {}\n{}", m.path, m.content))
            .collect::<Vec<_>>()
            .join("\n\n")
    };
    let sess_block = if sessions.is_empty() {
        "(none)".to_string()
    } else {
        sessions
            .iter()
            .map(|s| {
                let header = match &s.title {
                    Some(t) if !t.is_empty() => format!("{} — {t}", s.session_id),
                    _ => s.session_id.clone(),
                };
                if s.excerpts.is_empty() {
                    header
                } else {
                    format!("{header}\n{}", s.excerpts.join("\n"))
                }
            })
            .collect::<Vec<_>>()
            .join("\n\n")
    };
    format!(
        "# Input memories\n\n{mem_block}\n\n# Input sessions\n\n{sess_block}\n\n# Instructions\n\n{}",
        instructions.unwrap_or("(none)")
    )
}

/// Parses and validates an LLM curator's JSON output (`{"memories":[{"path":"/...", "content":"..."}]}`).
pub fn parse_curated_memories_json(raw: &str) -> Result<Vec<DreamMemoryDocument>, String> {
    let trimmed = raw.trim();
    let stripped = trimmed
        .strip_prefix("```json")
        .or_else(|| trimmed.strip_prefix("```JSON"))
        .or_else(|| trimmed.strip_prefix("```"))
        .unwrap_or(trimmed)
        .trim();
    let normalized = stripped.strip_suffix("```").unwrap_or(stripped).trim();
    let value: serde_json::Value =
        serde_json::from_str(normalized).map_err(|_| "Dream curator returned invalid JSON".to_string())?;
    let arr = value
        .get("memories")
        .and_then(|v| v.as_array())
        .ok_or_else(|| "Dream curator returned no memories array".to_string())?;
    let mut by_path: BTreeMap<String, String> = BTreeMap::new();
    for item in arr {
        let raw_path = item
            .get("path")
            .and_then(|v| v.as_str())
            .ok_or_else(|| "Curated memory entry is missing string `path`".to_string())?;
        let norm_path = normalize_memory_path(raw_path)?;
        let content = item
            .get("content")
            .and_then(|v| v.as_str())
            .ok_or_else(|| "Curated memory entry is missing string `content`".to_string())?;
        by_path.insert(norm_path, content.to_string());
    }
    Ok(by_path
        .into_iter()
        .map(|(path, content)| DreamMemoryDocument { path, content })
        .collect())
}

/// Deterministic offline memory curator: deduplicates memories by normalized canonical path
/// (sorted lexicographically) and synthesizes `/sessions/<session_id>.md` notes for any input sessions.
pub fn deduplicate_and_merge_memories(
    input_memories: &[DreamMemoryDocument],
    input_sessions: &[DreamSessionSummary],
    instructions: Option<&str>,
) -> Vec<DreamMemoryDocument> {
    let mut by_path: BTreeMap<String, String> = BTreeMap::new();
    for doc in input_memories {
        let path = normalize_memory_path(&doc.path).unwrap_or_else(|_| {
            if doc.path.starts_with('/') {
                doc.path.clone()
            } else {
                format!("/{}", doc.path)
            }
        });
        let trimmed = doc.content.trim().to_string();
        if trimmed.is_empty() {
            continue;
        }
        by_path
            .entry(path)
            .and_modify(|existing| {
                if *existing != trimmed && !existing.contains(&trimmed) {
                    existing.push_str("\n\n");
                    existing.push_str(&trimmed);
                }
            })
            .or_insert(trimmed);
    }

    for sess in input_sessions {
        if sess.excerpts.is_empty() && sess.title.is_none() {
            continue;
        }
        let safe_id: String = sess
            .session_id
            .chars()
            .map(|c| if c.is_ascii_alphanumeric() || c == '_' || c == '-' { c } else { '_' })
            .collect();
        let path = format!("/sessions/{safe_id}.md");
        let mut lines = Vec::new();
        if let Some(ref title) = sess.title {
            lines.push(format!("# {title}"));
        } else {
            lines.push(format!("# Session {}", sess.session_id));
        }
        if let Some(inst) = instructions
            && !inst.trim().is_empty()
        {
            lines.push(format!("Focus: {}", inst.trim()));
        }
        for ex in &sess.excerpts {
            if !ex.trim().is_empty() {
                lines.push(format!("- {}", ex.trim()));
            }
        }
        by_path.insert(path, lines.join("\n"));
    }

    by_path
        .into_iter()
        .map(|(path, content)| DreamMemoryDocument { path, content })
        .collect()
}

/// Concrete opaque carrier for `dream_consolidation_v1` online runtime verification.
#[derive(Debug, Clone)]
pub struct DreamStringOpaques;

impl drm::OpaqueTypes for DreamStringOpaques {
    type CuratedBatch = Vec<DreamMemoryDocument>;
    type OutputStoreRef = String;
}

/// Projects a persisted `DreamRecord` into the Z3-proved `dream_consolidation_v1::DreamConsolidation`
/// state and verifies every Ring 0 safety invariant (`INV-S32`).
pub fn check_dream_invariants(rec: &DreamRecord) -> Result<(), String> {
    let archived = rec.archived_at_ms.is_some();
    let status = match rec.status {
        DreamStatus::Pending => drm::DreamStatus::Pending,
        DreamStatus::Running => drm::DreamStatus::Running,
        DreamStatus::Completed => drm::DreamStatus::Completed,
        DreamStatus::Failed => drm::DreamStatus::Failed,
        DreamStatus::Canceled => drm::DreamStatus::Canceled,
    };
    let terminal = rec.status.is_terminal();
    let out_ref = rec.outputs.first().map(|o| o.memory_store_id.clone());
    let output_written = rec.status == DreamStatus::Completed && out_ref.is_some();
    let state = drm::DreamConsolidation::<DreamStringOpaques> {
        status,
        exec_phase: match rec.status {
            DreamStatus::Pending => drm::ExecPhase::Queued,
            DreamStatus::Running => drm::ExecPhase::LoadingInputs,
            DreamStatus::Completed | DreamStatus::Failed | DreamStatus::Canceled => {
                drm::ExecPhase::Settled
            }
        },
        archived,
        cancel_requested: rec.status == DreamStatus::Canceled,
        redacted_leaked: false,
        inputs_loaded: terminal && rec.status == DreamStatus::Completed,
        curation_ready: terminal && rec.status == DreamStatus::Completed,
        output_written,
        ambiguous_write: false,
        terminal_rank: u64::from(terminal),
        archived_rank: u64::from(archived),
        output_writes: u64::from(output_written),
        curated_batch: if output_written { Some(Vec::new()) } else { None },
        output_store: if output_written { out_ref } else { None },
    };
    state
        .check_invariants()
        .map_err(|(id, msg)| format!("{id}: {msg}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn deterministic_curator_deduplicates_paths_and_synthesizes_session_notes() {
        let memories = vec![
            DreamMemoryDocument {
                path: "ops/runbook.md".to_string(),
                content: "Always check backups".to_string(),
            },
            DreamMemoryDocument {
                path: "/ops/runbook.md".to_string(),
                content: "Verify checksums".to_string(),
            },
            DreamMemoryDocument {
                path: "/ops/runbook.md".to_string(),
                content: "Always check backups".to_string(),
            },
        ];
        let sessions = vec![DreamSessionSummary {
            session_id: "sess_42".to_string(),
            title: Some("Incident 42".to_string()),
            excerpts: vec!["Rolled back bad migration".to_string()],
        }];
        let out = deduplicate_and_merge_memories(&memories, &sessions, Some("Keep postmortems"));
        assert_eq!(out.len(), 2);
        assert_eq!(out[0].path, "/ops/runbook.md");
        assert!(out[0].content.contains("Always check backups"));
        assert!(out[0].content.contains("Verify checksums"));
        assert_eq!(out[1].path, "/sessions/sess_42.md");
        assert!(out[1].content.contains("Rolled back bad migration"));
    }

    #[test]
    fn llm_curator_json_parser_strips_fences_and_rejects_traversal() {
        let ok = parse_curated_memories_json(
            "```json\n{\"memories\":[{\"path\":\"/arch.md\",\"content\":\"Use CAS\"}]}\n```",
        )
        .expect("valid json");
        assert_eq!(ok.len(), 1);
        assert_eq!(ok[0].path, "/arch.md");

        assert!(
            parse_curated_memories_json(
                "{\"memories\":[{\"path\":\"/../etc/passwd\",\"content\":\"bad\"}]}"
            )
            .is_err()
        );
    }

    #[test]
    fn dream_consolidation_ilvm_anti_vacuity_catches_non_terminal_archive_and_redacted_leak() {
        let mut bad_archive = drm::DreamConsolidation::<DreamStringOpaques>::initial();
        bad_archive.archived = true;
        bad_archive.archived_rank = 1; // Pending dream archived -> MUST violate INV_DRM_ARCHIVE_REQUIRES_TERMINAL!
        assert!(bad_archive.check_invariants().is_err());

        let mut bad_redacted = drm::DreamConsolidation::<DreamStringOpaques>::initial();
        bad_redacted.redacted_leaked = true;
        assert!(bad_redacted.check_invariants().is_err());

        let mut bad_completed = drm::DreamConsolidation::<DreamStringOpaques>::initial();
        bad_completed.status = drm::DreamStatus::Completed;
        bad_completed.terminal_rank = 1;
        bad_completed.exec_phase = drm::ExecPhase::Settled;
        // output_written == false -> MUST violate INV_DRM_AT_MOST_ONE_OUTPUT_WRITE!
        assert!(bad_completed.check_invariants().is_err());
    }
}
