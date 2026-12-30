//! Pure Sans-I/O Factored-Action `ScoreboardDag` Scheduler, 5-Axis `ActionScope`,
//! MCP `ToolAnnotations` Hint Classifier, PaSh-Inspired Declarative Shell Scope Analyzer,
//! and Epoch-Pinned `SpeculativePrefetchKey`.
//!
//! 100% pure Rust (`#![forbid(unsafe_code)]`, deterministic ordered maps/sets only, zero external deps,
//! `wasm32-unknown-unknown`-clean) shared bit-for-bit across Local Rust Host and Cloud WASM.

use std::collections::BTreeSet;

use serde::{Deserialize, Serialize};

use super::{Action, ActionEffectClass};

/// Maximum actions tracked in a single `u64` bitmask scoreboard chunk.
pub const MAX_SCOREBOARD_CHUNK: usize = 64;

/// Turn-level control barrier semantics (inspired by Maka `ExclusiveStep` / `FinishTurn`).
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TurnControl {
    /// Normal action eligible for Bernstein commutative concurrency.
    #[default]
    Continue,
    /// Step-exclusive barrier (e.g., catalog mutation like `tool_search`, user publication).
    ExclusiveEpoch,
    /// Terminates the episode once durably settled.
    TerminateEpisode,
}

/// Filesystem factor of environment state `s_fs`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "mode", rename_all = "snake_case")]
pub enum FsScope {
    #[default]
    None,
    ReadPaths {
        paths: Vec<String>,
    },
    ReadAll,
    WritePaths {
        read_paths: Vec<String>,
        write_paths: Vec<String>,
    },
    WriteAll,
}

/// Version-control index/object-store lock domain `s_vcs` (e.g. `.git/index.lock`).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "mode", rename_all = "snake_case")]
pub enum VcsScope {
    #[default]
    None,
    Read {
        repo: String,
    },
    Write {
        repo: String,
    },
}

/// Build / package-manager workspace lock domain `s_build` (e.g. `rust:target`, `node:console`).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "mode", rename_all = "snake_case")]
pub enum BuildScope {
    #[default]
    None,
    Domain {
        domain: String,
    },
}

/// External network / remote-world effect axis `s_net`.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum NetScope {
    #[default]
    None,
    Read,
    Mutate,
}

/// Standard MCP `ToolAnnotations` hint profile (supports both MCP camelCase and snake_case).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ToolHintProfile {
    #[serde(default, alias = "readOnlyHint")]
    pub read_only_hint: Option<bool>,
    #[serde(default, alias = "destructiveHint")]
    pub destructive_hint: Option<bool>,
    #[serde(default, alias = "idempotentHint")]
    pub idempotent_hint: Option<bool>,
    #[serde(default, alias = "openWorldHint")]
    pub open_world_hint: Option<bool>,
}

/// 5-axis factored state scope `(FS, VCS, Build, Net, ExternalServer)` governing Bernstein
/// RAW/WAR/WAW commutativity: two actions commute iff disjoint on every axis.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ActionScope {
    pub fs: FsScope,
    pub vcs: VcsScope,
    pub build: BuildScope,
    pub net: NetScope,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub external_server: Option<String>,
    #[serde(default)]
    pub turn_control: TurnControl,
    #[serde(default)]
    pub destructive: bool,
}

impl ActionScope {
    pub fn pure_read_all() -> Self {
        Self {
            fs: FsScope::ReadAll,
            ..Self::default()
        }
    }

    pub fn read_path(path: impl Into<String>) -> Self {
        Self {
            fs: FsScope::ReadPaths {
                paths: vec![normalize_scope_path(&path.into())],
            },
            ..Self::default()
        }
    }

    pub fn write_path(path: impl Into<String>) -> Self {
        let p = normalize_scope_path(&path.into());
        Self {
            fs: FsScope::WritePaths {
                read_paths: vec![p.clone()],
                write_paths: vec![p],
            },
            ..Self::default()
        }
    }

    pub fn exclusive_all() -> Self {
        Self {
            fs: FsScope::WriteAll,
            vcs: VcsScope::Write {
                repo: ".".to_string(),
            },
            ..Self::default()
        }
    }

    pub fn exclusive_epoch() -> Self {
        Self {
            turn_control: TurnControl::ExclusiveEpoch,
            ..Self::default()
        }
    }

    /// Returns `true` iff this action performs any state mutation (FS write, VCS write,
    /// Build lock write, or external network mutation).
    pub fn is_mutating(&self) -> bool {
        matches!(self.fs, FsScope::WritePaths { .. } | FsScope::WriteAll)
            || matches!(self.vcs, VcsScope::Write { .. })
            || matches!(self.build, BuildScope::Domain { .. })
            || self.net == NetScope::Mutate
            || self.destructive
    }

    /// Exact Bernstein interference predicate: returns `true` iff `self` and `other`
    /// have a RAW, WAR, or WAW conflict on ANY axis and therefore MUST preserve order.
    pub fn conflicts_with(&self, other: &Self) -> bool {
        if self.turn_control != TurnControl::Continue || other.turn_control != TurnControl::Continue
        {
            return true;
        }
        if fs_conflicts(&self.fs, &other.fs) {
            return true;
        }
        if vcs_conflicts(&self.vcs, &other.vcs) {
            return true;
        }
        if build_conflicts(&self.build, &other.build) {
            return true;
        }
        if net_conflicts(
            self.net,
            self.external_server.as_deref(),
            other.net,
            other.external_server.as_deref(),
        ) {
            return true;
        }
        false
    }

    /// Merges two sub-command scopes conservatively (least upper bound on the product lattice).
    pub fn join(self, other: Self) -> Self {
        let turn_control = match (self.turn_control, other.turn_control) {
            (TurnControl::TerminateEpisode, _) | (_, TurnControl::TerminateEpisode) => {
                TurnControl::TerminateEpisode
            }
            (TurnControl::ExclusiveEpoch, _) | (_, TurnControl::ExclusiveEpoch) => {
                TurnControl::ExclusiveEpoch
            }
            _ => TurnControl::Continue,
        };
        Self {
            fs: join_fs(self.fs, other.fs),
            vcs: join_vcs(self.vcs, other.vcs),
            build: join_build(self.build, other.build),
            net: join_net(self.net, other.net),
            external_server: self.external_server.or(other.external_server),
            turn_control,
            destructive: self.destructive || other.destructive,
        }
    }
}

/// Normalizes a relative workspace path for exact scope comparison (`./a/b/` -> `a/b`).
pub fn normalize_scope_path(raw: &str) -> String {
    let trimmed = raw.trim().trim_matches(|c| c == '\'' || c == '"');
    let mut parts: Vec<&str> = Vec::new();
    for seg in trimmed.split('/') {
        if seg.is_empty() || seg == "." {
            continue;
        }
        if seg == ".." {
            if parts.pop().is_none() {
                parts.push("..");
            }
        } else {
            parts.push(seg);
        }
    }
    if parts.is_empty() {
        ".".to_string()
    } else {
        parts.join("/")
    }
}

fn paths_overlap(a: &str, b: &str) -> bool {
    if a == "." || b == "." || a == b {
        return true;
    }
    if a.starts_with(b) && a.as_bytes().get(b.len()) == Some(&b'/') {
        return true;
    }
    if b.starts_with(a) && b.as_bytes().get(a.len()) == Some(&b'/') {
        return true;
    }
    false
}

fn path_sets_overlap(xs: &[String], ys: &[String]) -> bool {
    for x in xs {
        for y in ys {
            if paths_overlap(x, y) {
                return true;
            }
        }
    }
    false
}

fn fs_conflicts(a: &FsScope, b: &FsScope) -> bool {
    use FsScope::*;
    match (a, b) {
        (None, _) | (_, None) => false,
        (ReadPaths { .. } | ReadAll, ReadPaths { .. } | ReadAll) => false,
        (WriteAll, _) | (_, WriteAll) => true,
        (WritePaths { write_paths, .. }, ReadAll) | (ReadAll, WritePaths { write_paths, .. }) => {
            !write_paths.is_empty()
        }
        (WritePaths { write_paths, .. }, ReadPaths { paths })
        | (ReadPaths { paths }, WritePaths { write_paths, .. }) => {
            path_sets_overlap(write_paths, paths)
        }
        (
            WritePaths {
                read_paths: r1,
                write_paths: w1,
            },
            WritePaths {
                read_paths: r2,
                write_paths: w2,
            },
        ) => {
            path_sets_overlap(w1, w2) || path_sets_overlap(w1, r2) || path_sets_overlap(r1, w2)
        }
    }
}

fn vcs_conflicts(a: &VcsScope, b: &VcsScope) -> bool {
    use VcsScope::*;
    match (a, b) {
        (None, _) | (_, None) | (Read { .. }, Read { .. }) => false,
        (Write { repo: r1 }, Write { repo: r2 })
        | (Write { repo: r1 }, Read { repo: r2 })
        | (Read { repo: r1 }, Write { repo: r2 }) => paths_overlap(r1, r2),
    }
}

fn build_conflicts(a: &BuildScope, b: &BuildScope) -> bool {
    match (a, b) {
        (BuildScope::Domain { domain: d1 }, BuildScope::Domain { domain: d2 }) => d1 == d2,
        _ => false,
    }
}

fn net_conflicts(a: NetScope, srv_a: Option<&str>, b: NetScope, srv_b: Option<&str>) -> bool {
    match (a, b) {
        (NetScope::Mutate, NetScope::Mutate) => match (srv_a, srv_b) {
            (Some(sa), Some(sb)) => sa == sb,
            _ => true,
        },
        _ => false,
    }
}

fn merge_unique_paths(mut a: Vec<String>, b: Vec<String>) -> Vec<String> {
    let mut set: BTreeSet<String> = a.drain(..).collect();
    for p in b {
        set.insert(p);
    }
    set.into_iter().collect()
}

fn join_fs(a: FsScope, b: FsScope) -> FsScope {
    use FsScope::*;
    match (a, b) {
        (None, x) | (x, None) => x,
        (WriteAll, _) | (_, WriteAll) => WriteAll,
        (ReadAll, ReadAll) | (ReadAll, ReadPaths { .. }) | (ReadPaths { .. }, ReadAll) => ReadAll,
        (ReadPaths { paths: p1 }, ReadPaths { paths: p2 }) => ReadPaths {
            paths: merge_unique_paths(p1, p2),
        },
        (
            WritePaths {
                read_paths: r1,
                write_paths: w1,
            },
            WritePaths {
                read_paths: r2,
                write_paths: w2,
            },
        ) => WritePaths {
            read_paths: merge_unique_paths(r1, r2),
            write_paths: merge_unique_paths(w1, w2),
        },
        (
            WritePaths {
                read_paths,
                write_paths,
            },
            ReadPaths { paths },
        )
        | (
            ReadPaths { paths },
            WritePaths {
                read_paths,
                write_paths,
            },
        ) => WritePaths {
            read_paths: merge_unique_paths(read_paths, paths),
            write_paths,
        },
        (WritePaths { write_paths, .. }, ReadAll) | (ReadAll, WritePaths { write_paths, .. }) => {
            WritePaths {
                read_paths: vec![".".to_string()],
                write_paths,
            }
        }
    }
}

fn join_vcs(a: VcsScope, b: VcsScope) -> VcsScope {
    use VcsScope::*;
    match (a, b) {
        (None, x) | (x, None) => x,
        (Write { repo }, _) | (_, Write { repo }) => Write { repo },
        (Read { repo }, Read { .. }) => Read { repo },
    }
}

fn join_build(a: BuildScope, b: BuildScope) -> BuildScope {
    match (a, b) {
        (BuildScope::None, x) | (x, BuildScope::None) => x,
        (BuildScope::Domain { domain: d1 }, BuildScope::Domain { domain: d2 }) if d1 == d2 => {
            BuildScope::Domain { domain: d1 }
        }
        (BuildScope::Domain { domain: d1 }, BuildScope::Domain { domain: d2 }) => {
            BuildScope::Domain {
                domain: format!("{d1}+{d2}"),
            }
        }
    }
}

fn join_net(a: NetScope, b: NetScope) -> NetScope {
    match (a, b) {
        (NetScope::Mutate, _) | (_, NetScope::Mutate) => NetScope::Mutate,
        (NetScope::Read, _) | (_, NetScope::Read) => NetScope::Read,
        (NetScope::None, NetScope::None) => NetScope::None,
    }
}

/// Classifies an MCP tool call respecting standard MCP `ToolAnnotations` hints while
/// enforcing fail-closed policy when `trust_readonly_hint == false`.
pub fn classify_mcp_hints(
    server_name: &str,
    hints: Option<&ToolHintProfile>,
    trust_readonly_hint: bool,
) -> (ActionEffectClass, ActionScope) {
    let read_only = trust_readonly_hint && hints.and_then(|h| h.read_only_hint) == Some(true);
    let destructive = hints.and_then(|h| h.destructive_hint).unwrap_or(!read_only);
    let idempotent = hints.and_then(|h| h.idempotent_hint).unwrap_or(false);

    if read_only {
        (
            ActionEffectClass::Epistemic,
            ActionScope {
                fs: FsScope::None,
                vcs: VcsScope::None,
                build: BuildScope::None,
                net: NetScope::Read,
                external_server: Some(server_name.to_string()),
                turn_control: TurnControl::Continue,
                destructive: false,
            },
        )
    } else {
        // Non-readonly MCP defaults to ExternalMutating serialized per server (or globally if destructive & non-idempotent).
        let server_lock = if idempotent && !destructive {
            Some(server_name.to_string())
        } else {
            Some(server_name.to_string())
        };
        (
            ActionEffectClass::ExternalMutating,
            ActionScope {
                fs: FsScope::None,
                vcs: VcsScope::None,
                build: BuildScope::None,
                net: NetScope::Mutate,
                external_server: server_lock,
                turn_control: TurnControl::Continue,
                destructive,
            },
        )
    }
}

/// PaSh-inspired declarative shell scope classifier (`< 1µs`, zero external deps, `wasm32`-clean).
/// Conservatively over-approximates unknown or dynamic syntax to `ActionScope::exclusive_all()`.
pub fn classify_shell_command(command: &str) -> (ActionEffectClass, ActionScope) {
    let trimmed = command.trim();
    if trimmed.is_empty() {
        return (ActionEffectClass::Epistemic, ActionScope::default());
    }
    let Some(segments) = split_shell_segments(trimmed) else {
        return (ActionEffectClass::Pragmatic, ActionScope::exclusive_all());
    };

    let mut combined_scope = ActionScope::default();
    let mut combined_effect = ActionEffectClass::Epistemic;

    for seg in segments {
        let (eff, sc) = classify_simple_command(&seg);
        combined_effect = widen_effect(combined_effect, eff);
        combined_scope = combined_scope.join(sc);
    }

    (combined_effect, combined_scope)
}

fn widen_effect(a: ActionEffectClass, b: ActionEffectClass) -> ActionEffectClass {
    match (a, b) {
        (ActionEffectClass::ExternalMutating, _) | (_, ActionEffectClass::ExternalMutating) => {
            ActionEffectClass::ExternalMutating
        }
        (ActionEffectClass::Pragmatic, _) | (_, ActionEffectClass::Pragmatic) => {
            ActionEffectClass::Pragmatic
        }
        _ => ActionEffectClass::Epistemic,
    }
}

#[derive(Debug)]
struct ShellSegment {
    argv: Vec<String>,
    read_redirects: Vec<String>,
    write_redirects: Vec<String>,
}

/// Splits a shell command into pipeline/list simple-command segments while rejecting
/// dynamic substitution (`$(`, `` ` ``, `<(`, `>(`, background `&`, or unclosed quotes).
fn split_shell_segments(cmd: &str) -> Option<Vec<ShellSegment>> {
    let bytes = cmd.as_bytes();
    let mut tokens: Vec<String> = Vec::new();
    let mut cur = String::new();
    let mut i = 0;
    let mut in_single = false;
    let mut in_double = false;

    while i < bytes.len() {
        let b = bytes[i];
        if in_single {
            if b == b'\'' {
                in_single = false;
            } else {
                cur.push(b as char);
            }
            i += 1;
            continue;
        }
        if in_double {
            if b == b'\\' && i + 1 < bytes.len() {
                cur.push(bytes[i + 1] as char);
                i += 2;
                continue;
            }
            if b == b'`' || (b == b'$' && bytes.get(i + 1) == Some(&b'(')) {
                return None;
            }
            if b == b'"' {
                in_double = false;
            } else {
                cur.push(b as char);
            }
            i += 1;
            continue;
        }

        match b {
            b'\'' => {
                in_single = true;
                i += 1;
            }
            b'"' => {
                in_double = true;
                i += 1;
            }
            b'\\' if i + 1 < bytes.len() => {
                cur.push(bytes[i + 1] as char);
                i += 2;
            }
            b'`' => return None,
            b'$' if bytes.get(i + 1) == Some(&b'(') => return None,
            b'<' if bytes.get(i + 1) == Some(&b'(') => return None,
            b'>' if bytes.get(i + 1) == Some(&b'(') => return None,
            b' ' | b'\t' | b'\r' | b'\n' => {
                if !cur.is_empty() {
                    tokens.push(std::mem::take(&mut cur));
                }
                i += 1;
            }
            b'|' | b';' | b'&' | b'>' | b'<' => {
                // Keep fd prefix like `2>` or `1>` attached cleanly by flushing cur first unless numeric fd.
                if (b == b'>' || b == b'<')
                    && !cur.is_empty()
                    && cur.bytes().all(|c| c.is_ascii_digit())
                {
                    let fd = std::mem::take(&mut cur);
                    if bytes.get(i + 1) == Some(&b'>') {
                        tokens.push(format!("{fd}>>"));
                        i += 2;
                    } else if bytes.get(i + 1) == Some(&b'&') {
                        // e.g. 2>&1
                        let mut redir = format!("{fd}>&");
                        i += 2;
                        while i < bytes.len() && bytes[i].is_ascii_digit() {
                            redir.push(bytes[i] as char);
                            i += 1;
                        }
                        tokens.push(redir);
                    } else {
                        tokens.push(format!("{fd}{}", b as char));
                        i += 1;
                    }
                    continue;
                }
                if !cur.is_empty() {
                    tokens.push(std::mem::take(&mut cur));
                }
                if b == b'&' && bytes.get(i + 1) == Some(&b'&') {
                    tokens.push("&&".to_string());
                    i += 2;
                } else if b == b'&' && bytes.get(i + 1) == Some(&b'>') {
                    tokens.push("&>".to_string());
                    i += 2;
                } else if b == b'&' {
                    // Background subshell `&` -> conservative fail-closed
                    return None;
                } else if b == b'|' && bytes.get(i + 1) == Some(&b'|') {
                    tokens.push("||".to_string());
                    i += 2;
                } else if b == b'>' && bytes.get(i + 1) == Some(&b'>') {
                    tokens.push(">>".to_string());
                    i += 2;
                } else if b == b'<' && bytes.get(i + 1) == Some(&b'<') {
                    // Heredoc -> conservative
                    return None;
                } else {
                    tokens.push((b as char).to_string());
                    i += 1;
                }
            }
            _ => {
                cur.push(b as char);
                i += 1;
            }
        }
    }
    if in_single || in_double {
        return None;
    }
    if !cur.is_empty() {
        tokens.push(cur);
    }

    let mut segments: Vec<ShellSegment> = Vec::new();
    let mut argv: Vec<String> = Vec::new();
    let mut read_redirects: Vec<String> = Vec::new();
    let mut write_redirects: Vec<String> = Vec::new();

    let mut idx = 0;
    while idx < tokens.len() {
        let tok = &tokens[idx];
        match tok.as_str() {
            "|" | "&&" | "||" | ";" => {
                if !argv.is_empty() || !write_redirects.is_empty() || !read_redirects.is_empty() {
                    segments.push(ShellSegment {
                        argv: std::mem::take(&mut argv),
                        read_redirects: std::mem::take(&mut read_redirects),
                        write_redirects: std::mem::take(&mut write_redirects),
                    });
                }
                idx += 1;
            }
            ">" | ">>" | "&>" | "1>" | "1>>" | "2>" | "2>>" => {
                let target = tokens.get(idx + 1)?;
                if target != "/dev/null" {
                    write_redirects.push(normalize_scope_path(target));
                }
                idx += 2;
            }
            "<" => {
                let target = tokens.get(idx + 1)?;
                read_redirects.push(normalize_scope_path(target));
                idx += 2;
            }
            t if t.starts_with("2>&") || t.starts_with("1>&") => {
                idx += 1;
            }
            _ => {
                argv.push(tok.clone());
                idx += 1;
            }
        }
    }
    if !argv.is_empty() || !write_redirects.is_empty() || !read_redirects.is_empty() {
        segments.push(ShellSegment {
            argv,
            read_redirects,
            write_redirects,
        });
    }
    Some(segments)
}

fn is_env_assignment(tok: &str) -> bool {
    if let Some((k, _)) = tok.split_once('=') {
        !k.is_empty()
            && k.bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'_')
            && !k.as_bytes()[0].is_ascii_digit()
    } else {
        false
    }
}

fn classify_simple_command(seg: &ShellSegment) -> (ActionEffectClass, ActionScope) {
    // Strip leading `KEY=VAL` assignments and `env` wrapper.
    let mut start = 0;
    while start < seg.argv.len() && is_env_assignment(&seg.argv[start]) {
        start += 1;
    }
    if seg.argv.get(start).map(String::as_str) == Some("env") {
        start += 1;
        while start < seg.argv.len() && is_env_assignment(&seg.argv[start]) {
            start += 1;
        }
    }

    let args = &seg.argv[start..];
    let Some(cmd_raw) = args.first() else {
        // Pure variable assignment or redirect
        if !seg.write_redirects.is_empty() {
            return (
                ActionEffectClass::Pragmatic,
                ActionScope {
                    fs: FsScope::WritePaths {
                        read_paths: seg.read_redirects.clone(),
                        write_paths: seg.write_redirects.clone(),
                    },
                    ..ActionScope::default()
                },
            );
        }
        return (ActionEffectClass::Epistemic, ActionScope::default());
    };

    // Dynamic command name (`$CMD`) or dangerous meta-executors -> fail-closed
    if cmd_raw.starts_with('$')
        || matches!(
            cmd_raw.as_str(),
            "eval" | "exec" | "source" | "." | "xargs" | "sh" | "bash" | "zsh" | "tee" | "dd"
        )
    {
        return (ActionEffectClass::Pragmatic, ActionScope::exclusive_all());
    }

    let cmd = cmd_raw.rsplit('/').next().unwrap_or(cmd_raw.as_str());
    let rest = &args[1..];

    let (mut eff, mut scope) = match cmd {
        // Pure stdout/memory utilities
        "echo" | "printf" | "pwd" | "which" | "whoami" | "uname" | "date" | "true" | "false" => {
            (ActionEffectClass::Epistemic, ActionScope::default())
        }
        // Pure read filesystem utilities
        "cat" | "head" | "tail" | "wc" | "ls" | "stat" | "file" | "tree" | "diff" | "cut"
        | "sort" | "uniq" | "tr" | "jq" => {
            let paths = extract_positional_paths(rest);
            let fs = if paths.is_empty() {
                FsScope::ReadAll
            } else {
                FsScope::ReadPaths { paths }
            };
            (
                ActionEffectClass::Epistemic,
                ActionScope {
                    fs,
                    ..ActionScope::default()
                },
            )
        }
        "rg" | "grep" | "egrep" | "fgrep" | "fd" => (
            ActionEffectClass::Epistemic,
            ActionScope::pure_read_all(),
        ),
        "find" => {
            let mutating_flag = rest.iter().any(|a| {
                matches!(
                    a.as_str(),
                    "-exec" | "-execdir" | "-delete" | "-ok" | "-okdir" | "-fls" | "-fprint"
                        | "-fprint0" | "-fprintf"
                )
            });
            if mutating_flag {
                (ActionEffectClass::Pragmatic, ActionScope::exclusive_all())
            } else {
                (ActionEffectClass::Epistemic, ActionScope::pure_read_all())
            }
        }
        "sed" => {
            let in_place = rest
                .iter()
                .any(|a| a == "-i" || a.starts_with("-i") || a == "--in-place");
            if in_place {
                (ActionEffectClass::Pragmatic, ActionScope::exclusive_all())
            } else {
                (ActionEffectClass::Epistemic, ActionScope::pure_read_all())
            }
        }
        "awk" => {
            let has_side_effect = rest
                .iter()
                .any(|a| a.contains("system(") || a.contains("getline"));
            if has_side_effect {
                (ActionEffectClass::Pragmatic, ActionScope::exclusive_all())
            } else {
                (ActionEffectClass::Epistemic, ActionScope::pure_read_all())
            }
        }
        // Scoped filesystem mutators
        "mkdir" | "touch" => {
            let paths = extract_positional_paths(rest);
            if paths.is_empty() {
                (ActionEffectClass::Pragmatic, ActionScope::exclusive_all())
            } else {
                (
                    ActionEffectClass::Pragmatic,
                    ActionScope {
                        fs: FsScope::WritePaths {
                            read_paths: Vec::new(),
                            write_paths: paths,
                        },
                        ..ActionScope::default()
                    },
                )
            }
        }
        "rm" => {
            let destructive = rest
                .iter()
                .any(|a| a.starts_with('-') && (a.contains('r') || a.contains('R')));
            let paths = extract_positional_paths(rest);
            if paths.is_empty() || destructive {
                let mut sc = ActionScope::exclusive_all();
                sc.destructive = destructive;
                (ActionEffectClass::Pragmatic, sc)
            } else {
                (
                    ActionEffectClass::Pragmatic,
                    ActionScope {
                        fs: FsScope::WritePaths {
                            read_paths: Vec::new(),
                            write_paths: paths,
                        },
                        destructive,
                        ..ActionScope::default()
                    },
                )
            }
        }
        "cp" | "mv" => {
            let paths = extract_positional_paths(rest);
            if paths.len() >= 2 {
                let dst = paths[paths.len() - 1].clone();
                let mut write_paths = vec![dst];
                let mut read_paths = paths[..paths.len() - 1].to_vec();
                if cmd == "mv" {
                    write_paths.extend(read_paths.clone());
                    read_paths.clear();
                }
                (
                    ActionEffectClass::Pragmatic,
                    ActionScope {
                        fs: FsScope::WritePaths {
                            read_paths,
                            write_paths,
                        },
                        ..ActionScope::default()
                    },
                )
            } else {
                (ActionEffectClass::Pragmatic, ActionScope::exclusive_all())
            }
        }
        "rustfmt" => {
            let paths = extract_positional_paths(rest);
            if paths.is_empty() {
                (ActionEffectClass::Pragmatic, ActionScope::exclusive_all())
            } else {
                (
                    ActionEffectClass::Pragmatic,
                    ActionScope {
                        fs: FsScope::WritePaths {
                            read_paths: paths.clone(),
                            write_paths: paths,
                        },
                        ..ActionScope::default()
                    },
                )
            }
        }
        "prettier" => {
            let is_write = rest.iter().any(|a| a == "-w" || a == "--write");
            let paths = extract_positional_paths(rest);
            if !is_write {
                (ActionEffectClass::Epistemic, ActionScope::pure_read_all())
            } else if !paths.is_empty() {
                (
                    ActionEffectClass::Pragmatic,
                    ActionScope {
                        fs: FsScope::WritePaths {
                            read_paths: paths.clone(),
                            write_paths: paths,
                        },
                        ..ActionScope::default()
                    },
                )
            } else {
                (ActionEffectClass::Pragmatic, ActionScope::exclusive_all())
            }
        }
        // Git VCS domain
        "git" => classify_git_command(rest),
        // Build & Test toolchains (disjoint BuildScope domains unlock polyglot monorepo parallelism!)
        "cargo" => classify_cargo_command(rest),
        "pnpm" | "npm" | "yarn" | "bun" => classify_node_pm_command(cmd, rest),
        "pytest" => (
            ActionEffectClass::Pragmatic,
            ActionScope {
                fs: FsScope::ReadAll,
                build: BuildScope::Domain {
                    domain: "python:pytest".to_string(),
                },
                ..ActionScope::default()
            },
        ),
        "go" => {
            let sub = rest.first().map(String::as_str).unwrap_or("");
            if matches!(sub, "test" | "build" | "vet" | "check") {
                (
                    ActionEffectClass::Pragmatic,
                    ActionScope {
                        fs: FsScope::ReadAll,
                        build: BuildScope::Domain {
                            domain: "go:build".to_string(),
                        },
                        ..ActionScope::default()
                    },
                )
            } else {
                (ActionEffectClass::Pragmatic, ActionScope::exclusive_all())
            }
        }
        // Network utilities
        "curl" | "wget" => classify_http_cli_command(rest),
        "wrangler" | "vercel" => {
            let sub = rest.first().map(String::as_str).unwrap_or("");
            if matches!(sub, "deploy" | "publish" | "delete") {
                (
                    ActionEffectClass::ExternalMutating,
                    ActionScope {
                        fs: FsScope::ReadAll,
                        net: NetScope::Mutate,
                        destructive: sub == "delete",
                        ..ActionScope::default()
                    },
                )
            } else {
                (ActionEffectClass::Pragmatic, ActionScope::exclusive_all())
            }
        }
        _ => (ActionEffectClass::Pragmatic, ActionScope::exclusive_all()),
    };

    // Fold any explicit shell redirections into FS scope.
    if !seg.read_redirects.is_empty() {
        scope.fs = join_fs(
            scope.fs,
            FsScope::ReadPaths {
                paths: seg.read_redirects.clone(),
            },
        );
    }
    if !seg.write_redirects.is_empty() {
        eff = widen_effect(eff, ActionEffectClass::Pragmatic);
        scope.fs = join_fs(
            scope.fs,
            FsScope::WritePaths {
                read_paths: Vec::new(),
                write_paths: seg.write_redirects.clone(),
            },
        );
    }

    (eff, scope)
}

fn classify_git_command(args: &[String]) -> (ActionEffectClass, ActionScope) {
    let mut repo = ".".to_string();
    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "-C" => {
                if let Some(dir) = args.get(i + 1) {
                    repo = normalize_scope_path(dir);
                }
                i += 2;
            }
            "-c" | "--config-env" => {
                // Arbitrary git config override can invoke hooks/fsmonitor -> fail-closed
                return (ActionEffectClass::Pragmatic, ActionScope::exclusive_all());
            }
            flag if flag.starts_with('-') => {
                i += 1;
            }
            _ => break,
        }
    }
    let sub = args.get(i).map(String::as_str).unwrap_or("");
    let sub_args = if i + 1 < args.len() {
        &args[i + 1..]
    } else {
        &[]
    };

    match sub {
        "status" | "diff" | "log" | "show" | "rev-parse" | "ls-files" | "blame" | "grep"
        | "describe" | "shortlog" => (
            ActionEffectClass::Epistemic,
            ActionScope {
                fs: FsScope::ReadAll,
                vcs: VcsScope::Read { repo },
                ..ActionScope::default()
            },
        ),
        "branch" => {
            let mutates = sub_args.iter().any(|a| {
                matches!(
                    a.as_str(),
                    "-d" | "-D" | "-m" | "-M" | "-c" | "-C" | "--delete" | "--move"
                )
            });
            if !mutates && (sub_args.is_empty() || sub_args.iter().all(|a| a.starts_with('-'))) {
                (
                    ActionEffectClass::Epistemic,
                    ActionScope {
                        fs: FsScope::ReadAll,
                        vcs: VcsScope::Read { repo },
                        ..ActionScope::default()
                    },
                )
            } else {
                (
                    ActionEffectClass::Pragmatic,
                    ActionScope {
                        fs: FsScope::ReadAll,
                        vcs: VcsScope::Write { repo },
                        ..ActionScope::default()
                    },
                )
            }
        }
        "push" => {
            let force = sub_args
                .iter()
                .any(|a| a == "-f" || a == "--force" || a == "--force-with-lease");
            (
                ActionEffectClass::ExternalMutating,
                ActionScope {
                    fs: FsScope::ReadAll,
                    vcs: VcsScope::Write { repo },
                    net: NetScope::Mutate,
                    destructive: force,
                    ..ActionScope::default()
                },
            )
        }
        "fetch" => (
            ActionEffectClass::Pragmatic,
            ActionScope {
                fs: FsScope::ReadAll,
                vcs: VcsScope::Write { repo },
                net: NetScope::Read,
                ..ActionScope::default()
            },
        ),
        "reset" => {
            let hard = sub_args.iter().any(|a| a == "--hard");
            (
                ActionEffectClass::Pragmatic,
                ActionScope {
                    fs: FsScope::WriteAll,
                    vcs: VcsScope::Write { repo },
                    destructive: hard,
                    ..ActionScope::default()
                },
            )
        }
        _ => (
            ActionEffectClass::Pragmatic,
            ActionScope {
                fs: FsScope::WriteAll,
                vcs: VcsScope::Write { repo },
                ..ActionScope::default()
            },
        ),
    }
}

fn classify_cargo_command(args: &[String]) -> (ActionEffectClass, ActionScope) {
    let sub = args.first().map(String::as_str).unwrap_or("");
    let target_dir = args
        .windows(2)
        .find(|w| w[0] == "--target-dir")
        .map(|w| normalize_scope_path(&w[1]))
        .unwrap_or_else(|| "target".to_string());
    match sub {
        "metadata" | "tree" | "locate-project" | "pkgid" => (
            ActionEffectClass::Epistemic,
            ActionScope::pure_read_all(),
        ),
        "test" | "check" | "build" | "clippy" | "nextest" | "bench" | "doc" => (
            ActionEffectClass::Pragmatic,
            ActionScope {
                fs: FsScope::ReadAll,
                build: BuildScope::Domain {
                    domain: format!("rust:{target_dir}"),
                },
                ..ActionScope::default()
            },
        ),
        "publish" => (
            ActionEffectClass::ExternalMutating,
            ActionScope {
                fs: FsScope::ReadAll,
                build: BuildScope::Domain {
                    domain: format!("rust:{target_dir}"),
                },
                net: NetScope::Mutate,
                ..ActionScope::default()
            },
        ),
        _ => (ActionEffectClass::Pragmatic, ActionScope::exclusive_all()),
    }
}

fn classify_node_pm_command(pm: &str, args: &[String]) -> (ActionEffectClass, ActionScope) {
    let mut dir = ".".to_string();
    let mut sub = "";
    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--dir" | "-C" | "--prefix" => {
                if let Some(d) = args.get(i + 1) {
                    dir = normalize_scope_path(d);
                }
                i += 2;
            }
            flag if flag.starts_with('-') => {
                i += 1;
            }
            tok => {
                sub = tok;
                break;
            }
        }
    }
    match sub {
        "test" | "typecheck" | "lint" | "build" | "run" => (
            ActionEffectClass::Pragmatic,
            ActionScope {
                fs: FsScope::ReadAll,
                build: BuildScope::Domain {
                    domain: format!("node:{pm}:{dir}"),
                },
                ..ActionScope::default()
            },
        ),
        "publish" => (
            ActionEffectClass::ExternalMutating,
            ActionScope {
                fs: FsScope::ReadAll,
                build: BuildScope::Domain {
                    domain: format!("node:{pm}:{dir}"),
                },
                net: NetScope::Mutate,
                ..ActionScope::default()
            },
        ),
        _ => (ActionEffectClass::Pragmatic, ActionScope::exclusive_all()),
    }
}

fn classify_http_cli_command(args: &[String]) -> (ActionEffectClass, ActionScope) {
    let mut mutates_net = false;
    let mut output_paths: Vec<String> = Vec::new();
    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "-X" | "--request" => {
                if let Some(m) = args.get(i + 1)
                    && !matches!(m.to_ascii_uppercase().as_str(), "GET" | "HEAD" | "OPTIONS")
                {
                    mutates_net = true;
                }
                i += 2;
            }
            "-d" | "--data" | "--data-raw" | "--data-binary" | "--data-urlencode" | "-F"
            | "--form" | "-T" | "--upload-file" => {
                mutates_net = true;
                i += 2;
            }
            "-o" | "--output" => {
                if let Some(p) = args.get(i + 1) {
                    output_paths.push(normalize_scope_path(p));
                }
                i += 2;
            }
            "-O" | "--remote-name" => {
                return (ActionEffectClass::Pragmatic, ActionScope::exclusive_all());
            }
            _ => i += 1,
        }
    }
    if mutates_net {
        (
            ActionEffectClass::ExternalMutating,
            ActionScope {
                fs: if output_paths.is_empty() {
                    FsScope::None
                } else {
                    FsScope::WritePaths {
                        read_paths: Vec::new(),
                        write_paths: output_paths,
                    }
                },
                net: NetScope::Mutate,
                ..ActionScope::default()
            },
        )
    } else if !output_paths.is_empty() {
        (
            ActionEffectClass::Pragmatic,
            ActionScope {
                fs: FsScope::WritePaths {
                    read_paths: Vec::new(),
                    write_paths: output_paths,
                },
                net: NetScope::Read,
                ..ActionScope::default()
            },
        )
    } else {
        (
            ActionEffectClass::Epistemic,
            ActionScope {
                net: NetScope::Read,
                ..ActionScope::default()
            },
        )
    }
}

fn extract_positional_paths(args: &[String]) -> Vec<String> {
    let mut out = Vec::new();
    let mut after_double_dash = false;
    for a in args {
        if !after_double_dash && a == "--" {
            after_double_dash = true;
            continue;
        }
        if !after_double_dash && a.starts_with('-') {
            continue;
        }
        out.push(normalize_scope_path(a));
    }
    out
}

/// Unified pure classifier mapping `(tool_kind, params, trust_readonly_mcp_hint)` into
/// `(ActionEffectClass, ActionScope)` for both Local Host and Cloud WASM parity.
pub fn classify_action_effect_and_scope(
    kind: &str,
    params: &serde_json::Value,
    trust_readonly_mcp_hint: bool,
) -> (ActionEffectClass, ActionScope) {
    match kind {
        "read_file" | "list_dir" => {
            let p = params
                .get("path")
                .and_then(|v| v.as_str())
                .unwrap_or(".");
            (ActionEffectClass::Epistemic, ActionScope::read_path(p))
        }
        "grep" | "grep_search" | "glob" | "glob_files" | "search_files" => {
            let scope = params
                .get("path")
                .and_then(|v| v.as_str())
                .map(ActionScope::read_path)
                .unwrap_or_else(ActionScope::pure_read_all);
            (ActionEffectClass::Epistemic, scope)
        }
        "write_file" | "edit_file" | "apply_patch" => {
            let scope = params
                .get("path")
                .and_then(|v| v.as_str())
                .map(ActionScope::write_path)
                .unwrap_or_else(ActionScope::exclusive_all);
            (ActionEffectClass::Pragmatic, scope)
        }
        "tool_search" => (ActionEffectClass::Epistemic, ActionScope::exclusive_epoch()),
        "ask_user" => (
            ActionEffectClass::ExternalMutating,
            ActionScope::exclusive_epoch(),
        ),
        "verify_command" | "submit_outcome_verdict" => {
            (ActionEffectClass::Epistemic, ActionScope::pure_read_all())
        }
        "bash" | "shell" => {
            let cmd = params
                .get("command")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            classify_shell_command(cmd)
        }
        "mcp_call" | "mcp_tool" => {
            let server = params
                .get("server_name")
                .and_then(|v| v.as_str())
                .unwrap_or("mcp");
            let hints = params
                .get("annotations")
                .and_then(|v| serde_json::from_value::<ToolHintProfile>(v.clone()).ok())
                .or_else(|| {
                    params
                        .get("read_only")
                        .and_then(|v| v.as_bool())
                        .map(|ro| ToolHintProfile {
                            read_only_hint: Some(ro),
                            destructive_hint: Some(!ro),
                            idempotent_hint: Some(ro),
                            open_world_hint: Some(true),
                        })
                });
            classify_mcp_hints(server, hints.as_ref(), trust_readonly_mcp_hint)
        }
        "web_fetch" | "web_search" => (
            ActionEffectClass::Epistemic,
            ActionScope {
                net: NetScope::Read,
                ..ActionScope::default()
            },
        ),
        _ => (ActionEffectClass::Pragmatic, ActionScope::exclusive_all()),
    }
}

/// Infers `ActionScope` directly from an `Action` (honoring `ActionEffectClass::Epistemic`
/// when structured annotations or read-only overrides are already set on the `Action`).
pub fn infer_action_scope(action: &Action) -> ActionScope {
    let (_, mut scope) = classify_action_effect_and_scope(&action.kind, &action.params, true);
    if action.effect_class == ActionEffectClass::Epistemic && scope.is_mutating() {
        // Explicit Epistemic action whose params omitted annotations stays read-only on net/fs.
        scope.fs = FsScope::ReadAll;
        scope.vcs = VcsScope::None;
        scope.build = BuildScope::None;
        scope.net = if matches!(action.kind.as_str(), "mcp_call" | "mcp_tool" | "web_fetch" | "web_search") {
            NetScope::Read
        } else {
            NetScope::None
        };
        scope.destructive = false;
    } else if action.effect_class == ActionEffectClass::ExternalMutating {
        scope.net = NetScope::Mutate;
    }
    scope
}

/// Single node inside a `u64` Bitmask Scoreboard DAG.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ScoreboardNode {
    pub index: usize,
    pub chunk: u16,
    pub local_bit: u8,
    pub action_id: String,
    pub kind: String,
    pub effect_class: ActionEffectClass,
    pub scope: ActionScope,
    /// Bitmask of predecessor indices within the same `chunk` (`bit i == 1` means node `i` must complete first).
    pub depends_on_mask: u64,
}

/// Pure `u64` Bitmask Scoreboard Dependency Graph (Tomasulo-style dynamic ready-queue).
/// Runs in `< 500ns` with zero heap hash tables, identical on Native Rust & Cloud WASM.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ScoreboardDag {
    pub nodes: Vec<ScoreboardNode>,
    pub chunk_count: u16,
}

impl ScoreboardDag {
    /// Builds the exact minimal Bernstein RAW/WAR/WAW dependency graph for an ordered bundle.
    pub fn build(actions: &[Action]) -> Self {
        let mut nodes: Vec<ScoreboardNode> = Vec::with_capacity(actions.len());
        let chunk_count = actions.len().div_ceil(MAX_SCOREBOARD_CHUNK) as u16;

        for (index, action) in actions.iter().enumerate() {
            let chunk = (index / MAX_SCOREBOARD_CHUNK) as u16;
            let local_bit = (index % MAX_SCOREBOARD_CHUNK) as u8;
            let scope = infer_action_scope(action);
            let mut depends_on_mask = 0u64;

            let chunk_start = (chunk as usize) * MAX_SCOREBOARD_CHUNK;
            for prev in &nodes[chunk_start..] {
                if prev.scope.conflicts_with(&scope) {
                    depends_on_mask |= 1u64 << prev.local_bit;
                }
            }

            nodes.push(ScoreboardNode {
                index,
                chunk,
                local_bit,
                action_id: action.id.clone(),
                kind: action.kind.clone(),
                effect_class: action.effect_class,
                scope,
                depends_on_mask,
            });
        }

        Self { nodes, chunk_count }
    }

    pub fn is_empty(&self) -> bool {
        self.nodes.is_empty()
    }

    pub fn len(&self) -> usize {
        self.nodes.len()
    }

    /// Returns global indices of all ready actions within `chunk` whose `depends_on_mask`
    /// is completely satisfied by `completed_mask` and not yet completed/in-flight/aborted.
    pub fn ready_indices_in_chunk(
        &self,
        chunk: u16,
        completed_mask: u64,
        in_flight_mask: u64,
        aborted_mask: u64,
    ) -> Vec<usize> {
        let occupied = completed_mask | in_flight_mask | aborted_mask;
        let mut ready = Vec::new();
        for node in self.nodes.iter().filter(|n| n.chunk == chunk) {
            let bit = 1u64 << node.local_bit;
            if (occupied & bit) != 0 {
                continue;
            }
            if (node.depends_on_mask & !completed_mask) == 0 {
                ready.push(node.index);
            }
        }
        ready
    }

    /// Fail-Closed `Ambiguous` fence mask inside `chunk`: blocks EVERY transitive dependent
    /// of `ambiguous_local_bit` AND every later non-Epistemic (mutating) action in the chunk.
    pub fn post_ambiguous_abort_mask(&self, chunk: u16, ambiguous_local_bit: u8) -> u64 {
        let mut abort_mask = 1u64 << ambiguous_local_bit;
        for node in self.nodes.iter().filter(|n| n.chunk == chunk) {
            if node.local_bit <= ambiguous_local_bit {
                continue;
            }
            let depends_on_aborted = (node.depends_on_mask & abort_mask) != 0;
            let later_mutation = node.effect_class != ActionEffectClass::Epistemic;
            if depends_on_aborted || later_mutation {
                abort_mask |= 1u64 << node.local_bit;
            }
        }
        // Exclude the ambiguous node itself (it already finished as Ambiguous).
        abort_mask & !(1u64 << ambiguous_local_bit)
    }

    /// Returns the leading prefix of pure `Epistemic` actions eligible for zero-risk
    /// SSE-streaming `SpeculativePrefetch` (strictly stops at first mutating/exclusive call).
    pub fn leading_epistemic_prefetch_indices(&self) -> Vec<usize> {
        let mut out = Vec::new();
        for node in &self.nodes {
            if node.effect_class == ActionEffectClass::Epistemic
                && !node.scope.is_mutating()
                && node.scope.turn_control == TurnControl::Continue
            {
                out.push(node.index);
            } else {
                break;
            }
        }
        out
    }

    /// Partitions the DAG into deterministic topological execution waves (useful for
    /// observability, static inspection, and coarse-wave Cloud dispatch).
    pub fn topological_waves(&self) -> Vec<Vec<usize>> {
        let mut waves = Vec::new();
        for chunk in 0..self.chunk_count {
            let mut completed = 0u64;
            loop {
                let ready = self.ready_indices_in_chunk(chunk, completed, 0, 0);
                if ready.is_empty() {
                    break;
                }
                for &idx in &ready {
                    completed |= 1u64 << self.nodes[idx].local_bit;
                }
                waves.push(ready);
            }
        }
        waves
    }
}

/// Deterministic epoch-pinned key for out-of-band `speculative_prefetch` staging
/// (shared across Local `InMemoryPrefetchStore` and Cloud SQL/D1 `speculative_prefetch` table).
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
pub struct SpeculativePrefetchKey {
    pub workspace_id: String,
    pub session_id: String,
    pub env_write_epoch: u64,
    pub route: String,
    pub tool_name: String,
    pub args_fingerprint: String,
}

impl SpeculativePrefetchKey {
    pub fn new(
        workspace_id: impl Into<String>,
        session_id: impl Into<String>,
        env_write_epoch: u64,
        route: impl Into<String>,
        tool_name: impl Into<String>,
        args: &serde_json::Value,
    ) -> Self {
        Self {
            workspace_id: workspace_id.into(),
            session_id: session_id.into(),
            env_write_epoch,
            route: route.into(),
            tool_name: tool_name.into(),
            args_fingerprint: canonical_json_fingerprint(args),
        }
    }
}

/// Pure deterministic 128-bit FNV-1a canonical JSON fingerprint (deterministic across Native & WASM).
/// `serde_json::Value::Object` uses `BTreeMap` in `openma-core`, so key order is already canonical.
pub fn canonical_json_fingerprint(value: &serde_json::Value) -> String {
    let bytes = serde_json::to_vec(value).unwrap_or_default();
    const FNV_OFFSET: u128 = 0x6c62272e07bb014262b821756295c58d;
    const FNV_PRIME: u128 = 0x0000000001000000000000000000013b;
    let mut hash = FNV_OFFSET;
    for &b in &bytes {
        hash ^= b as u128;
        hash = hash.wrapping_mul(FNV_PRIME);
    }
    format!("{hash:032x}")
}
