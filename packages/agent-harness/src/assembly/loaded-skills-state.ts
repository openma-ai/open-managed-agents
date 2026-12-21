import type { SessionEvent } from "@open-managed-agents/shared";
import { indexOfLastCompactionBoundary } from "./context-reassembled-state";

export const SKILL_ASSEMBLY_WARNING_SOURCE = "oma.skill_assembly";

export function broadcastLoadedSkillIds(
  broadcast: (event: SessionEvent) => void,
  loadedSkillIds: string[],
): void {
  if (loadedSkillIds.length === 0) return;
  broadcast({
    type: "session.warning",
    source: SKILL_ASSEMBLY_WARNING_SOURCE,
    message: `Skill assembly loaded ${loadedSkillIds.length} skill(s)`,
    details: { loadedSkillIds },
  });
}

function restoreLoadedSkillIdsInRange(
  events: readonly SessionEvent[],
  startIdx: number,
): Set<string> {
  const loaded = new Set<string>();
  for (let i = startIdx; i < events.length; i++) {
    const event = events[i];
    if (!event || event.type !== "session.warning" || event.source !== SKILL_ASSEMBLY_WARNING_SOURCE) continue;
    const details = event.details as { loadedSkillIds?: unknown; loaded_skill_ids?: unknown } | undefined;
    const ids = details?.loadedSkillIds ?? details?.loaded_skill_ids;
    if (!Array.isArray(ids)) continue;
    for (const id of ids) {
      if (typeof id === "string" && id.length > 0) loaded.add(id);
    }
  }
  return loaded;
}

export function restoreLoadedSkillIds(events: readonly SessionEvent[]): Set<string> {
  return restoreLoadedSkillIdsInRange(events, 0);
}

/**
 * Restore skills explicitly loaded AFTER the latest compaction / window-reset boundary.
 * Pre-boundary loaded skills are governed by `<post-compaction-loaded-skills>` with
 * token budgets rather than blindly re-inlined in `<available-skills>`.
 */
export function restoreLoadedSkillIdsSinceLastBoundary(events: readonly SessionEvent[]): Set<string> {
  const boundaryIdx = indexOfLastCompactionBoundary(events);
  return restoreLoadedSkillIdsInRange(events, boundaryIdx >= 0 ? boundaryIdx + 1 : 0);
}
