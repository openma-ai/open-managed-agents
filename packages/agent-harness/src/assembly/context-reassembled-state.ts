import type { AgentThreadContextCompactedEvent, SessionEvent } from "@open-managed-agents/shared";

export const CONTEXT_REASSEMBLED_WARNING_SOURCE = "oma.context_reassembled";

export interface ContextReassembledDetails {
  afterCompactionIndex: number;
  boundaryEventId?: string;
  policy?: "summary" | "window_reset";
  loadedToolNames: string[];
  loadedSkillIds: string[];
  inlinedSkillIds: string[];
}

export function isEffectiveCompactionBoundary(
  event: SessionEvent,
): event is AgentThreadContextCompactedEvent {
  if (event.type !== "agent.thread_context_compacted") return false;
  const summary = event.summary;
  return Boolean(
    summary?.some(
      (block) => (block.type === "text" && block.text.trim().length > 0)
        || block.type === "image"
        || block.type === "document",
    ),
  );
}

export function indexOfLastCompactionBoundary(events: readonly SessionEvent[]): number {
  for (let i = events.length - 1; i >= 0; i--) {
    if (isEffectiveCompactionBoundary(events[i]!)) return i;
  }
  return -1;
}

export function countCompactionBoundaries(events: readonly SessionEvent[]): number {
  let count = 0;
  for (const event of events) {
    if (isEffectiveCompactionBoundary(event)) count++;
  }
  return count;
}

export function indexOfLastContextReassembled(events: readonly SessionEvent[]): number {
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i];
    if (event.type === "session.warning" && event.source === CONTEXT_REASSEMBLED_WARNING_SOURCE) {
      return i;
    }
  }
  return -1;
}

export function needsPostCompactionReassembly(events: readonly SessionEvent[]): boolean {
  const compactionIdx = indexOfLastCompactionBoundary(events);
  if (compactionIdx < 0) return false;
  const reassemblyIdx = indexOfLastContextReassembled(events);
  return reassemblyIdx < compactionIdx;
}

function readStringArray(
  record: Record<string, unknown>,
  camelKey: string,
  snakeKey: string,
): string[] {
  const raw = record[camelKey] ?? record[snakeKey];
  if (!Array.isArray(raw)) return [];
  return raw.filter((item): item is string => typeof item === "string" && item.length > 0);
}

export function readContextReassembledDetails(
  events: readonly SessionEvent[],
): ContextReassembledDetails | undefined {
  const idx = indexOfLastContextReassembled(events);
  if (idx < 0) return undefined;
  const event = events[idx];
  if (event.type !== "session.warning") return undefined;
  const raw = event.details as Record<string, unknown> | undefined;
  if (!raw || typeof raw !== "object") return undefined;
  const afterIdx = raw.afterCompactionIndex ?? raw.after_compaction_index;
  if (typeof afterIdx !== "number") return undefined;
  const boundaryEventIdRaw = raw.boundaryEventId ?? raw.boundary_event_id;
  const boundaryEventId = typeof boundaryEventIdRaw === "string" && boundaryEventIdRaw.length > 0
    ? boundaryEventIdRaw
    : undefined;
  const policyRaw = raw.policy;
  const policy = policyRaw === "window_reset" || policyRaw === "summary" ? policyRaw : undefined;
  return {
    afterCompactionIndex: afterIdx,
    ...(boundaryEventId ? { boundaryEventId } : {}),
    ...(policy ? { policy } : {}),
    loadedToolNames: readStringArray(raw, "loadedToolNames", "loaded_tool_names"),
    loadedSkillIds: readStringArray(raw, "loadedSkillIds", "loaded_skill_ids"),
    inlinedSkillIds: readStringArray(raw, "inlinedSkillIds", "inlined_skill_ids"),
  };
}

export function matchesCompactionBoundary(
  events: readonly SessionEvent[],
  compactionIdx: number,
  details: ContextReassembledDetails | undefined,
): boolean {
  if (!details || compactionIdx < 0) return false;
  const boundaryEvent = events[compactionIdx];
  const boundaryEventId = typeof boundaryEvent?.id === "string" && boundaryEvent.id.length > 0
    ? boundaryEvent.id
    : undefined;
  if (boundaryEventId !== undefined && details.boundaryEventId !== undefined) {
    return details.boundaryEventId === boundaryEventId;
  }
  return details.afterCompactionIndex === compactionIdx;
}

export function broadcastContextReassembled(
  broadcast: (event: SessionEvent) => void,
  details: ContextReassembledDetails,
): void {
  const message = details.policy === "window_reset"
    ? "Context re-assembled after window reset"
    : "Context re-assembled after compaction";
  broadcast({
    type: "session.warning",
    source: CONTEXT_REASSEMBLED_WARNING_SOURCE,
    message,
    details: { ...details },
  });
}
