/**
 * Native per-harness skill registration (ADR 0016).
 *
 * Skills are mounted once under `/oma/skills/<skillId>/<version>/<dir>/SKILL.md`
 * (outside the task workspace). Harnesses that support native skill discovery
 * look under their own isolated agent-home directories (under `/oma/agent-homes/...`),
 * such as:
 *   - Claude Code (`claude-code`): `$CLAUDE_CONFIG_DIR/skills/<name>`
 *   - Codex (`codex`): `$HOME/.agents/skills/<name>`
 *   - Gemini CLI (`gemini`): `$GEMINI_CLI_HOME/.gemini/skills/<name>`
 *   - Pi (`pi`): `$PI_CODING_AGENT_DIR/skills/<name>`
 *   - OpenCode (`opencode`): `$XDG_CONFIG_HOME/opencode/skills/<name>`
 *   - Goose (`goose`): `$XDG_CONFIG_HOME/goose/skills/<name>`
 *   - Copilot (`copilot`): `$HOME/.copilot/skills/<name>`
 *   - Qwen Code (`qwen-code`): `$HOME/.qwen/skills/<name>`
 *   - Kimi (`kimi`): `$KIMI_SHARE_DIR/skills/<name>`
 *   - Hermes (`hermes`): `$HERMES_HOME/skills/<name>`
 *
 * This module registers mounted skills into the selected harness's native
 * discovery directory via symlink with automatic copy fallback, never touching
 * the task's working directory.
 */
import { posix } from "node:path";
import { parseExecResult } from "@open-managed-agents/sandbox";

import type {
  AcpAgentStateBinding,
  AcpNativeStateAdapterId,
} from "./native-state.js";

export interface AcpMountedSkill {
  readonly skillId: string;
  readonly name?: string | null;
  /** Absolute path to the mounted SKILL.md (e.g. `/oma/skills/<id>/<ver>/<dir>/SKILL.md`). */
  readonly manifestPath: string;
}

export interface RegisteredAcpSkill {
  readonly skillId: string;
  readonly skillName: string;
  /** Source directory containing `SKILL.md` (under `/oma/skills/...`). */
  readonly sourceDir: string;
  /** Registered destination path inside the harness's native skills root. */
  readonly targetPath: string;
  readonly method: "symlink" | "copy";
}

export interface AcpSkillExecPort {
  exec(command: string, timeout?: number): Promise<string>;
}

export interface RegisterAcpHarnessSkillsInput {
  readonly binding: Pick<AcpAgentStateBinding, "adapterId" | "nativePath" | "agent">;
  readonly skills: readonly AcpMountedSkill[];
  /** Optional workspace root guarded against accidental writes. */
  readonly workspaceRoot?: string;
  /** `"symlink-or-copy"` (default) tries `ln -s` first and falls back to `cp -R`. */
  readonly mode?: "symlink-or-copy" | "copy";
}

/** True when the ACP adapter accepts `_meta.systemPrompt: { append }` on session setup. */
export function supportsAcpMetaSystemPrompt(
  adapterId: AcpNativeStateAdapterId | "opaque",
): boolean {
  return adapterId === "claude-code";
}

/**
 * Resolve the harness's native skill discovery directory inside its isolated
 * agent home (never inside the task workspace). Returns `null` for adapters
 * without a documented native skills directory.
 */
export function nativeSkillsDirectoryForAdapter(
  binding: Pick<AcpAgentStateBinding, "adapterId" | "nativePath" | "agent">,
): string | null {
  const env = binding.agent.env ?? {};
  const nativePath = stripTrailingSlash(binding.nativePath);
  switch (binding.adapterId) {
    case "claude-code":
      return `${stripTrailingSlash(env.CLAUDE_CONFIG_DIR || nativePath)}/skills`;
    case "codex":
      return `${stripTrailingSlash(env.HOME || `${nativePath}/home`)}/.agents/skills`;
    case "gemini":
      return `${stripTrailingSlash(env.GEMINI_CLI_HOME || nativePath)}/.gemini/skills`;
    case "pi":
      return `${stripTrailingSlash(env.PI_CODING_AGENT_DIR || `${nativePath}/home/.pi/agent`)}/skills`;
    case "opencode":
      return `${stripTrailingSlash(env.XDG_CONFIG_HOME || `${nativePath}/xdg-config`)}/opencode/skills`;
    case "goose":
      return `${stripTrailingSlash(env.XDG_CONFIG_HOME || `${nativePath}/xdg-config`)}/goose/skills`;
    case "copilot":
      return `${stripTrailingSlash(env.HOME || `${nativePath}/home`)}/.copilot/skills`;
    case "qwen-code":
      return `${stripTrailingSlash(env.HOME || `${nativePath}/home`)}/.qwen/skills`;
    case "kimi":
      return `${stripTrailingSlash(env.KIMI_SHARE_DIR || `${nativePath}/share`)}/skills`;
    case "hermes":
      return `${stripTrailingSlash(env.HERMES_HOME || nativePath)}/skills`;
    default:
      return null;
  }
}

/**
 * Register mounted skills from `/oma/skills/<id>/<ver>/...` into the selected
 * harness's native skills discovery directory via symlink (with copy fallback).
 */
export async function registerAcpHarnessSkills(
  sandbox: AcpSkillExecPort,
  input: RegisterAcpHarnessSkillsInput,
): Promise<RegisteredAcpSkill[]> {
  if (input.skills.length === 0) return [];
  const skillsRoot = nativeSkillsDirectoryForAdapter(input.binding);
  if (skillsRoot === null) return [];

  assertSafeAbsolutePath(skillsRoot, "native skills root");
  if (input.workspaceRoot !== undefined) {
    const ws = stripTrailingSlash(input.workspaceRoot);
    if (skillsRoot === ws || skillsRoot.startsWith(`${ws}/`)) {
      throw new Error(
        `Refusing to register native harness skills inside workspace root (${skillsRoot})`,
      );
    }
  }

  const mode = input.mode ?? "symlink-or-copy";
  const usedNames = new Set<string>();
  const plan: Array<{
    skillId: string;
    skillName: string;
    sourceDir: string;
    targetPath: string;
  }> = [];

  for (const skill of input.skills) {
    assertSafeAbsolutePath(skill.manifestPath, `skill manifest (${skill.skillId})`);
    const sourceDir = stripTrailingSlash(posix.dirname(skill.manifestPath));
    assertSafeAbsolutePath(sourceDir, `skill source dir (${skill.skillId})`);
    const baseName = sanitizeSkillName(
      skill.name?.trim() || posix.basename(sourceDir) || skill.skillId,
      skill.skillId,
    );
    let skillName = baseName;
    if (usedNames.has(skillName)) {
      const disambiguated = sanitizeSkillName(`${baseName}-${skill.skillId}`, skill.skillId);
      skillName = usedNames.has(disambiguated)
        ? `${disambiguated}-${usedNames.size + 1}`
        : disambiguated;
    }
    usedNames.add(skillName);
    plan.push({
      skillId: skill.skillId,
      skillName,
      sourceDir,
      targetPath: `${skillsRoot}/${skillName}`,
    });
  }

  const commands: string[] = ["set -eu", `mkdir -p -- ${shellQuote(skillsRoot)}`];
  for (const entry of plan) {
    const src = shellQuote(entry.sourceDir);
    const dst = shellQuote(entry.targetPath);
    const name = shellQuote(entry.skillName);
    if (mode === "copy") {
      commands.push(
        `rm -rf -- ${dst} && cp -R -- ${src} ${dst} && printf 'OMA_SKILL\\t%s\\tcopy\\n' ${name}`,
      );
    } else {
      commands.push(
        `rm -rf -- ${dst}; `
          + `if ln -s -- ${src} ${dst} 2>/dev/null; then `
          + `printf 'OMA_SKILL\\t%s\\tsymlink\\n' ${name}; `
          + `else rm -rf -- ${dst} && cp -R -- ${src} ${dst} && printf 'OMA_SKILL\\t%s\\tcopy\\n' ${name}; fi`,
      );
    }
  }

  const raw = await sandbox.exec(commands.join("\n"));
  const result = parseExecResult(raw);
  if (result.exitCode !== 0) {
    throw new Error(
      `Failed to register native harness skills under ${skillsRoot} (exit ${result.exitCode}): ${result.stderr || result.stdout}`,
    );
  }

  const methods = new Map<string, "symlink" | "copy">();
  for (const line of result.stdout.split("\n")) {
    if (!line.startsWith("OMA_SKILL\t")) continue;
    const [, name, method] = line.split("\t");
    if (name && (method === "symlink" || method === "copy")) {
      methods.set(name, method);
    }
  }

  return plan.map((entry) => ({
    ...entry,
    method: methods.get(entry.skillName) ?? (mode === "copy" ? "copy" : "symlink"),
  }));
}

function sanitizeSkillName(candidate: string, fallbackId: string): string {
  const cleaned = candidate
    .replaceAll("\\", "/")
    .split("/")
    .filter((segment) => segment.length > 0 && segment !== "." && segment !== "..")
    .at(-1)
    ?.replace(/^\.+/, "")
    .replace(/[^A-Za-z0-9._-]/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
  if (cleaned && cleaned.length > 0) return cleaned;
  const fallback = fallbackId.replace(/[^A-Za-z0-9._-]/g, "-").replace(/^\.+/, "");
  return fallback || "skill";
}

function assertSafeAbsolutePath(value: string, label: string): void {
  if (!value.startsWith("/") || value.includes("\0") || value.split("/").includes("..")) {
    throw new Error(`Unsafe ${label}: ${value}`);
  }
}

function stripTrailingSlash(value: string): string {
  return value.length > 1 ? value.replace(/\/+$/u, "") : value;
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}
