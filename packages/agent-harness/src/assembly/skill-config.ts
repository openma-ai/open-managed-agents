import type { AgentConfig } from "@open-managed-agents/api-types";
import type { SkillMountDescriptor } from "../skills";

export type SkillMountMode = "progressive" | "budgeted" | "tool" | "inline";

/** Per-skill model visibility state. */
export type SkillVisibility = "on" | "name-only" | "user-only" | "off";

/** Per-skill permission policy (supports `*` wildcards). */
export type SkillPermission = "allow" | "deny" | "ask";

export interface SkillAssemblyConfig {
  mode: SkillMountMode;
  /** List budget as a fraction of the model context window (`budgeted` mode). */
  listBudgetFraction: number;
  /** Max characters per skill description in list modes. */
  maxDescriptionChars: number;
  /** Per-skill visibility overrides keyed by skillId, skill name, or `*` glob pattern. */
  visibility?: Record<string, SkillVisibility>;
  /** Per-skill permission overrides keyed by skillId, skill name, or `*` glob pattern. */
  permissions?: Record<string, SkillPermission>;
}

const DEFAULT_LIST_BUDGET = 0.02;
const DEFAULT_MAX_DESCRIPTION = 1024;

function readString(metadata: Record<string, unknown>, key: string): string | undefined {
  const value = metadata[key];
  return typeof value === "string" ? value : undefined;
}

function readNumber(metadata: Record<string, unknown>, key: string): number | undefined {
  const value = metadata[key];
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function normalizeVisibility(raw: unknown): SkillVisibility | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim().toLowerCase();
  if (trimmed === "on" || trimmed === "name-only" || trimmed === "user-only" || trimmed === "off") {
    return trimmed;
  }
  if (trimmed === "user-invocable-only") return "user-only";
  return undefined;
}

function normalizePermission(raw: unknown): SkillPermission | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim().toLowerCase();
  if (trimmed === "allow" || trimmed === "deny" || trimmed === "ask") {
    return trimmed;
  }
  return undefined;
}

function readRuleMap<T extends string>(
  metadata: Record<string, unknown>,
  oma: Record<string, unknown> | undefined,
  key: string,
  normalize: (value: unknown) => T | undefined,
): Record<string, T> | undefined {
  const sources = [oma?.[key], metadata[key]];
  const merged: Record<string, T> = {};
  let hasEntries = false;
  for (const source of sources) {
    if (!source || typeof source !== "object" || Array.isArray(source)) continue;
    for (const [pattern, rawVal] of Object.entries(source as Record<string, unknown>)) {
      if (!pattern.trim()) continue;
      const parsed = normalize(rawVal);
      if (parsed) {
        merged[pattern.trim()] = parsed;
        hasEntries = true;
      }
    }
  }
  return hasEntries ? merged : undefined;
}

export function resolveSkillAssemblyConfig(agent: AgentConfig): SkillAssemblyConfig {
  const metadata = (agent.metadata ?? {}) as Record<string, unknown>;
  const oma = (metadata._oma ?? metadata.openma) as Record<string, unknown> | undefined;
  const rawMode =
    readString(metadata, "skill_mount")
    ?? (oma && readString(oma, "skill_mount"))
    ?? "progressive";
  const mode: SkillMountMode =
    rawMode === "progressive"
    || rawMode === "budgeted"
    || rawMode === "tool"
    || rawMode === "inline"
      ? rawMode
      : "progressive";

  const listBudget = readNumber(metadata, "skill_list_budget")
    ?? (oma && readNumber(oma, "skill_list_budget"))
    ?? DEFAULT_LIST_BUDGET;

  const maxDesc = readNumber(metadata, "skill_description_max_chars")
    ?? (oma && readNumber(oma, "skill_description_max_chars"))
    ?? DEFAULT_MAX_DESCRIPTION;

  const visibility = readRuleMap(metadata, oma, "skill_visibility", normalizeVisibility);
  const permissions = readRuleMap(metadata, oma, "skill_permissions", normalizePermission);

  return {
    mode,
    listBudgetFraction: Math.min(0.5, Math.max(0.005, listBudget)),
    maxDescriptionChars: Math.max(64, Math.min(4096, Math.floor(maxDesc))),
    ...(visibility ? { visibility } : {}),
    ...(permissions ? { permissions } : {}),
  };
}

/** Simple `*` glob matcher (pure TS, no regex backtracking issues). */
export function matchSkillPattern(pattern: string, value: string): boolean {
  if (pattern === "*") return true;
  if (!pattern.includes("*")) return pattern === value;
  const parts = pattern.split("*");
  let pos = 0;
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i]!;
    if (i === 0) {
      if (!value.startsWith(part)) return false;
      pos = part.length;
      continue;
    }
    if (i === parts.length - 1) {
      if (part.length === 0) return true;
      const idx = value.lastIndexOf(part);
      return idx >= pos && idx + part.length === value.length;
    }
    const idx = value.indexOf(part, pos);
    if (idx < 0) return false;
    pos = idx + part.length;
  }
  return true;
}

function resolveRule<T extends string>(
  mount: Pick<SkillMountDescriptor, "skillId" | "name">,
  rules: Record<string, T> | undefined,
  fallback: T,
): T {
  if (!rules) return fallback;
  // Exact skillId match takes highest precedence, then exact skill name.
  if (Object.prototype.hasOwnProperty.call(rules, mount.skillId)) {
    return rules[mount.skillId]!;
  }
  if (Object.prototype.hasOwnProperty.call(rules, mount.name)) {
    return rules[mount.name]!;
  }
  // Wildcard patterns sorted by literal character specificity (most specific first).
  let bestScore = -1;
  let bestPattern = "";
  let bestValue: T | undefined;
  for (const [pattern, value] of Object.entries(rules)) {
    if (!pattern.includes("*")) continue;
    if (!matchSkillPattern(pattern, mount.skillId) && !matchSkillPattern(pattern, mount.name)) {
      continue;
    }
    const literalChars = pattern.replaceAll("*", "").length;
    if (literalChars > bestScore || (literalChars === bestScore && pattern > bestPattern)) {
      bestScore = literalChars;
      bestPattern = pattern;
      bestValue = value;
    }
  }
  return bestValue ?? fallback;
}

export function resolveSkillVisibility(
  mount: Pick<SkillMountDescriptor, "skillId" | "name">,
  config?: Pick<SkillAssemblyConfig, "visibility">,
): SkillVisibility {
  return resolveRule(mount, config?.visibility, "on");
}

export function resolveSkillPermission(
  mount: Pick<SkillMountDescriptor, "skillId" | "name">,
  config?: Pick<SkillAssemblyConfig, "permissions">,
): SkillPermission {
  return resolveRule(mount, config?.permissions, "allow");
}

/** Whether the model may discover or invoke this skill (excludes `off`, `user-only`, and `deny`). */
export function isSkillModelAccessible(
  mount: Pick<SkillMountDescriptor, "skillId" | "name">,
  config?: Pick<SkillAssemblyConfig, "visibility" | "permissions">,
): boolean {
  const visibility = resolveSkillVisibility(mount, config);
  if (visibility === "off" || visibility === "user-only") return false;
  const permission = resolveSkillPermission(mount, config);
  if (permission === "deny") return false;
  return true;
}

/** Whether a skill's SKILL.md body may be automatically inlined without explicit user confirmation. */
export function isSkillAutoInlinable(
  mount: Pick<SkillMountDescriptor, "skillId" | "name">,
  config?: Pick<SkillAssemblyConfig, "visibility" | "permissions">,
): boolean {
  if (!isSkillModelAccessible(mount, config)) return false;
  if (resolveSkillVisibility(mount, config) === "name-only") return false;
  if (resolveSkillPermission(mount, config) !== "allow") return false;
  return true;
}

/** Pi / default harness uses assembly-layer skill mounting instead of inlined SKILL.md. */
export function agentUsesAssemblySkillMount(agent: AgentConfig): boolean {
  const harness = agent.harness ?? "default";
  return harness === "default" || harness === "pi";
}

/** Whether custom skill mounts need SKILL.md bytes from storage (inline / tool / budgeted). */
export function skillMountsShouldFetchBodies(mode: SkillMountMode): boolean {
  return mode === "inline" || mode === "tool" || mode === "budgeted";
}
