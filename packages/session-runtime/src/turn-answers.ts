/**
 * What a batch of requires_action answers does (Claude Managed Agents). Only
 * answers to the parked idle's outstanding calls have effect: a late answer to
 * a closed call changes nothing, and a partial batch re-announces the remaining
 * ids without sampling. Decided over wire (snake_case) events.
 */

import {
  answeredToolCallIds,
  outstandingRequiresAction,
  toolResultIds,
} from "@open-managed-agents/session-runtime-contract/requires-action";

type WireEvent = { type?: string; [key: string]: unknown };

export type RequiresActionAnswerPlan =
  /** Every answer hit a closed call: nothing resumes. */
  | { type: "no_effect" }
  /** `remaining` is what stays outstanding; null when the batch is not a
   * batch has no actionable events or nothing is parked. */
  | { type: "proceed"; remaining: string[] | null };

function answeredCallId(event: WireEvent): unknown {
  if (event.type === "user.custom_tool_result") return event.custom_tool_use_id;
  if (event.type === "user.tool_result") return event.tool_use_id;
  if (event.type === "user.tool_confirmation") return event.tool_use_id;
  return undefined;
}

export function planRequiresActionAnswers(
  batch: readonly WireEvent[],
  /** History also fences messages admitted before the current park. */
  history: () => readonly WireEvent[],
): RequiresActionAnswerPlan {
  const actionable = batch.filter((event) => event.type !== "system.message");
  if (actionable.length === 0) {
    return { type: "proceed", remaining: null };
  }
  const batchIds = new Set(batch.map((event) => event.id).filter((id) => typeof id === "string"));
  const prior = history().filter((event) => typeof event.id !== "string" || !batchIds.has(event.id));
  const answeredNow = new Set(actionable.map(answeredCallId).filter((id): id is string => typeof id === "string"));
  const outstanding = outstandingRequiresAction(prior);
  // A user message may have been admitted while ordinary tools were still
  // running, then dequeued after their turn parked. Retain it in history but
  // keep the same custom-result barrier; it cannot authorize another sample.
  if (actionable.some((event) => answeredCallId(event) === undefined)) {
    return { type: "proceed", remaining: outstanding?.filter(id => !answeredNow.has(id)) ?? null };
  }
  // A durable worker `user.tool_result` may arrive for a call that was already
  // approved by `user.tool_confirmation(allow)`. Only an actual tool result (or
  // a prior `deny`) closes a `user.tool_result`; confirmations/custom answers
  // remain closed by `answeredToolCallIds`.
  const closedByResult = toolResultIds(prior);
  const deniedBefore = new Set(prior
    .filter((event) => event.type === "user.tool_confirmation" && event.result === "deny")
    .map((event) => event.tool_use_id)
    .filter((id): id is string => typeof id === "string"));
  const closedBefore = answeredToolCallIds(prior);
  const allClosed = actionable.every((event) => {
    const id = answeredCallId(event);
    if (typeof id !== "string") return false;
    if (event.type === "user.tool_result") {
      return closedByResult.has(id) || deniedBefore.has(id);
    }
    return closedBefore.has(id);
  });
  if (allClosed) return { type: "no_effect" };
  if (outstanding === null) return { type: "proceed", remaining: null };
  const hasWorkerResult = actionable.some((event) => event.type === "user.tool_result");
  if (!hasWorkerResult && !outstanding.some((id) => answeredNow.has(id))) return { type: "no_effect" };
  return { type: "proceed", remaining: outstanding.filter((id) => !answeredNow.has(id)) };
}
