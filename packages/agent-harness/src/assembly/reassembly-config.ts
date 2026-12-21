import type { AgentConfig } from "@open-managed-agents/api-types";

/** How deferred tools loaded via `tool_search` are kept after compaction. */
export type PostCompactionToolRetention = "recent" | "all" | "clear";

export type ContextWindowPolicy = "summary" | "window_reset";

export interface ReassemblyConfig {
  perSkillTokenBudget: number;
  totalSkillTokenBudget: number;
  toolRetention: PostCompactionToolRetention;
  recentToolLimit: number;
  contextWindowPolicy: ContextWindowPolicy;
  /**
   * Optional raw policy name from agent metadata (allows custom policies
   * registered via `registerContextWindowPolicy` without core changes).
   */
  contextWindowPolicyName?: string;
  /**
   * Fraction of the trigger token budget at which `window_reset` injects a
   * nearing-limit usage warning reminding the model to persist working notes.
   * Defaults to 0.8 (80% used / 20% remaining).
   */
  windowResetWarningFraction?: number;
  /** Maximum characters per durable note file in `notes` (default 16_384). */
  windowResetNoteMaxChars?: number;
  /** Maximum number of active durable notes in `notes` (default 32). */
  windowResetMaxNotes?: number;
  /**
   * When true, `window_reset` policy tools (`history`, `notes`) are deferred
   * behind `tool_search` (for models with native tool loading) instead of
   * staying resident. Defaults to false.
   */
  windowResetDeferTools?: boolean;
}

const DEFAULT_PER_SKILL = 5_000;
const DEFAULT_TOTAL_SKILLS = 25_000;
const DEFAULT_RECENT_TOOLS = 32;
export const DEFAULT_WINDOW_RESET_WARNING_FRACTION = 0.8;
export const DEFAULT_WINDOW_RESET_NOTE_MAX_CHARS = 16_384;
export const DEFAULT_WINDOW_RESET_MAX_NOTES = 32;

function readString(metadata: Record<string, unknown>, key: string): string | undefined {
  const value = metadata[key];
  return typeof value === "string" ? value : undefined;
}

function readNumber(metadata: Record<string, unknown>, key: string): number | undefined {
  const value = metadata[key];
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function readBoolean(metadata: Record<string, unknown>, key: string): boolean | undefined {
  const value = metadata[key];
  return typeof value === "boolean" ? value : undefined;
}

export function resolveReassemblyConfig(agent: AgentConfig): ReassemblyConfig {
  const metadata = (agent.metadata ?? {}) as Record<string, unknown>;
  const oma = (metadata._oma ?? metadata.openma) as Record<string, unknown> | undefined;

  const perSkill = readNumber(metadata, "skill_reassembly_per_skill_tokens")
    ?? (oma && readNumber(oma, "skill_reassembly_per_skill_tokens"))
    ?? DEFAULT_PER_SKILL;

  const totalSkills = readNumber(metadata, "skill_reassembly_total_tokens")
    ?? (oma && readNumber(oma, "skill_reassembly_total_tokens"))
    ?? DEFAULT_TOTAL_SKILLS;

  const rawRetention =
    readString(metadata, "tool_search_post_compaction_retention")
    ?? (oma && readString(oma, "tool_search_post_compaction_retention"))
    ?? "recent";
  const toolRetention: PostCompactionToolRetention =
    rawRetention === "all" || rawRetention === "clear" || rawRetention === "recent"
      ? rawRetention
      : "recent";

  const recentLimit = readNumber(metadata, "tool_search_post_compaction_recent_limit")
    ?? (oma && readNumber(oma, "tool_search_post_compaction_recent_limit"))
    ?? DEFAULT_RECENT_TOOLS;

  const rawWindowPolicy =
    readString(metadata, "context_window_policy")
    ?? (oma && readString(oma, "context_window_policy"))
    ?? "summary";
  const normalizedWindowPolicy = rawWindowPolicy === "window-reset" ? "window_reset" : rawWindowPolicy;
  const contextWindowPolicy: ContextWindowPolicy =
    normalizedWindowPolicy === "window_reset" ? "window_reset" : "summary";

  const warningFraction = readNumber(metadata, "window_reset_warning_fraction")
    ?? (oma && readNumber(oma, "window_reset_warning_fraction"))
    ?? DEFAULT_WINDOW_RESET_WARNING_FRACTION;

  const noteMaxChars = readNumber(metadata, "window_reset_note_max_chars")
    ?? (oma && readNumber(oma, "window_reset_note_max_chars"))
    ?? DEFAULT_WINDOW_RESET_NOTE_MAX_CHARS;

  const maxNotes = readNumber(metadata, "window_reset_max_notes")
    ?? (oma && readNumber(oma, "window_reset_max_notes"))
    ?? DEFAULT_WINDOW_RESET_MAX_NOTES;

  const deferTools = readBoolean(metadata, "window_reset_defer_tools")
    ?? (oma && readBoolean(oma, "window_reset_defer_tools"))
    ?? false;

  return {
    perSkillTokenBudget: Math.max(256, Math.min(50_000, Math.floor(perSkill))),
    totalSkillTokenBudget: Math.max(1_000, Math.min(200_000, Math.floor(totalSkills))),
    toolRetention,
    recentToolLimit: Math.max(1, Math.min(256, Math.floor(recentLimit))),
    contextWindowPolicy,
    contextWindowPolicyName: normalizedWindowPolicy,
    windowResetWarningFraction: Math.min(0.98, Math.max(0.1, warningFraction)),
    windowResetNoteMaxChars: Math.max(512, Math.min(65_536, Math.floor(noteMaxChars))),
    windowResetMaxNotes: Math.max(1, Math.min(128, Math.floor(maxNotes))),
    windowResetDeferTools: deferTools,
  };
}
