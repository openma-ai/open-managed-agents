import type { Model } from "@earendil-works/pi-ai";
import type { Api } from "@earendil-works/pi-ai";
import { estimateTextTokens } from "@earendil-works/pi-ai/utils/estimate";
import type { SessionEvent } from "@open-managed-agents/shared";
import type { SkillMountDescriptor } from "../skills";
import {
  broadcastContextReassembled,
  indexOfLastCompactionBoundary,
  matchesCompactionBoundary,
  needsPostCompactionReassembly,
  readContextReassembledDetails,
} from "./context-reassembled-state";
import { restoreLoadedSkillOrder, restoreLoadedToolOrder } from "./loaded-order";
import { restoreLoadedSkillIds } from "./loaded-skills-state";
import { restoreLoadedToolNames } from "./loaded-tools-state";
import type { ReassemblyConfig } from "./reassembly-config";
import {
  isSkillAutoInlinable,
  isSkillModelAccessible,
  resolveSkillPermission,
  type SkillAssemblyConfig,
} from "./skill-config";

export interface PostCompactionReassemblyResult {
  skillRetentionSection: string;
  retainedToolNames: string[];
  inlinedSkillIds: string[];
  applied: boolean;
}

function applyToolRetention(
  loadedOrder: string[],
  loadedSet: Set<string>,
  config: ReassemblyConfig,
  allowedToolNames?: ReadonlySet<string>,
): string[] {
  const isAllowed = (name: string) => !allowedToolNames || allowedToolNames.has(name);
  const loaded = [...loadedSet].filter(isAllowed);
  if (config.toolRetention === "clear") return [];
  if (config.toolRetention === "all") return loaded;
  const recent = loadedOrder.filter((name) => loadedSet.has(name) && isAllowed(name));
  const tail = recent.slice(-config.recentToolLimit);
  return tail.length > 0 ? tail : loaded.slice(-config.recentToolLimit);
}

export function buildLoadedSkillRetentionSection(input: {
  mounts: SkillMountDescriptor[];
  loadedSkillIdsOrdered: string[];
  config: ReassemblyConfig;
  model: Model<Api>;
  skillConfig?: Pick<SkillAssemblyConfig, "visibility" | "permissions">;
}): { section: string; inlinedSkillIds: string[] } {
  const { mounts, loadedSkillIdsOrdered, config, skillConfig } = input;
  const byId = new Map(mounts.map((mount) => [mount.skillId, mount]));
  const inlinedSkillIds: string[] = [];
  const sections: string[] = [];
  let usedTokens = 0;

  for (const skillId of [...loadedSkillIdsOrdered].reverse()) {
    const mount = byId.get(skillId);
    if (!mount) continue;
    // Never re-inject skills hidden (`off` / `user-only`) or denied (`deny`), and
    // never auto-inline skills that require confirmation (`ask`).
    if (!isSkillModelAccessible(mount, skillConfig)) continue;
    if (resolveSkillPermission(mount, skillConfig) === "ask") continue;

    if (!isSkillAutoInlinable(mount, skillConfig)) {
      sections.push(
        `<skill name="${mount.name}" reload="true">Read \`${mount.mountRoot}SKILL.md\`</skill>`,
      );
      inlinedSkillIds.push(skillId);
      continue;
    }

    const body = mount.body?.trim();
    if (!body) {
      sections.push(
        `<skill name="${mount.name}" reload="true">Read \`${mount.mountRoot}SKILL.md\`</skill>`,
      );
      inlinedSkillIds.push(skillId);
      continue;
    }
    const tokens = estimateTextTokens(body);
    if (tokens > config.perSkillTokenBudget) {
      sections.push(
        `<skill name="${mount.name}" reload="true">Read \`${mount.mountRoot}SKILL.md\`</skill>`,
      );
      inlinedSkillIds.push(skillId);
      continue;
    }
    if (usedTokens + tokens > config.totalSkillTokenBudget) break;
    usedTokens += tokens;
    sections.push(`<skill name="${mount.name}">\n${body}\n</skill>`);
    inlinedSkillIds.push(skillId);
  }

  if (sections.length === 0) return { section: "", inlinedSkillIds: [] };
  return {
    section: [
      "<post-compaction-loaded-skills>",
      ...sections,
      "</post-compaction-loaded-skills>",
    ].join("\n"),
    inlinedSkillIds,
  };
}

function mergeSkillLoadOrder(events: readonly SessionEvent[]): string[] {
  const skillOrder = restoreLoadedSkillOrder(events);
  const loadedSkillIds = [...restoreLoadedSkillIds(events)];
  const merged = skillOrder.filter((id) => loadedSkillIds.includes(id));
  for (const id of loadedSkillIds) {
    if (!merged.includes(id)) merged.push(id);
  }
  return merged;
}

/**
 * Resolve §6 post-compaction / post-window-reset re-assembly for the current
 * event log. Applies retention once per boundary (broadcasts
 * `oma.context_reassembled`), then rebuilds the skill retention section and
 * enforces live tool/skill permissions on every subsequent turn until the next
 * boundary.
 */
export function resolvePostCompactionAssembly(input: {
  events: readonly SessionEvent[];
  mounts: SkillMountDescriptor[];
  loadedTools: Set<string>;
  config: ReassemblyConfig;
  model: Model<Api>;
  broadcast: (event: SessionEvent) => void;
  /** Live set of enabled/permitted tool names; disables/denies cannot be restored across boundaries. */
  allowedToolNames?: ReadonlySet<string>;
  /** Skill visibility & permission policy; `deny`/`off`/`user-only`/`ask` cannot be bypassed on reassembly. */
  skillConfig?: Pick<SkillAssemblyConfig, "visibility" | "permissions">;
}): PostCompactionReassemblyResult {
  const compactionIdx = indexOfLastCompactionBoundary(input.events);
  if (compactionIdx < 0) {
    if (input.allowedToolNames) {
      for (const name of [...input.loadedTools]) {
        if (!input.allowedToolNames.has(name)) input.loadedTools.delete(name);
      }
    }
    return {
      skillRetentionSection: "",
      retainedToolNames: [...input.loadedTools],
      inlinedSkillIds: [],
      applied: false,
    };
  }

  const boundaryEvent = input.events[compactionIdx];
  const boundaryEventId = typeof boundaryEvent?.id === "string" && boundaryEvent.id.length > 0
    ? boundaryEvent.id
    : undefined;
  const boundaryPolicy =
    boundaryEvent?.type === "agent.thread_context_compacted" && boundaryEvent.policy === "window_reset"
      ? "window_reset"
      : "summary";

  const mountsById = new Map(input.mounts.map((mount) => [mount.skillId, mount]));
  const skillOrderFiltered = mergeSkillLoadOrder(input.events).filter((id) => {
    const mount = mountsById.get(id);
    if (!mount) return false;
    return isSkillModelAccessible(mount, input.skillConfig)
      && resolveSkillPermission(mount, input.skillConfig) !== "ask";
  });

  if (needsPostCompactionReassembly(input.events)) {
    const toolOrder = restoreLoadedToolOrder(input.events);
    const loadedToolSet = restoreLoadedToolNames(input.events);
    const retainedToolNames = applyToolRetention(
      toolOrder,
      loadedToolSet,
      input.config,
      input.allowedToolNames,
    );

    input.loadedTools.clear();
    for (const name of retainedToolNames) input.loadedTools.add(name);

    const { section, inlinedSkillIds } = buildLoadedSkillRetentionSection({
      mounts: input.mounts,
      loadedSkillIdsOrdered: skillOrderFiltered,
      config: input.config,
      model: input.model,
      skillConfig: input.skillConfig,
    });

    broadcastContextReassembled(input.broadcast, {
      afterCompactionIndex: compactionIdx,
      ...(boundaryEventId ? { boundaryEventId } : {}),
      policy: boundaryPolicy,
      loadedToolNames: retainedToolNames,
      loadedSkillIds: skillOrderFiltered,
      inlinedSkillIds,
    });

    return {
      skillRetentionSection: section,
      retainedToolNames,
      inlinedSkillIds,
      applied: true,
    };
  }

  const details = readContextReassembledDetails(input.events);
  if (matchesCompactionBoundary(input.events, compactionIdx, details)) {
    // Re-filter retained tools against live allowed tools + any tools loaded AFTER reassembly.
    const postReassemblyTools = [...input.loadedTools].filter(
      (name) => !input.allowedToolNames || input.allowedToolNames.has(name),
    );
    const retainedFiltered = details!.loadedToolNames.filter(
      (name) => !input.allowedToolNames || input.allowedToolNames.has(name),
    );
    const combined = new Set([...retainedFiltered, ...postReassemblyTools]);
    input.loadedTools.clear();
    for (const name of combined) input.loadedTools.add(name);

    const { section, inlinedSkillIds } = buildLoadedSkillRetentionSection({
      mounts: input.mounts,
      loadedSkillIdsOrdered: skillOrderFiltered,
      config: input.config,
      model: input.model,
      skillConfig: input.skillConfig,
    });
    return {
      skillRetentionSection: section,
      retainedToolNames: [...combined],
      inlinedSkillIds,
      applied: false,
    };
  }

  return {
    skillRetentionSection: "",
    retainedToolNames: [...input.loadedTools],
    inlinedSkillIds: [],
    applied: false,
  };
}
