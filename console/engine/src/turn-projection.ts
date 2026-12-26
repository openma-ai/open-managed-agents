import type { LiveEventRecord } from "./http-transport.ts";
import type { ManagedDeltaState } from "./managed-stream.ts";

export type ProjectedToolStatus = "pending" | "running" | "completed" | "failed" | "awaiting";

export interface ProjectedToolCall {
  readonly id: string;
  readonly name: string;
  readonly kind: "tool" | "mcp";
  readonly serverName?: string;
  readonly status: ProjectedToolStatus;
  readonly input: unknown;
  readonly output?: unknown;
  readonly isError: boolean;
}

export type ProjectedTurnStatus = "running" | "awaiting" | "completed" | "errored" | "idle";

export interface ProjectedTurn {
  readonly id: string;
  readonly threadId: string;
  readonly userText: string;
  readonly thinkingText: string;
  readonly assistantText: string;
  readonly tools: ReadonlyArray<ProjectedToolCall>;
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

/**
 * Pure headless projection from append-only CMA v2 `session_events` into
 * Backchat/v1-compatible conversational turns (user prompt -> paired tool calls
 * -> final assistant prose + timing metadata).
 */
export function projectEventsToTurns(
  events: ReadonlyArray<LiveEventRecord>,
  previewState?: ManagedDeltaState,
): ReadonlyArray<ProjectedTurn> {
  interface MutableTurn {
    id: string;
    threadId: string;
    userText: string;
    thinkingParts: string[];
    assistantParts: string[];
    tools: ProjectedToolCall[];
    toolIndexById: Map<string, number>;
    status: ProjectedTurnStatus;
    errorMessage?: string;
    startedAtMs: number;
    endedAtMs?: number;
  }

  const turns: MutableTurn[] = [];
  let current: MutableTurn | null = null;

  const ensureTurn = (ev: LiveEventRecord): MutableTurn => {
    if (current) return current;
    const created: MutableTurn = {
      id: ev.event_id,
      threadId: ev.thread_id,
      userText: "",
      thinkingParts: [],
      assistantParts: [],
      tools: [],
      toolIndexById: new Map(),
      status: "running",
      startedAtMs: ev.created_at_ms,
    };
    turns.push(created);
    current = created;
    return created;
  };

  for (const ev of events) {
    const rec = asRecord(ev.payload);

    if (ev.event_type === "user.message") {
      if (current && current.status === "running") {
        current.status = "completed";
        current.endedAtMs ??= ev.created_at_ms;
      }
      current = {
        id: ev.event_id,
        threadId: ev.thread_id,
        userText: extractEventText(ev.payload),
        thinkingParts: [],
        assistantParts: [],
        tools: [],
        toolIndexById: new Map(),
        status: "running",
        startedAtMs: ev.created_at_ms,
      };
      turns.push(current);
      continue;
    }

    const turn = ensureTurn(ev);

    switch (ev.event_type) {
      case "session.status_running":
        turn.status = "running";
        break;
      case "session.status_idle":
        if (rec?.stop_reason === "requires_action") {
          turn.status = "awaiting";
        } else if (turn.status !== "errored") {
          turn.status = "completed";
          turn.endedAtMs = ev.created_at_ms;
        }
        break;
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
      case "agent.mcp_tool_use": {
        const callId = resolveCallId(rec, ev.event_id);
        const name = resolveToolName(rec, ev.event_type);
        const serverName =
          typeof rec?.server_name === "string" ? rec.server_name : undefined;
        const input = rec && "input" in rec ? rec.input : rec ?? ev.payload;
        const existingIdx = turn.toolIndexById.get(callId);
        const entry: ProjectedToolCall = {
          id: callId,
          name,
          kind: ev.event_type === "agent.mcp_tool_use" ? "mcp" : "tool",
          serverName,
          status: "running",
          input,
          isError: false,
        };
        if (existingIdx !== undefined) {
          turn.tools[existingIdx] = entry;
        } else {
          turn.toolIndexById.set(callId, turn.tools.length);
          turn.tools.push(entry);
        }
        break;
      }
      case "agent.tool_result":
      case "agent.mcp_tool_result": {
        const callId = resolveCallId(rec, ev.event_id);
        const name = resolveToolName(rec, "tool");
        const isError = rec?.is_error === true || rec?.status === "error";
        const output = resolveToolOutput(rec, ev.payload);
        let idx = turn.toolIndexById.get(callId);
        if (idx === undefined) {
          // Fallback match by most recent unpaired tool with same name
          for (let i = turn.tools.length - 1; i >= 0; i -= 1) {
            const candidate = turn.tools[i]!;
            if (candidate.name === name && candidate.output === undefined) {
              idx = i;
              break;
            }
          }
        }
        if (idx !== undefined) {
          const prev = turn.tools[idx]!;
          turn.tools[idx] = {
            ...prev,
            status: isError ? "failed" : "completed",
            output,
            isError,
          };
        } else {
          turn.toolIndexById.set(callId, turn.tools.length);
          turn.tools.push({
            id: callId,
            name,
            kind: ev.event_type === "agent.mcp_tool_result" ? "mcp" : "tool",
            status: isError ? "failed" : "completed",
            input: undefined,
            output,
            isError,
          });
        }
        break;
      }
      default:
        // Internal transport/lifecycle events (session.mcp_delivered, user.mcp_tool_result, etc.)
        // remain in the authoritative EventLog / Trace tab without cluttering human chat turns.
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

  return turns.map((t) => {
    const elapsedSeconds =
      t.endedAtMs !== undefined && t.startedAtMs > 0
        ? Math.max(0, Math.round((t.endedAtMs - t.startedAtMs) / 1000))
        : undefined;
    return {
      id: t.id,
      threadId: t.threadId,
      userText: t.userText,
      thinkingText: t.thinkingParts.join("\n\n"),
      assistantText: t.assistantParts.join("\n\n"),
      tools: t.tools,
      status: t.status,
      errorMessage: t.errorMessage,
      startedAtMs: t.startedAtMs,
      endedAtMs: t.endedAtMs,
      elapsedSeconds,
    };
  });
}
