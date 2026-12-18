import type { Event } from "./events";

function thread(event: Event) {
  return event.session_thread_id ?? "sthr_primary";
}

/** Check only a live close with an unanswered call, never every idle or history row. */
export function needsInterruptCheck(events: readonly Event[], close: Event): boolean {
  if (!close.id || (close.type !== "session.idle" && close.type !== "session.terminated")) return false;
  if (close.stop_reason?.type === "requires_action") return false;
  const answered = new Set<string>();
  for (let i = events.length - 2; i >= 0; i--) {
    const e = events[i]!;
    if (thread(e) !== thread(close)) continue;
    if (e.type === "session.idle" || e.type === "session.terminated" || e.type === "user.interrupt") break;
    if (!e.tool_use_id) continue;
    if (e.type === "tool.completed" || e.type === "tool.failed") answered.add(e.tool_use_id);
    if (e.type === "tool.started" && !answered.has(e.tool_use_id)) return true;
  }
  return false;
}

/** A stop may be stored but absent from SSE. Only the same thread's recorded
 * stop directly preceding this close is evidence. Never infer it from idle. */
export function restoreInterrupt(events: Event[], close: Event, newestFirst: Event[]): Event[] {
  const recent = newestFirst.filter(e => thread(e) === thread(close));
  const idx = recent.findIndex(e => e.id === close.id);
  if (idx < 0) return events;
  const stop = recent[idx + 1];
  if (stop?.type !== "user.interrupt" || !stop.id || events.some(e => e.id === stop.id)) return events;
  const at = events.indexOf(close);
  if (at < 0) return events;
  return [...events.slice(0, at), stop, ...events.slice(at)];
}
