/**
 * Ring-1 SubagentPool FSM state, capacity helpers, and fact-log replay (`INV-S10`, `INV-L7`).
 * Zero external dependencies, zero I/O, zero clocks, zero ambient types.
 */

export type SubagentStatus =
  | "idle"
  | "running"
  | "completed"
  | "interrupted"
  | "closed"
  | "failed";

export type SubagentStopReason = "end_turn" | "retries_exhausted" | "budget_reached";

export interface SubagentPendingMessage {
  readonly id: string;
  readonly text: string;
}

export type SubagentFactRecord =
  | { readonly type: "message_sent"; readonly id: string; readonly toThreadId: string; readonly text: string }
  | { readonly type: "message_received"; readonly threadId: string; readonly fromMessageId: string | null }
  | { readonly type: "running"; readonly threadId: string }
  | { readonly type: "idle"; readonly threadId: string; readonly interrupted: boolean }
  | { readonly type: "error"; readonly threadId: string }
  | { readonly type: "terminated"; readonly threadId: string }
  | { readonly type: "agent_message"; readonly threadId: string; readonly text: string };

export interface SubagentChildRecord {
  readonly threadId: string;
  readonly status: SubagentStatus;
  readonly activeTurn: boolean;
  readonly paused: boolean;
  readonly pending: readonly SubagentPendingMessage[];
  readonly output?: string;
  readonly error?: string;
}

export interface SubagentPoolState {
  readonly maxConcurrent: number;
  readonly pendingCreates: number;
  readonly parentAborted: boolean;
  readonly children: ReadonlyMap<string, SubagentChildRecord>;
}

export function initialSubagentPoolState(maxConcurrent = 8): SubagentPoolState {
  return {
    maxConcurrent,
    pendingCreates: 0,
    parentAborted: false,
    children: new Map(),
  };
}

/** Number of child threads currently executing a turn loop. */
export function activeSubagentCount(state: SubagentPoolState): number {
  let count = 0;
  for (const child of state.children.values()) {
    if (child.activeTurn) count += 1;
  }
  return count;
}

/** True when starting/creating one more concurrent child fits inside `maxConcurrent`. */
export function hasSubagentCapacity(state: SubagentPoolState): boolean {
  return activeSubagentCount(state) + state.pendingCreates < state.maxConcurrent;
}

/**
 * Pure deterministic fold reconstructing one child's durable status, output, and
 * undelivered FIFO pending queue from committed Session event facts.
 */
export function restoreSubagentFromFacts(
  threadId: string,
  facts: readonly SubagentFactRecord[],
): SubagentChildRecord {
  let status: SubagentStatus = "idle";
  let output: string | undefined;
  const delivered = new Set<string>();

  for (const fact of facts) {
    if (fact.type === "message_sent") continue;
    if (fact.threadId !== threadId) continue;
    if (fact.type === "terminated") status = "closed";
    // A prior process cannot still own a turn it reported as running.
    if (fact.type === "running") status = "interrupted";
    if (fact.type === "idle") {
      status = fact.interrupted ? "interrupted" : status === "failed" ? "failed" : "completed";
    }
    if (fact.type === "error") status = "failed";
    if (fact.type === "agent_message") output = fact.text;
    if (fact.type === "message_received" && fact.fromMessageId) {
      delivered.add(fact.fromMessageId);
    }
  }

  const seenPending = new Set<string>();
  const pending: SubagentPendingMessage[] = [];
  for (const fact of facts) {
    if (fact.type !== "message_sent") continue;
    if (fact.toThreadId !== threadId) continue;
    if (delivered.has(fact.id) || seenPending.has(fact.id)) continue;
    seenPending.add(fact.id);
    pending.push({ id: fact.id, text: fact.text });
  }

  return {
    threadId,
    status,
    activeTurn: false,
    paused: false,
    pending,
    ...(output !== undefined ? { output } : {}),
  };
}

/** True when no creations are in flight, no turn is running, and every child is closed. */
export function isSubagentPoolDrainedAndClosed(state: SubagentPoolState): boolean {
  if (state.pendingCreates !== 0) return false;
  for (const child of state.children.values()) {
    if (child.activeTurn || child.status !== "closed") return false;
  }
  return true;
}

/** Canonical discrete state hash for bounded BFS state-space exploration. */
export function hashSubagentPoolDiscreteState(state: SubagentPoolState): string {
  const childKeys = [...state.children.keys()].sort();
  const childParts = childKeys.map((threadId) => {
    const child = state.children.get(threadId)!;
    const pendingKey = child.pending.map((m) => m.id).join(",");
    return `${threadId}:${child.status}:${child.activeTurn ? "1" : "0"}:${child.paused ? "1" : "0"}:[${pendingKey}]:${child.output !== undefined ? "out" : "-"}${child.error !== undefined ? ":err" : ""}`;
  });
  return `mc=${state.maxConcurrent}|pc=${state.pendingCreates}|pa=${state.parentAborted ? "1" : "0"}|c={${childParts.join(";")}}`;
}
