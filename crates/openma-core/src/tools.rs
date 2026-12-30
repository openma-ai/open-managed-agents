//! Pure Sans-I/O SOTA Agent Tool Kernels & Lossless Output Spill-to-File Policy (Ring 1).
//!
//! 100% `#![forbid(unsafe_code)]`, zero I/O, deterministic, `wasm32`-clean — shared identically
//! across native `openma-host` / `openma-bond-env-local` and Cloudflare Workers / Vercel Serverless
//! via `openma_wasm.wasm`.
//!
//! Provides:
//! - **Lossless Spill-to-File (`evaluate_tool_output_spill`)**: oversized tool outputs (>8 KiB or
//!   >200 lines) are never destructively middle-truncated; the full UTF-8 content is spilled to a
//!   > sandbox file while the LLM receives a compact head+tail preview + actionable file pointer.
//! - **Line-Range File Reader (`slice_file_lines`)**: 1-indexed inclusive `start_line`/`end_line`
//!   slicing and automatic bounded previews for huge files.
//! - **Surgical Exact Edit (`apply_exact_edit`)**: uniqueness-checked `old_string -> new_string`
//!   with match line numbers on ambiguity and opt-in `replace_all`.
//! - **Atomic Multi-File Patch Engine (`parse_patch`, `apply_patch_to_files`)**: supports both
//!   Codex `*** Begin Patch` (`Update File` / `Add File` / `Delete File`) and standard Unified Diff
//!   (`--- a/...` / `+++ b/...` `@@ ... @@`) with validate-all-before-write semantics.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

pub const DEFAULT_SPILL_MAX_INLINE_CHARS: usize = 8_192;
pub const DEFAULT_SPILL_MAX_INLINE_LINES: usize = 200;
pub const DEFAULT_SPILL_PREVIEW_HEAD_CHARS: usize = 1_536;
pub const DEFAULT_SPILL_PREVIEW_TAIL_CHARS: usize = 1_536;

/// Configurable policy governing when tool outputs spill losslessly to a sandbox file.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ToolOutputSpillPolicy {
    #[serde(default = "default_max_inline_chars")]
    pub max_inline_chars: usize,
    #[serde(default = "default_max_inline_lines")]
    pub max_inline_lines: usize,
    #[serde(default = "default_preview_head_chars")]
    pub preview_head_chars: usize,
    #[serde(default = "default_preview_tail_chars")]
    pub preview_tail_chars: usize,
}

const fn default_max_inline_chars() -> usize {
    DEFAULT_SPILL_MAX_INLINE_CHARS
}
const fn default_max_inline_lines() -> usize {
    DEFAULT_SPILL_MAX_INLINE_LINES
}
const fn default_preview_head_chars() -> usize {
    DEFAULT_SPILL_PREVIEW_HEAD_CHARS
}
const fn default_preview_tail_chars() -> usize {
    DEFAULT_SPILL_PREVIEW_TAIL_CHARS
}

impl Default for ToolOutputSpillPolicy {
    fn default() -> Self {
        Self {
            max_inline_chars: DEFAULT_SPILL_MAX_INLINE_CHARS,
            max_inline_lines: DEFAULT_SPILL_MAX_INLINE_LINES,
            preview_head_chars: DEFAULT_SPILL_PREVIEW_HEAD_CHARS,
            preview_tail_chars: DEFAULT_SPILL_PREVIEW_TAIL_CHARS,
        }
    }
}

/// Pure spill decision returned to the Ring 3 / Outer Bond executor.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum ToolOutputSpillDecision {
    Inline {
        text: String,
        nul_sanitized: bool,
        total_bytes: usize,
        total_chars: usize,
        total_lines: usize,
    },
    SpillToFile {
        output_file: String,
        full_content: String,
        preview: String,
        nul_sanitized: bool,
        total_bytes: usize,
        total_chars: usize,
        total_lines: usize,
    },
}

/// Strips literal NUL (`\0`) bytes (rejected by PostgreSQL UTF-8 TEXT / JSONB, Issue #776).
pub fn sanitize_nul_bytes(raw: &str) -> (String, bool) {
    if !raw.contains('\0') {
        return (raw.to_string(), false);
    }
    let clean: String = raw.chars().filter(|&c| c != '\0').collect();
    (clean, true)
}

/// Builds a deterministic, traversal-proof spill filename for a tool call ID (`<id>.txt`).
pub fn sanitize_spill_filename(call_id: &str) -> String {
    let mut out = String::with_capacity(call_id.len().min(96) + 4);
    for ch in call_id.chars() {
        if ch.is_ascii_alphanumeric() || ch == '_' || ch == '-' {
            out.push(ch);
        } else {
            out.push('_');
        }
        if out.len() >= 96 {
            break;
        }
    }
    if out.is_empty() {
        out.push_str("tool_output");
    }
    out.push_str(".txt");
    out
}

fn count_lines(text: &str) -> usize {
    if text.is_empty() {
        return 0;
    }
    text.split('\n').count()
}

fn take_head_chars(s: &str, max_chars: usize) -> &str {
    if max_chars == 0 {
        return "";
    }
    match s.char_indices().nth(max_chars) {
        Some((byte_idx, _)) => &s[..byte_idx],
        None => s,
    }
}

fn take_tail_chars(s: &str, max_chars: usize) -> &str {
    if max_chars == 0 {
        return "";
    }
    let total = s.chars().count();
    if total <= max_chars {
        return s;
    }
    let skip = total - max_chars;
    match s.char_indices().nth(skip) {
        Some((byte_idx, _)) => &s[byte_idx..],
        None => s,
    }
}

/// Evaluates whether a raw tool output stays inline or spills losslessly to `spill_dir/<call_id>.txt`.
pub fn evaluate_tool_output_spill(
    raw: &str,
    call_id: &str,
    spill_dir: &str,
    policy: &ToolOutputSpillPolicy,
) -> ToolOutputSpillDecision {
    let (clean, nul_sanitized) = sanitize_nul_bytes(raw);
    let total_bytes = clean.len();
    let total_chars = clean.chars().count();
    let total_lines = count_lines(&clean);

    if total_chars <= policy.max_inline_chars && total_lines <= policy.max_inline_lines {
        return ToolOutputSpillDecision::Inline {
            text: clean,
            nul_sanitized,
            total_bytes,
            total_chars,
            total_lines,
        };
    }

    let trimmed_dir = spill_dir.trim_end_matches('/');
    let fname = sanitize_spill_filename(call_id);
    let output_file = if trimmed_dir.is_empty() {
        fname
    } else {
        format!("{trimmed_dir}/{fname}")
    };

    let head = take_head_chars(&clean, policy.preview_head_chars);
    let tail = take_tail_chars(&clean, policy.preview_tail_chars);
    let preview = format!(
        "{head}\n... [offloaded full output ({total_bytes} bytes, {total_lines} lines) to {output_file} — use read_file(path={output_file:?}, start_line=..., end_line=...) or grep_search to inspect] ...\n{tail}"
    );

    ToolOutputSpillDecision::SpillToFile {
        output_file,
        full_content: clean,
        preview,
        nul_sanitized,
        total_bytes,
        total_chars,
        total_lines,
    }
}

/// Result of slicing/previewing a text file for `read_file`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FileReadSlice {
    pub content: String,
    pub total_bytes: usize,
    pub total_lines: usize,
    pub start_line: usize,
    pub end_line: usize,
    pub truncated: bool,
    pub nul_sanitized: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub hint: Option<String>,
}

/// Reads either an explicit 1-indexed inclusive `[start_line, end_line]` range (formatted with
/// line numbers) or the whole file (auto-windowed cleanly when larger than `policy` thresholds).
pub fn slice_file_lines(
    raw_content: &str,
    path_display: &str,
    start_line: Option<usize>,
    end_line: Option<usize>,
    policy: &ToolOutputSpillPolicy,
) -> FileReadSlice {
    let (clean, nul_sanitized) = sanitize_nul_bytes(raw_content);
    let total_bytes = clean.len();
    let lines: Vec<&str> = if clean.is_empty() {
        Vec::new()
    } else {
        clean.split('\n').collect()
    };
    let total_lines = lines.len();

    if start_line.is_none() && end_line.is_none() {
        let total_chars = clean.chars().count();
        if total_chars <= policy.max_inline_chars && total_lines <= policy.max_inline_lines {
            return FileReadSlice {
                content: clean,
                total_bytes,
                total_lines,
                start_line: usize::from(total_lines > 0),
                end_line: total_lines,
                truncated: false,
                nul_sanitized,
                hint: None,
            };
        }
        // File already lives on disk: return line-numbered head+tail window instead of duplicating it.
        let head_lines = 80.min(total_lines);
        let tail_lines = 40.min(total_lines.saturating_sub(head_lines));
        let mut buf = String::new();
        for (i, line) in lines.iter().take(head_lines).enumerate() {
            buf.push_str(&format!("{:>4}| {line}\n", i + 1));
        }
        let omitted = total_lines.saturating_sub(head_lines + tail_lines);
        buf.push_str(&format!(
            "... [{omitted} lines omitted; total {total_lines} lines / {total_bytes} bytes in {path_display} — call read_file(path={path_display:?}, start_line=..., end_line=...) or grep_search] ...\n"
        ));
        let tail_start = total_lines.saturating_sub(tail_lines);
        for (offset, line) in lines[tail_start..].iter().enumerate() {
            buf.push_str(&format!("{:>4}| {line}\n", tail_start + offset + 1));
        }
        let max_preview = policy.max_inline_chars.max(4096);
        let bounded = if buf.chars().count() > max_preview {
            let h = take_head_chars(&buf, max_preview / 2);
            let t = take_tail_chars(&buf, max_preview / 2);
            format!("{h}\n... [line window bounded; specify narrower start_line..end_line] ...\n{t}")
        } else {
            buf
        };
        return FileReadSlice {
            content: bounded,
            total_bytes,
            total_lines,
            start_line: 1,
            end_line: total_lines,
            truncated: true,
            nul_sanitized,
            hint: Some(format!(
                "File has {total_lines} lines ({total_bytes} bytes). Use read_file with start_line and end_line to inspect specific ranges."
            )),
        };
    }

    if total_lines == 0 {
        return FileReadSlice {
            content: String::new(),
            total_bytes: 0,
            total_lines: 0,
            start_line: 0,
            end_line: 0,
            truncated: false,
            nul_sanitized,
            hint: None,
        };
    }

    let req_start = start_line.unwrap_or(1).max(1).min(total_lines);
    let default_span = policy.max_inline_lines.max(100);
    let req_end = end_line
        .unwrap_or_else(|| req_start.saturating_add(default_span - 1))
        .max(req_start)
        .min(total_lines);

    let max_slice_chars = policy.max_inline_chars.saturating_mul(2).max(8_192);
    let mut buf = String::new();
    let mut actual_end = req_start;
    let mut truncated = false;
    for line_no in req_start..=req_end {
        let formatted = format!("{:>4}| {}\n", line_no, lines[line_no - 1]);
        if !buf.is_empty() && buf.chars().count() + formatted.chars().count() > max_slice_chars {
            truncated = true;
            break;
        }
        buf.push_str(&formatted);
        actual_end = line_no;
    }

    let hint = if truncated {
        Some(format!(
            "Slice capped at line {actual_end} of {total_lines}. Call read_file with start_line={} to continue.",
            actual_end + 1
        ))
    } else if actual_end < total_lines {
        Some(format!(
            "Showing lines {req_start}-{actual_end} of {total_lines}."
        ))
    } else {
        None
    };

    FileReadSlice {
        content: buf,
        total_bytes,
        total_lines,
        start_line: req_start,
        end_line: actual_end,
        truncated,
        nul_sanitized,
        hint,
    }
}

/// Result of a surgical exact-string replacement (`edit_file`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ExactEditOutcome {
    pub updated_content: String,
    pub replacements: usize,
    pub match_lines: Vec<usize>,
    pub bytes_before: usize,
    pub bytes_after: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "code", rename_all = "snake_case")]
pub enum ExactEditError {
    EmptyOldString,
    NotFound,
    Ambiguous {
        count: usize,
        match_lines: Vec<usize>,
    },
}

impl std::fmt::Display for ExactEditError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::EmptyOldString => write!(f, "old_string must not be empty"),
            Self::NotFound => write!(f, "old_string not found in file"),
            Self::Ambiguous { count, match_lines } => write!(
                f,
                "old_string matched {count} locations (lines {:?}); include more surrounding context or pass replace_all=true",
                match_lines
            ),
        }
    }
}

fn line_number_at_byte(haystack: &str, byte_offset: usize) -> usize {
    haystack[..byte_offset]
        .bytes()
        .filter(|&b| b == b'\n')
        .count()
        + 1
}

/// SOTA uniqueness-checked surgical text replacement for `edit_file`.
pub fn apply_exact_edit(
    content: &str,
    old_string: &str,
    new_string: &str,
    replace_all: bool,
) -> Result<ExactEditOutcome, ExactEditError> {
    if old_string.is_empty() {
        return Err(ExactEditError::EmptyOldString);
    }
    let mut match_lines = Vec::new();
    let mut search_from = 0usize;
    while let Some(rel) = content[search_from..].find(old_string) {
        let abs = search_from + rel;
        match_lines.push(line_number_at_byte(content, abs));
        search_from = abs + old_string.len();
    }
    if match_lines.is_empty() {
        return Err(ExactEditError::NotFound);
    }
    if match_lines.len() > 1 && !replace_all {
        return Err(ExactEditError::Ambiguous {
            count: match_lines.len(),
            match_lines,
        });
    }
    let (updated_content, replacements) = if replace_all {
        (content.replace(old_string, new_string), match_lines.len())
    } else {
        (content.replacen(old_string, new_string, 1), 1)
    };
    Ok(ExactEditOutcome {
        bytes_before: content.len(),
        bytes_after: updated_content.len(),
        updated_content,
        replacements,
        match_lines,
    })
}

/// Single hunk inside an `apply_patch` file update.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PatchHunk {
    pub old_start_hint: Option<usize>,
    pub lines: Vec<PatchLine>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "op", content = "text", rename_all = "snake_case")]
pub enum PatchLine {
    Context(String),
    Delete(String),
    Add(String),
}

/// Parsed file-level operation inside an atomic multi-file patch.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "snake_case")]
pub enum PatchFileOp {
    AddFile {
        path: String,
        content: String,
    },
    DeleteFile {
        path: String,
    },
    UpdateFile {
        path: String,
        #[serde(default)]
        move_to: Option<String>,
        hunks: Vec<PatchHunk>,
    },
}

/// Output of atomically applying a multi-file patch in memory (pure Ring 1).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AppliedPatchPlan {
    pub writes: BTreeMap<String, String>,
    pub deletes: Vec<String>,
    pub summary: Vec<String>,
}

fn clean_diff_path(raw: &str) -> String {
    let trimmed = raw.split('\t').next().unwrap_or(raw).trim();
    let unquoted = trimmed
        .strip_prefix('"')
        .and_then(|s| s.strip_suffix('"'))
        .unwrap_or(trimmed);
    unquoted
        .strip_prefix("a/")
        .or_else(|| unquoted.strip_prefix("b/"))
        .unwrap_or(unquoted)
        .to_string()
}

fn parse_unified_old_start(header: &str) -> Option<usize> {
    // `@@ -12,6 +12,7 @@ optional context`
    let after = header.strip_prefix("@@")?.trim_start();
    let minus = after.strip_prefix('-')?;
    let digits: String = minus.chars().take_while(|c| c.is_ascii_digit()).collect();
    digits.parse::<usize>().ok().filter(|&n| n >= 1)
}

/// Parses BOTH Codex `*** Begin Patch` format AND standard Unified Diff (`---`/`+++`/`@@`).
pub fn parse_patch(patch_text: &str) -> Result<Vec<PatchFileOp>, String> {
    let normalized = patch_text.replace("\r\n", "\n");
    let lines: Vec<&str> = normalized.split('\n').collect();
    if lines.iter().any(|l| l.trim() == "*** Begin Patch") {
        parse_codex_patch(&lines)
    } else {
        parse_unified_diff(&lines)
    }
}

fn parse_codex_patch(lines: &[&str]) -> Result<Vec<PatchFileOp>, String> {
    let start_idx = lines
        .iter()
        .position(|l| l.trim() == "*** Begin Patch")
        .ok_or_else(|| "missing `*** Begin Patch` header".to_string())?;
    let mut i = start_idx + 1;
    let mut ops = Vec::new();

    while i < lines.len() {
        let line = lines[i];
        if line.trim() == "*** End Patch" {
            break;
        }
        if line.trim().is_empty() {
            i += 1;
            continue;
        }
        if let Some(rest) = line.strip_prefix("*** Add File:") {
            let path = rest.trim().to_string();
            if path.is_empty() {
                return Err("empty path in `*** Add File:`".to_string());
            }
            i += 1;
            let mut body_lines = Vec::new();
            while i < lines.len() && !lines[i].starts_with("*** ") {
                if let Some(added) = lines[i].strip_prefix('+') {
                    body_lines.push(added);
                } else {
                    return Err(format!(
                        "line {}: expected `+` prefix inside `*** Add File: {path}`",
                        i + 1
                    ));
                }
                i += 1;
            }
            ops.push(PatchFileOp::AddFile {
                path,
                content: body_lines.join("\n"),
            });
            continue;
        }
        if let Some(rest) = line.strip_prefix("*** Delete File:") {
            let path = rest.trim().to_string();
            if path.is_empty() {
                return Err("empty path in `*** Delete File:`".to_string());
            }
            ops.push(PatchFileOp::DeleteFile { path });
            i += 1;
            continue;
        }
        if let Some(rest) = line.strip_prefix("*** Update File:") {
            let path = rest.trim().to_string();
            if path.is_empty() {
                return Err("empty path in `*** Update File:`".to_string());
            }
            i += 1;
            let mut move_to = None;
            if i < lines.len()
                && let Some(dst) = lines[i].strip_prefix("*** Move to:")
            {
                move_to = Some(dst.trim().to_string());
                i += 1;
            }
            let mut hunks: Vec<PatchHunk> = Vec::new();
            let mut cur_hunk: Option<PatchHunk> = None;
            while i < lines.len() && !lines[i].starts_with("*** ") {
                let l = lines[i];
                if l.starts_with("@@") {
                    if let Some(h) = cur_hunk.take()
                        && !h.lines.is_empty()
                    {
                        hunks.push(h);
                    }
                    cur_hunk = Some(PatchHunk {
                        old_start_hint: parse_unified_old_start(l),
                        lines: Vec::new(),
                    });
                } else if l == "\\ No newline at end of file" {
                    // ignore marker
                } else if let Some(txt) = l.strip_prefix(' ') {
                    cur_hunk
                        .get_or_insert_with(|| PatchHunk {
                            old_start_hint: None,
                            lines: Vec::new(),
                        })
                        .lines
                        .push(PatchLine::Context(txt.to_string()));
                } else if let Some(txt) = l.strip_prefix('-') {
                    cur_hunk
                        .get_or_insert_with(|| PatchHunk {
                            old_start_hint: None,
                            lines: Vec::new(),
                        })
                        .lines
                        .push(PatchLine::Delete(txt.to_string()));
                } else if let Some(txt) = l.strip_prefix('+') {
                    cur_hunk
                        .get_or_insert_with(|| PatchHunk {
                            old_start_hint: None,
                            lines: Vec::new(),
                        })
                        .lines
                        .push(PatchLine::Add(txt.to_string()));
                } else {
                    return Err(format!(
                        "line {}: unexpected patch line inside `{path}`: {l}",
                        i + 1
                    ));
                }
                i += 1;
            }
            if let Some(h) = cur_hunk
                && !h.lines.is_empty()
            {
                hunks.push(h);
            }
            if hunks.is_empty() && move_to.is_none() {
                return Err(format!("update for `{path}` contained zero hunks"));
            }
            ops.push(PatchFileOp::UpdateFile {
                path,
                move_to,
                hunks,
            });
            continue;
        }
        return Err(format!("line {}: unexpected directive `{line}`", i + 1));
    }

    if ops.is_empty() {
        return Err("patch contained no file operations".to_string());
    }
    Ok(ops)
}

fn parse_unified_diff(lines: &[&str]) -> Result<Vec<PatchFileOp>, String> {
    let mut i = 0usize;
    let mut ops = Vec::new();

    while i < lines.len() {
        if lines[i].starts_with("--- ") && i + 1 < lines.len() && lines[i + 1].starts_with("+++ ")
        {
            let old_raw = lines[i].strip_prefix("--- ").unwrap().trim();
            let new_raw = lines[i + 1].strip_prefix("+++ ").unwrap().trim();
            let is_add = old_raw == "/dev/null";
            let is_delete = new_raw == "/dev/null";
            let path = if is_add {
                clean_diff_path(new_raw)
            } else {
                clean_diff_path(old_raw)
            };
            i += 2;

            let mut hunks = Vec::new();
            while i < lines.len()
                && !lines[i].starts_with("--- ")
                && !lines[i].starts_with("diff --git ")
            {
                if lines[i].starts_with("@@") {
                    let hint = parse_unified_old_start(lines[i]);
                    i += 1;
                    let mut hlines = Vec::new();
                    while i < lines.len()
                        && !lines[i].starts_with("@@")
                        && !lines[i].starts_with("--- ")
                        && !lines[i].starts_with("diff --git ")
                    {
                        let l = lines[i];
                        if l == "\\ No newline at end of file" {
                            i += 1;
                            continue;
                        }
                        if let Some(txt) = l.strip_prefix(' ') {
                            hlines.push(PatchLine::Context(txt.to_string()));
                        } else if let Some(txt) = l.strip_prefix('-') {
                            hlines.push(PatchLine::Delete(txt.to_string()));
                        } else if let Some(txt) = l.strip_prefix('+') {
                            hlines.push(PatchLine::Add(txt.to_string()));
                        } else if l.is_empty() && i + 1 == lines.len() {
                            // trailing newline at end of patch text
                        } else {
                            break;
                        }
                        i += 1;
                    }
                    hunks.push(PatchHunk {
                        old_start_hint: hint,
                        lines: hlines,
                    });
                } else {
                    i += 1;
                }
            }

            if is_delete {
                ops.push(PatchFileOp::DeleteFile { path });
            } else if is_add {
                let mut added = Vec::new();
                for h in &hunks {
                    for l in &h.lines {
                        if let PatchLine::Add(t) = l {
                            added.push(t.as_str());
                        }
                    }
                }
                ops.push(PatchFileOp::AddFile {
                    path,
                    content: added.join("\n"),
                });
            } else {
                if hunks.is_empty() {
                    return Err(format!("unified diff for `{path}` contained zero hunks"));
                }
                ops.push(PatchFileOp::UpdateFile {
                    path,
                    move_to: None,
                    hunks,
                });
            }
            continue;
        }
        i += 1;
    }

    if ops.is_empty() {
        return Err(
            "could not parse patch: expected `*** Begin Patch` or unified diff (`---`/`+++`/`@@`)"
                .to_string(),
        );
    }
    Ok(ops)
}

/// Applies parsed hunks to a single file's text cleanly with line-hint + unique-match fallback.
pub fn apply_file_hunks(original: &str, hunks: &[PatchHunk]) -> Result<String, String> {
    let had_trailing_nl = original.ends_with('\n');
    let body = original.strip_suffix('\n').unwrap_or(original);
    let mut file_lines: Vec<String> = if body.is_empty() && !had_trailing_nl {
        Vec::new()
    } else {
        body.split('\n').map(str::to_string).collect()
    };

    let mut search_floor = 0usize;
    for (h_idx, hunk) in hunks.iter().enumerate() {
        let expected_old: Vec<&str> = hunk
            .lines
            .iter()
            .filter_map(|l| match l {
                PatchLine::Context(t) | PatchLine::Delete(t) => Some(t.as_str()),
                PatchLine::Add(_) => None,
            })
            .collect();
        let replacement: Vec<String> = hunk
            .lines
            .iter()
            .filter_map(|l| match l {
                PatchLine::Context(t) | PatchLine::Add(t) => Some(t.clone()),
                PatchLine::Delete(_) => None,
            })
            .collect();

        let match_pos = if expected_old.is_empty() {
            hunk.old_start_hint
                .map(|n| n.saturating_sub(1).min(file_lines.len()))
                .unwrap_or(file_lines.len())
        } else {
            let matches_at = |pos: usize| -> bool {
                pos + expected_old.len() <= file_lines.len()
                    && expected_old
                        .iter()
                        .enumerate()
                        .all(|(k, exp)| file_lines[pos + k] == *exp)
            };
            if let Some(hint) = hunk.old_start_hint
                && hint >= 1
                && matches_at(hint - 1)
            {
                hint - 1
            } else {
                let mut candidates = Vec::new();
                if expected_old.len() <= file_lines.len() {
                    let max_start = file_lines.len() - expected_old.len();
                    for pos in search_floor..=max_start {
                        if matches_at(pos) {
                            candidates.push(pos);
                        }
                    }
                    if candidates.is_empty() && search_floor > 0 {
                        for pos in 0..search_floor.min(max_start + 1) {
                            if matches_at(pos) {
                                candidates.push(pos);
                            }
                        }
                    }
                }
                match candidates.len() {
                    0 => {
                        return Err(format!(
                            "hunk #{} context/delete lines did not match file content",
                            h_idx + 1
                        ));
                    }
                    1 => candidates[0],
                    n => {
                        let line_nums: Vec<usize> = candidates.iter().map(|p| p + 1).collect();
                        return Err(format!(
                            "hunk #{} matched {n} ambiguous locations (lines {line_nums:?}); include more surrounding context",
                            h_idx + 1
                        ));
                    }
                }
            }
        };

        let new_len = replacement.len();
        file_lines.splice(match_pos..match_pos + expected_old.len(), replacement);
        search_floor = match_pos + new_len;
    }

    let mut out = file_lines.join("\n");
    if had_trailing_nl && !out.is_empty() {
        out.push('\n');
    }
    Ok(out)
}

/// Validates and computes ALL resulting file writes/deletes atomically in memory before any I/O.
pub fn apply_patch_to_files(
    patch_text: &str,
    existing_files: &BTreeMap<String, String>,
) -> Result<AppliedPatchPlan, String> {
    let ops = parse_patch(patch_text)?;
    let mut writes = BTreeMap::new();
    let mut deletes = Vec::new();
    let mut summary = Vec::new();

    for op in ops {
        match op {
            PatchFileOp::AddFile { path, content } => {
                let with_nl = if content.is_empty() || content.ends_with('\n') {
                    content
                } else {
                    format!("{content}\n")
                };
                summary.push(format!("A {path} ({} bytes)", with_nl.len()));
                writes.insert(path, with_nl);
            }
            PatchFileOp::DeleteFile { path } => {
                if !existing_files.contains_key(&path) && !writes.contains_key(&path) {
                    return Err(format!("cannot delete missing file `{path}`"));
                }
                writes.remove(&path);
                summary.push(format!("D {path}"));
                deletes.push(path);
            }
            PatchFileOp::UpdateFile {
                path,
                move_to,
                hunks,
            } => {
                let base = writes
                    .get(&path)
                    .or_else(|| existing_files.get(&path))
                    .ok_or_else(|| format!("cannot update missing file `{path}`"))?
                    .clone();
                let updated = apply_file_hunks(&base, &hunks)
                    .map_err(|e| format!("{path}: {e}"))?;
                if let Some(dst) = move_to {
                    deletes.push(path.clone());
                    summary.push(format!("R {path} -> {dst} ({} hunks)", hunks.len()));
                    writes.insert(dst, updated);
                } else {
                    summary.push(format!("M {path} ({} hunks)", hunks.len()));
                    writes.insert(path, updated);
                }
            }
        }
    }

    Ok(AppliedPatchPlan {
        writes,
        deletes,
        summary,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn spill_policy_keeps_short_outputs_inline_and_offloads_long_outputs_losslessly() {
        let policy = ToolOutputSpillPolicy {
            max_inline_chars: 120,
            max_inline_lines: 10,
            preview_head_chars: 32,
            preview_tail_chars: 32,
        };
        let short = evaluate_tool_output_spill("hello\0world", "call_1", "/tmp/oma", &policy);
        match short {
            ToolOutputSpillDecision::Inline {
                text,
                nul_sanitized,
                total_lines,
                ..
            } => {
                assert_eq!(text, "helloworld");
                assert!(nul_sanitized);
                assert_eq!(total_lines, 1);
            }
            other => panic!("expected inline, got {other:?}"),
        }

        let long_raw = format!("START-😀-{}-END-🎯", "x".repeat(400));
        let spilled =
            evaluate_tool_output_spill(&long_raw, "../evil/call:99", "/tmp/oma-out", &policy);
        match spilled {
            ToolOutputSpillDecision::SpillToFile {
                output_file,
                full_content,
                preview,
                total_bytes,
                ..
            } => {
                assert_eq!(output_file, "/tmp/oma-out/___evil_call_99.txt");
                assert_eq!(full_content, long_raw);
                assert_eq!(total_bytes, long_raw.len());
                assert!(preview.starts_with("START-😀-"));
                assert!(preview.ends_with("-END-🎯"));
                assert!(preview.contains("offloaded full output"));
            }
            other => panic!("expected spill, got {other:?}"),
        }
    }

    #[test]
    fn exact_edit_rejects_ambiguous_matches_with_line_numbers_and_supports_replace_all() {
        let src = "alpha\nbeta\nalpha\ngamma\n";
        let err = apply_exact_edit(src, "alpha", "ALPHA", false).unwrap_err();
        assert_eq!(
            err,
            ExactEditError::Ambiguous {
                count: 2,
                match_lines: vec![1, 3]
            }
        );
        let ok_all = apply_exact_edit(src, "alpha", "ALPHA", true).unwrap();
        assert_eq!(ok_all.replacements, 2);
        assert_eq!(ok_all.updated_content, "ALPHA\nbeta\nALPHA\ngamma\n");
    }

    #[test]
    fn apply_patch_supports_codex_and_unified_diff_formats_atomically() {
        let mut files = BTreeMap::new();
        files.insert("src/a.py".to_string(), "x = 1\ny = 2\nz = 3\n".to_string());

        let codex_patch = "\
*** Begin Patch
*** Update File: src/a.py
@@
 x = 1
-y = 2
+y = 20
 z = 3
*** Add File: src/b.py
+def hi():
+    return 42
*** End Patch";

        let plan = apply_patch_to_files(codex_patch, &files).unwrap();
        assert_eq!(plan.writes["src/a.py"], "x = 1\ny = 20\nz = 3\n");
        assert_eq!(plan.writes["src/b.py"], "def hi():\n    return 42\n");

        let unified = "\
--- a/src/a.py
+++ b/src/a.py
@@ -1,3 +1,3 @@
 x = 1
-y = 2
+y = 99
 z = 3
";
        let plan2 = apply_patch_to_files(unified, &files).unwrap();
        assert_eq!(plan2.writes["src/a.py"], "x = 1\ny = 99\nz = 3\n");
    }

    #[test]
    fn slice_file_lines_supports_explicit_ranges_and_large_file_auto_window() {
        let content = (1..=300)
            .map(|n| format!("line-{n}"))
            .collect::<Vec<_>>()
            .join("\n");
        let policy = ToolOutputSpillPolicy::default();
        let auto = slice_file_lines(&content, "big.txt", None, None, &policy);
        assert!(auto.truncated);
        assert_eq!(auto.total_lines, 300);
        assert!(auto.content.contains("   1| line-1"));
        assert!(auto.content.contains(" 300| line-300"));

        let ranged = slice_file_lines(&content, "big.txt", Some(10), Some(12), &policy);
        assert!(!ranged.truncated);
        assert_eq!(ranged.start_line, 10);
        assert_eq!(ranged.end_line, 12);
        assert_eq!(ranged.content, "  10| line-10\n  11| line-11\n  12| line-12\n");
    }
}
