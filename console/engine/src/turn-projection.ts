import type { LiveEventRecord } from "./http-transport.ts";
import type { ManagedDeltaState } from "./managed-stream.ts";

export type ProjectedToolStatus =
  | "pending"
  | "running"
  | "completed"
  | "failed"
  | "awaiting"
  | "interrupted";

export interface ProjectedChildThread {
  readonly threadId: string;
  readonly parentThreadId: string;
  readonly callId?: string;
  readonly agentId?: string;
  readonly agentName?: string;
  readonly task: string;
  readonly shieldLevel?: string;
  readonly status: "running" | "completed" | "interrupted" | "errored";
  readonly tools: ReadonlyArray<ProjectedToolCall>;
  readonly assistantText: string;
  readonly errorMessage?: string;
  readonly startedAtMs: number;
  readonly endedAtMs?: number;
}

export interface ProjectedToolCall {
  readonly id: string;
  readonly name: string;
  readonly kind: "tool" | "mcp" | "subagent";
  readonly serverName?: string;
  readonly status: ProjectedToolStatus;
  readonly input: unknown;
  readonly output?: unknown;
  readonly isError: boolean;
  readonly interrupted?: boolean;
  readonly childThreadId?: string;
  readonly childThread?: ProjectedChildThread;
}

export type ProjectedTurnStatus =
  | "running"
  | "awaiting"
  | "completed"
  | "interrupted"
  | "errored"
  | "idle";

export type ProjectedOutcomeStatus =
  | "running"
  | "satisfied"
  | "needs_revision"
  | "max_iterations_reached"
  | "failed"
  | "interrupted";

export interface ProjectedOutcomeEvidence {
  readonly kind: string;
  readonly target: string;
  readonly exit_code?: number;
  readonly summary: string;
}

export interface ProjectedOutcomeEvaluation {
  readonly id: string;
  readonly outcomeId: string;
  readonly description?: string;
  readonly iteration: number;
  readonly maxIterations?: number;
  readonly status: ProjectedOutcomeStatus;
  readonly explanation?: string;
  readonly graderThreadId?: string;
  readonly graderThread?: ProjectedChildThread;
  readonly evidence: ReadonlyArray<ProjectedOutcomeEvidence>;
  readonly startedAtMs: number;
  readonly endedAtMs?: number;
}

export interface ProjectedTurn {
  readonly id: string;
  readonly threadId: string;
  readonly userText: string;
  readonly thinkingText: string;
  readonly assistantText: string;
  readonly tools: ReadonlyArray<ProjectedToolCall>;
  readonly subThreads: ReadonlyArray<ProjectedChildThread>;
  readonly outcomes: ReadonlyArray<ProjectedOutcomeEvaluation>;
  readonly status: ProjectedTurnStatus;
  readonly errorMessage?: string;
  readonly startedAtMs: number;
  readonly endedAtMs?: number;
  readonly elapsedSeconds?: number;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function isPrimaryThread(threadId: string): boolean {
  return !threadId || threadId === "main" || threadId === "sthr_primary";
}

function extractStopReason(rec: Record<string, unknown> | null): string | undefined {
  if (!rec) return undefined;
  const raw = rec.stop_reason;
  if (typeof raw === "string") return raw;
  const nested = asRecord(raw);
  if (nested && typeof nested.type === "string") return nested.type;
  return undefined;
}

function isQueuedSessionEvent(rec: Record<string, unknown> | null): boolean {
  if (!rec) return false;
  if (rec.delivery === "queued") return true;
  if ("processed_at" in rec && rec.processed_at === null) return true;
  return false;
}

function isToolUseEvent(eventType: string): boolean {
  return (
    eventType === "agent.tool_use" ||
    eventType === "agent.mcp_tool_use" ||
    eventType === "agent.custom_tool_use"
  );
}

function isToolResultEvent(eventType: string): boolean {
  return (
    eventType === "agent.tool_result" ||
    eventType === "agent.mcp_tool_result" ||
    eventType === "user.tool_result" ||
    eventType === "user.custom_tool_result" ||
    eventType === "user.mcp_tool_result"
  );
}

export function extractEventText(payload: unknown): string {
  if (typeof payload === "string") return payload;
  const rec = asRecord(payload);
  if (!rec) return payload === undefined || payload === null ? "" : JSON.stringify(payload);
  if (typeof rec.text === "string") return rec.text;
  if (typeof rec.content === "string") return rec.content;
  if (Array.isArray(rec.content)) {
    const joined = rec.content
      .map((block) => {
        const b = asRecord(block);
        return b && typeof b.text === "string" ? b.text : "";
      })
      .filter(Boolean)
      .join("\n");
    if (joined) return joined;
  } else {
    const nested = asRecord(rec.content);
    if (nested && typeof nested.text === "string") return nested.text;
  }
  if (typeof rec.message === "string") return rec.message;
  if (typeof rec.output === "string") return rec.output;
  if (typeof rec.stdout === "string") return rec.stdout;
  return JSON.stringify(payload);
}

function resolveCallId(rec: Record<string, unknown> | null, fallback: string): string {
  if (!rec) return fallback;
  for (const key of ["call_id", "tool_use_id", "mcp_tool_use_id", "id"]) {
    if (typeof rec[key] === "string" && rec[key]!.length > 0) return rec[key] as string;
  }
  return fallback;
}

function resolveToolName(rec: Record<string, unknown> | null, fallback: string): string {
  if (!rec) return fallback;
  for (const key of ["tool_name", "name"]) {
    if (typeof rec[key] === "string" && rec[key]!.length > 0) return rec[key] as string;
  }
  return fallback;
}

function resolveToolOutput(rec: Record<string, unknown> | null, rawPayload: unknown): unknown {
  if (!rec) return rawPayload;
  if ("output" in rec && rec.output !== undefined) return rec.output;
  if ("content" in rec && rec.content !== undefined) return rec.content;
  if ("result" in rec && rec.result !== undefined) return rec.result;
  if ("observation" in rec && rec.observation !== undefined) return rec.observation;
  return rawPayload;
}

function isSubagentToolName(name: string): boolean {
  return name === "general_subagent" || name.startsWith("call_agent_");
}

/**
 * Per-thread backward-scan interruption classifier (aligned 1:1 with Issue #777 / PR #780):
 *  - A child thread can report its own interruption directly via `session.thread_status_idle`
 *    with `interrupted === true` (even without a `user.interrupt` on that child thread).
 *  - A queued `user.interrupt` (`delivery === "queued"` or `processed_at === null`) NEVER
 *    prematurely marks an in-flight call as interrupted.
 *  - An approval pause (`stop_reason === "requires_action"`) NEVER confirms an earlier stop.
 *  - A late tool result ALWAYS takes precedence over interruption.
 *  - Call IDs are scoped strictly per `(thread_id, call_id)` so sibling threads never collide.
 */
export function computeInterruptedCallKeys(
  events: ReadonlyArray<LiveEventRecord>,
): ReadonlySet<string> {
  const threadState = new Map<string, "closed" | "interrupted">();
  const callsWithResult = new Set<string>();
  const interrupted = new Set<string>();

  for (let i = events.length - 1; i >= 0; i -= 1) {
    const ev = events[i]!;
    const thread = ev.thread_id || "main";
    const rec = asRecord(ev.payload);

    if (isToolResultEvent(ev.event_type)) {
      const cid = resolveCallId(rec, ev.event_id);
      const scoped = `${thread}::${cid}`;
      // Explicit interrupted tool_result keeps interruption mark; concrete results win!
      if (rec?.interrupted === true) {
        interrupted.add(scoped);
      } else {
        callsWithResult.add(scoped);
      }
      if (
        ev.event_type === "user.custom_tool_result" ||
        ev.event_type === "user.mcp_tool_result" ||
        ev.event_type === "user.tool_result"
      ) {
        threadState.delete(thread);
      }
      continue;
    }

    if (
      ev.event_type === "session.status_idle" ||
      ev.event_type === "session.status_terminated" ||
      ev.event_type === "session.thread_idle" ||
      ev.event_type === "session.thread_status_idle" ||
      ev.event_type === "session.thread_status_terminated"
    ) {
      const stopReason = extractStopReason(rec);
      if (stopReason === "requires_action") {
        // An approval / cold-hibernation pause cannot confirm an earlier stop.
        threadState.delete(thread);
      } else {
        const explicitAbort =
          (ev.event_type === "session.thread_status_idle" && rec?.interrupted === true) ||
          stopReason === "interrupted";
        threadState.set(thread, explicitAbort ? "interrupted" : "closed");
      }
    } else if (
      (ev.event_type === "user.message" && !isQueuedSessionEvent(rec)) ||
      ev.event_type === "user.tool_confirmation"
    ) {
      threadState.delete(thread);
    } else if (
      ev.event_type === "user.interrupt" &&
      !isQueuedSessionEvent(rec) &&
      threadState.has(thread)
    ) {
      threadState.set(thread, "interrupted");
    } else if (isToolUseEvent(ev.event_type) && threadState.get(thread) === "interrupted") {
      const cid = resolveCallId(rec, ev.event_id);
      const scoped = `${thread}::${cid}`;
      if (!callsWithResult.has(scoped)) {
        interrupted.add(scoped);
      }
    }
  }

  return interrupted;
}

/**
 * Pure headless multi-thread projection from append-only CMA v2 `session_events` into
 * Backchat/v1-compatible primary turns with nested child sub-agent threads & exact
 * Issue #777 interruption semantics.
 */
export function projectEventsToTurns(
  events: ReadonlyArray<LiveEventRecord>,
  previewState?: ManagedDeltaState,
): ReadonlyArray<ProjectedTurn> {
  const interruptedCalls = computeInterruptedCallKeys(events);

  interface MutableChildThread {
    threadId: string;
    parentThreadId: string;
    callId?: string;
    agentId?: string;
    agentName?: string;
    task: string;
    shieldLevel?: string;
    status: "running" | "completed" | "interrupted" | "errored";
    tools: ProjectedToolCall[];
    toolIndexById: Map<string, number>;
    assistantParts: string[];
    errorMessage?: string;
    startedAtMs: number;
    endedAtMs?: number;
  }

  interface MutableOutcomeEval {
    id: string;
    outcomeId: string;
    description?: string;
    iteration: number;
    maxIterations?: number;
    status: ProjectedOutcomeStatus;
    explanation?: string;
    graderThreadId?: string;
    evidence: ProjectedOutcomeEvidence[];
    startedAtMs: number;
    endedAtMs?: number;
  }

  interface MutableTurn {
    id: string;
    threadId: string;
    userText: string;
    thinkingParts: string[];
    assistantParts: string[];
    tools: ProjectedToolCall[];
    toolIndexById: Map<string, number>;
    childThreadIds: string[];
    outcomes: MutableOutcomeEval[];
    outcomeIndexByStartId: Map<string, number>;
    status: ProjectedTurnStatus;
    errorMessage?: string;
    startedAtMs: number;
    endedAtMs?: number;
  }

  const childThreadsById = new Map<string, MutableChildThread>();
  const childThreadIdByCallId = new Map<string, string>();

  const ensureChildThread = (
    threadId: string,
    startedAtMs: number,
    meta?: {
      parentThreadId?: string;
      callId?: string;
      agentId?: string;
      agentName?: string;
      task?: string;
      shieldLevel?: string;
    },
  ): MutableChildThread => {
    let existing = childThreadsById.get(threadId);
    if (!existing) {
      existing = {
        threadId,
        parentThreadId: meta?.parentThreadId ?? "main",
        callId: meta?.callId,
        agentId: meta?.agentId,
        agentName: meta?.agentName,
        task: meta?.task ?? "",
        shieldLevel: meta?.shieldLevel,
        status: "running",
        tools: [],
        toolIndexById: new Map(),
        assistantParts: [],
        startedAtMs,
      };
      childThreadsById.set(threadId, existing);
    } else if (meta) {
      if (meta.parentThreadId) existing.parentThreadId = meta.parentThreadId;
      if (meta.callId) existing.callId = meta.callId;
      if (meta.agentId) existing.agentId = meta.agentId;
      if (meta.agentName) existing.agentName = meta.agentName;
      if (meta.task && !existing.task) existing.task = meta.task;
      if (meta.shieldLevel) existing.shieldLevel = meta.shieldLevel;
    }
    if (existing.callId) {
      childThreadIdByCallId.set(existing.callId, threadId);
    }
    return existing;
  };

  const applyToolUse = (
    threadId: string,
    tools: ProjectedToolCall[],
    toolIndexById: Map<string, number>,
    ev: LiveEventRecord,
    rec: Record<string, unknown> | null,
  ) => {
    const callId = resolveCallId(rec, ev.event_id);
    const name = resolveToolName(rec, ev.event_type);
    const serverName = typeof rec?.server_name === "string" ? rec.server_name : undefined;
    const input = rec && "input" in rec ? rec.input : rec ?? ev.payload;
    const scoped = `${threadId}::${callId}`;
    const isInt = interruptedCalls.has(scoped);
    const linkedChildId = childThreadIdByCallId.get(callId);
    const kind: ProjectedToolCall["kind"] =
      ev.event_type === "agent.mcp_tool_use"
        ? "mcp"
        : isSubagentToolName(name) || linkedChildId
          ? "subagent"
          : "tool";

    const existingIdx = toolIndexById.get(callId);
    const entry: ProjectedToolCall = {
      id: callId,
      name,
      kind,
      serverName,
      status: isInt ? "interrupted" : "running",
      input,
      isError: false,
      interrupted: isInt || undefined,
      childThreadId: linkedChildId,
    };
    if (existingIdx !== undefined) {
      tools[existingIdx] = { ...tools[existingIdx]!, ...entry };
    } else {
      toolIndexById.set(callId, tools.length);
      tools.push(entry);
    }
  };

  const applyToolResult = (
    threadId: string,
    tools: ProjectedToolCall[],
    toolIndexById: Map<string, number>,
    ev: LiveEventRecord,
    rec: Record<string, unknown> | null,
  ) => {
    const callId = resolveCallId(rec, ev.event_id);
    const name = resolveToolName(rec, "tool");
    const isError = rec?.is_error === true || rec?.status === "error";
    const isInterrupted = rec?.interrupted === true;
    const output = resolveToolOutput(rec, ev.payload);
    const childThreadId =
      typeof rec?.child_thread_id === "string"
        ? rec.child_thread_id
        : childThreadIdByCallId.get(callId);
    if (childThreadId) {
      childThreadIdByCallId.set(callId, childThreadId);
    }

    let idx = toolIndexById.get(callId);
    if (idx === undefined) {
      for (let i = tools.length - 1; i >= 0; i -= 1) {
        const candidate = tools[i]!;
        if (candidate.name === name && candidate.output === undefined) {
          idx = i;
          break;
        }
      }
    }

    const nextStatus: ProjectedToolStatus = isInterrupted
      ? "interrupted"
      : isError
        ? "failed"
        : "completed";

    if (idx !== undefined) {
      const prev = tools[idx]!;
      tools[idx] = {
        ...prev,
        kind: childThreadId ? "subagent" : prev.kind,
        status: nextStatus,
        output,
        isError,
        interrupted: isInterrupted || undefined,
        childThreadId: childThreadId ?? prev.childThreadId,
      };
    } else {
      const scoped = `${threadId}::${callId}`;
      toolIndexById.set(callId, tools.length);
      tools.push({
        id: callId,
        name,
        kind:
          ev.event_type === "agent.mcp_tool_result"
            ? "mcp"
            : childThreadId || isSubagentToolName(name)
              ? "subagent"
              : "tool",
        status: interruptedCalls.has(scoped) && isInterrupted ? "interrupted" : nextStatus,
        input: undefined,
        output,
        isError,
        interrupted: isInterrupted || undefined,
        childThreadId,
      });
    }
  };

  const turns: MutableTurn[] = [];
  let current: MutableTurn | null = null;

  const ensureTurn = (ev: LiveEventRecord): MutableTurn => {
    if (current) return current;
    const created: MutableTurn = {
      id: ev.event_id,
      threadId: ev.thread_id || "main",
      userText: "",
      thinkingParts: [],
      assistantParts: [],
      tools: [],
      toolIndexById: new Map(),
      childThreadIds: [],
      outcomes: [],
      outcomeIndexByStartId: new Map(),
      status: "running",
      startedAtMs: ev.created_at_ms,
    };
    turns.push(created);
    current = created;
    return created;
  };

  for (const ev of events) {
    const threadId = ev.thread_id || "main";
    const rec = asRecord(ev.payload);

    // Non-primary child sub-agent thread events stay strictly isolated in `childThreadsById`
    // so they never fracture or overwrite the parent conversation turn!
    if (!isPrimaryThread(threadId)) {
      const child = ensureChildThread(threadId, ev.created_at_ms, {
        parentThreadId:
          typeof rec?.parent_thread_id === "string" ? rec.parent_thread_id : undefined,
        callId: typeof rec?.parent_call_id === "string" ? rec.parent_call_id : undefined,
        agentId: typeof rec?.agent_id === "string" ? rec.agent_id : undefined,
        agentName: typeof rec?.agent_name === "string" ? rec.agent_name : undefined,
      });

      switch (ev.event_type) {
        case "user.message": {
          const text = extractEventText(ev.payload);
          if (text && !child.task) child.task = text;
          break;
        }
        case "agent.tool_use":
        case "agent.mcp_tool_use":
        case "agent.custom_tool_use":
          applyToolUse(threadId, child.tools, child.toolIndexById, ev, rec);
          break;
        case "agent.tool_result":
        case "agent.mcp_tool_result":
          applyToolResult(threadId, child.tools, child.toolIndexById, ev, rec);
          break;
        case "agent.message": {
          const text = extractEventText(ev.payload);
          if (text) child.assistantParts.push(text);
          child.endedAtMs = ev.created_at_ms;
          break;
        }
        case "session.error": {
          child.status = "errored";
          child.errorMessage =
            typeof rec?.message === "string"
              ? rec.message
              : typeof rec?.error === "string"
                ? rec.error
                : extractEventText(ev.payload);
          child.endedAtMs = ev.created_at_ms;
          break;
        }
        case "session.thread_status_idle":
        case "session.thread_idle":
        case "session.status_idle": {
          const stopReason = extractStopReason(rec);
          if (rec?.interrupted === true || stopReason === "interrupted") {
            child.status = "interrupted";
          } else if (stopReason === "error" || rec?.error) {
            child.status = "errored";
            if (typeof rec?.error === "string" && !child.errorMessage) {
              child.errorMessage = rec.error;
            }
          } else if (child.status !== "errored") {
            child.status = "completed";
          }
          if (typeof rec?.output_text === "string" && rec.output_text && child.assistantParts.length === 0) {
            child.assistantParts.push(rec.output_text);
          }
          child.endedAtMs = ev.created_at_ms;
          break;
        }
        default:
          break;
      }
      continue;
    }

    // Primary thread (`main`)
    if (ev.event_type === "user.message") {
      if (current && current.status === "running") {
        current.status = "completed";
        current.endedAtMs ??= ev.created_at_ms;
      }
      current = {
        id: ev.event_id,
        threadId,
        userText: extractEventText(ev.payload),
        thinkingParts: [],
        assistantParts: [],
        tools: [],
        toolIndexById: new Map(),
        childThreadIds: [],
        outcomes: [],
        outcomeIndexByStartId: new Map(),
        status: "running",
        startedAtMs: ev.created_at_ms,
      };
      turns.push(current);
      continue;
    }

    const turn = ensureTurn(ev);

    switch (ev.event_type) {
      case "user.define_outcome": {
        const desc =
          typeof rec?.description === "string"
            ? rec.description
            : extractEventText(ev.payload);
        if (!turn.userText && desc) {
          turn.userText = `Outcome: ${desc}`;
        }
        break;
      }
      case "span.outcome_evaluation_start": {
        const outcomeId = typeof rec?.outcome_id === "string" ? rec.outcome_id : ev.event_id;
        const iteration = typeof rec?.iteration === "number" ? rec.iteration : 0;
        const maxIterations =
          typeof rec?.max_iterations === "number" ? rec.max_iterations : undefined;
        const description = typeof rec?.description === "string" ? rec.description : undefined;
        const graderThreadId =
          typeof rec?.grader_thread_id === "string" ? rec.grader_thread_id : undefined;
        if (graderThreadId && !turn.childThreadIds.includes(graderThreadId)) {
          turn.childThreadIds.push(graderThreadId);
        }
        turn.outcomeIndexByStartId.set(ev.event_id, turn.outcomes.length);
        turn.outcomes.push({
          id: ev.event_id,
          outcomeId,
          description,
          iteration,
          maxIterations,
          status: "running",
          graderThreadId,
          evidence: [],
          startedAtMs: ev.created_at_ms,
        });
        break;
      }
      case "span.outcome_evaluation_end": {
        const startId =
          typeof rec?.outcome_evaluation_start_id === "string"
            ? rec.outcome_evaluation_start_id
            : undefined;
        const outcomeId = typeof rec?.outcome_id === "string" ? rec.outcome_id : ev.event_id;
        const iteration = typeof rec?.iteration === "number" ? rec.iteration : 0;
        const rawResult = typeof rec?.result === "string" ? rec.result : "failed";
        const status: ProjectedOutcomeStatus =
          rawResult === "satisfied" ||
          rawResult === "needs_revision" ||
          rawResult === "max_iterations_reached" ||
          rawResult === "failed" ||
          rawResult === "interrupted"
            ? rawResult
            : "failed";
        const explanation =
          typeof rec?.explanation === "string"
            ? rec.explanation
            : typeof rec?.feedback === "string"
              ? rec.feedback
              : undefined;
        const graderThreadId =
          typeof rec?.grader_thread_id === "string" ? rec.grader_thread_id : undefined;
        const rawEvidence = Array.isArray(rec?.evidence) ? rec.evidence : [];
        const evidence: ProjectedOutcomeEvidence[] = rawEvidence
          .map((item) => asRecord(item))
          .filter((item): item is Record<string, unknown> => Boolean(item))
          .map((item) => ({
            kind: typeof item.kind === "string" ? item.kind : "file",
            target: typeof item.target === "string" ? item.target : "",
            exit_code: typeof item.exit_code === "number" ? item.exit_code : undefined,
            summary: typeof item.summary === "string" ? item.summary : "",
          }));

        let idx = startId ? turn.outcomeIndexByStartId.get(startId) : undefined;
        if (idx === undefined) {
          for (let i = turn.outcomes.length - 1; i >= 0; i -= 1) {
            if (
              turn.outcomes[i]!.outcomeId === outcomeId &&
              turn.outcomes[i]!.iteration === iteration
            ) {
              idx = i;
              break;
            }
          }
        }
        if (idx !== undefined) {
          const prev = turn.outcomes[idx]!;
          prev.status = status;
          prev.explanation = explanation ?? prev.explanation;
          prev.graderThreadId = graderThreadId ?? prev.graderThreadId;
          prev.evidence = evidence;
          prev.endedAtMs = ev.created_at_ms;
        } else {
          turn.outcomes.push({
            id: ev.event_id,
            outcomeId,
            iteration,
            status,
            explanation,
            graderThreadId,
            evidence,
            startedAtMs: ev.created_at_ms,
            endedAtMs: ev.created_at_ms,
          });
        }
        if (graderThreadId && !turn.childThreadIds.includes(graderThreadId)) {
          turn.childThreadIds.push(graderThreadId);
        }
        break;
      }
      case "session.thread_created": {
        const childTid = typeof rec?.child_thread_id === "string" ? rec.child_thread_id : "";
        if (childTid) {
          const callId = typeof rec?.call_id === "string" ? rec.call_id : undefined;
          ensureChildThread(childTid, ev.created_at_ms, {
            parentThreadId:
              typeof rec?.parent_thread_id === "string" ? rec.parent_thread_id : threadId,
            callId,
            agentId: typeof rec?.agent_id === "string" ? rec.agent_id : undefined,
            agentName: typeof rec?.agent_name === "string" ? rec.agent_name : undefined,
            task: typeof rec?.task === "string" ? rec.task : "",
            shieldLevel: typeof rec?.shield_level === "string" ? rec.shield_level : undefined,
          });
          if (!turn.childThreadIds.includes(childTid)) {
            turn.childThreadIds.push(childTid);
          }
          if (callId) {
            const idx = turn.toolIndexById.get(callId);
            if (idx !== undefined) {
              turn.tools[idx] = {
                ...turn.tools[idx]!,
                kind: "subagent",
                childThreadId: childTid,
              };
            }
          }
        }
        break;
      }
      case "session.status_running":
        turn.status = "running";
        break;
      case "session.status_idle": {
        const stopReason = extractStopReason(rec);
        if (stopReason === "requires_action") {
          turn.status = "awaiting";
        } else if (stopReason === "interrupted" || rec?.interrupted === true) {
          turn.status = "interrupted";
          turn.endedAtMs = ev.created_at_ms;
        } else if (turn.status !== "errored") {
          turn.status = "completed";
          turn.endedAtMs = ev.created_at_ms;
        }
        break;
      }
      case "session.error":
        turn.status = "errored";
        turn.errorMessage =
          typeof rec?.error === "string"
            ? rec.error
            : typeof rec?.message === "string"
              ? rec.message
              : extractEventText(ev.payload);
        turn.endedAtMs = ev.created_at_ms;
        break;
      case "agent.thinking": {
        const text = extractEventText(ev.payload);
        if (text) turn.thinkingParts.push(text);
        break;
      }
      case "agent.message": {
        const text = extractEventText(ev.payload);
        if (text) turn.assistantParts.push(text);
        turn.endedAtMs = ev.created_at_ms;
        break;
      }
      case "agent.tool_use":
      case "agent.mcp_tool_use":
      case "agent.custom_tool_use":
        applyToolUse(threadId, turn.tools, turn.toolIndexById, ev, rec);
        break;
      case "agent.tool_result":
      case "agent.mcp_tool_result":
        applyToolResult(threadId, turn.tools, turn.toolIndexById, ev, rec);
        break;
      default:
        break;
    }
  }

  if (previewState && previewState.kinds.size > 0 && current) {
    const activeTurn = current as MutableTurn;
    for (const [id, kind] of previewState.kinds.entries()) {
      const previewThread = previewState.threads.get(id) ?? "main";
      if (previewThread !== activeTurn.threadId) continue;
      if (kind === "agent.message") {
        const liveText = previewState.text.get(id) ?? "";
        if (liveText.length > 0) {
          activeTurn.assistantParts.push(liveText);
        }
      } else if (kind === "agent.thinking" && activeTurn.thinkingParts.length === 0) {
        activeTurn.thinkingParts.push("Thinking...");
      }
    }
  }

  const finalizeChild = (c: MutableChildThread): ProjectedChildThread => ({
    threadId: c.threadId,
    parentThreadId: c.parentThreadId,
    callId: c.callId,
    agentId: c.agentId,
    agentName: c.agentName,
    task: c.task,
    shieldLevel: c.shieldLevel,
    status: c.status,
    tools: c.tools,
    assistantText: c.assistantParts.join("\n\n"),
    errorMessage: c.errorMessage,
    startedAtMs: c.startedAtMs,
    endedAtMs: c.endedAtMs,
  });

  const finalizedChildren = new Map<string, ProjectedChildThread>();
  for (const [tid, c] of childThreadsById.entries()) {
    finalizedChildren.set(tid, finalizeChild(c));
  }

  return turns.map((t) => {
    const elapsedSeconds =
      t.endedAtMs !== undefined && t.startedAtMs > 0
        ? Math.max(0, Math.round((t.endedAtMs - t.startedAtMs) / 1000))
        : undefined;

    const linkedChildIds = new Set<string>(t.childThreadIds);
    const enrichedTools = t.tools.map((tool) => {
      const childTid = tool.childThreadId ?? childThreadIdByCallId.get(tool.id);
      if (childTid) {
        linkedChildIds.add(childTid);
        const child = finalizedChildren.get(childTid);
        if (child) {
          return {
            ...tool,
            kind: "subagent" as const,
            childThreadId: childTid,
            childThread: child,
          };
        }
      }
      return tool;
    });

    const outcomes: ProjectedOutcomeEvaluation[] = t.outcomes.map((o) => {
      const graderThread = o.graderThreadId
        ? finalizedChildren.get(o.graderThreadId)
        : undefined;
      return {
        id: o.id,
        outcomeId: o.outcomeId,
        description: o.description,
        iteration: o.iteration,
        maxIterations: o.maxIterations,
        status: o.status,
        explanation: o.explanation,
        graderThreadId: o.graderThreadId,
        graderThread,
        evidence: o.evidence,
        startedAtMs: o.startedAtMs,
        endedAtMs: o.endedAtMs,
      };
    });

    const subThreads: ProjectedChildThread[] = [];
    for (const cid of linkedChildIds) {
      const child = finalizedChildren.get(cid);
      if (child) subThreads.push(child);
    }

    return {
      id: t.id,
      threadId: t.threadId,
      userText: t.userText,
      thinkingText: t.thinkingParts.join("\n\n"),
      assistantText: t.assistantParts.join("\n\n"),
      tools: enrichedTools,
      subThreads,
      outcomes,
      status: t.status,
      errorMessage: t.errorMessage,
      startedAtMs: t.startedAtMs,
      endedAtMs: t.endedAtMs,
      elapsedSeconds,
    };
  });
}
