import type { AgentUITurnState } from "@openma/common/agent-ui";
import {
  AgentUITurnView,
  projectAcpChatTurn,
  type AgentUITurnLabels,
  type AgentUITurnSlots,
} from "@openma/common/chat-ui";
import type { CanonicalChatTurn } from "@openma/common/session-events/managed";
import { Markdown } from "../Markdown";
import { hasQueuedUserMessage } from "../../lib/session-event-queue";
import {
  Tool,
  ToolContent,
  ToolHeader,
  ToolInput,
  ToolOutput,
} from "../ai-elements/tool";

export interface CanonicalSessionTurnProps {
  turn: CanonicalChatTurn;
  projectedTurn?: AgentUITurnState;
  sessionId?: string;
}

/**
 * Managed owns the wire vocabulary; OpenMA common owns the conversation turn.
 * This adapter is deliberately pure so SessionDetail never rebuilds chat UI.
 */
export function projectCanonicalSessionTurn(
  turn: CanonicalChatTurn,
  options: { activeTurnId?: string } = {},
): AgentUITurnState {
  // A queued user.message / turn.queued has no assistant output yet.
  // Projecting it as "running" would make AgentChatView treat it as a live
  // turn. Project it as settled and let AgentUITurnView override the frame
  // status to `queued`; once delivery upgrades to processed, running wins.
  const queued = hasQueuedUserMessage(turn.rawEvents);
  return projectAcpChatTurn(
    {
      id: turn.id,
      promptText: turn.userText,
      events: turn.rawEvents.map((payload) => ({ payload })),
      assistantText: turn.render.assistantText,
      // Real duration from the turn's own event timestamps (processed_at).
      ...(turn.startedAt ? { startedAt: turn.startedAt } : {}),
      ...(turn.endedAt ? { endedAt: turn.endedAt } : {}),
      status: queued
        ? "complete"
        // Only the projection's single active turn may animate; any other
        // turn still marked running is a stale fragment and is shown settled.
        : turn.status === "running" && options.activeTurnId !== undefined && options.activeTurnId !== turn.id
          ? "complete"
          : canonicalTurnStatus(turn.status),
      errorMessage: turn.status === "errored"
        ? turn.render.notes.join("\n") || "The turn failed."
        : undefined,
    },
    { rendered: turn.render },
  );
}

export function CanonicalSessionTurn({
  turn,
  projectedTurn = projectCanonicalSessionTurn(turn),
  sessionId,
}: CanonicalSessionTurnProps) {
  const queued = hasQueuedUserMessage(turn.rawEvents);
  return (
    <div className="contents" data-canonical-turn-status={turn.status}>
    <AgentUITurnView
      className={queued ? "opacity-80" : undefined}
      frameStatus={queued ? "queued" : undefined}
      labels={MANAGED_TURN_LABELS}
      sessionId={sessionId}
      slots={managedTurnSlots(turn)}
      thoughts="history"
      turn={projectedTurn}
    />
    </div>
  );
}

const MANAGED_TURN_LABELS: AgentUITurnLabels = {
  workingFor: (seconds) => `Working for ${formatElapsed(seconds)}`,
  workedFor: (seconds) => `Worked for ${formatElapsed(seconds)}`,
  thinking: "Thinking…",
  thoughtFor: (seconds) => `Thought for ${formatElapsed(seconds)}`,
  toolActivity: (tool) => tool.title || tool.name || "Using tool",
  toolRunSummary: (tools) => tools.length === 1
    ? tools[0]?.title || tools[0]?.name || "Used a tool"
    : `Used ${tools.length} tools`,
};

function managedTurnSlots(source: CanonicalChatTurn): AgentUITurnSlots {
  return {
    hasSupplementalProcess: () => source.render.plan.length > 0,
    renderProcessBefore: () => source.render.plan.length > 0 ? (
      <ol className="space-y-1 text-sm text-fg-muted" data-session-turn-plan>
        {source.render.plan.map((entry, index) => (
          <li key={`${source.id}:plan:${index}`}>{entry.content}</li>
        ))}
      </ol>
    ) : null,
    // prefixSkip indexes a turn-wide stream. This slot renders the text of
    // one projected timeline item, which already starts at the segment boundary.
    renderAssistant: ({ item }) => (
      <div className="min-w-0 text-sm leading-6">
        <Markdown>{item.text}</Markdown>
      </div>
    ),
    renderThought: ({ item, prefixSkip }) => (
      <Markdown>{item.text.slice(prefixSkip)}</Markdown>
    ),
    renderTool: ({ tool }) => (
      <Tool defaultOpen={tool.status === "in_progress" || tool.status === "pending"}>
        <ToolHeader
          state={toolState(
            tool.status,
            // AgentUI tools use `id` (= wire tool_use id). While the turn is
            // parked on requires_action, pending/in_progress tools are waits
            // for Allow/Deny (or a custom result) — never Completed.
            source.status === "awaiting"
              && (tool.status === "pending" || tool.status === "in_progress"
                || (source.awaitingToolCallIds ?? []).includes(tool.id)),
          )}
          title={tool.title || tool.name || "Tool"}
          toolName={tool.name || tool.title || "tool"}
          type="dynamic-tool"
        />
        <ToolContent>
          {tool.rawInput !== undefined ? <ToolInput input={tool.rawInput} /> : null}
          {tool.rawOutput !== undefined ? (
            <ToolOutput
              errorText={tool.status === "failed" ? formatToolOutput(tool.rawOutput) : undefined}
              output={formatToolOutput(tool.rawOutput)}
            />
          ) : null}
        </ToolContent>
      </Tool>
    ),
    renderAfterAnswer: () => source.status !== "errored" ? [
      ...(source.status === "awaiting" ? [
        <p
          className="rounded-md bg-warning-subtle px-3 py-2 text-sm text-warning"
          data-turn-needs-action="true"
          key={`${source.id}:needs-action`}
          role="status"
        >
          {needsActionText(source)}
        </p>,
      ] : []),
      ...(source.status === "interrupted" ? [
        <p className="text-xs text-fg-muted" data-turn-interrupted="true" key={`${source.id}:interrupted`}>
          Stopped
        </p>,
      ] : []),
      ...source.render.notes.map((note, index) => (
      <p
        className="rounded-md bg-warning-subtle px-3 py-2 text-sm text-warning"
        key={`${source.id}:note:${index}`}
        role="status"
      >
        {note}
      </p>
    )),
    ] : null,
  };
}

/** Tool names the turn is parked on (requires_action). */
export function awaitedToolNames(turn: CanonicalChatTurn): string[] {
  // Official requires_action: the latest idle's stop_reason.event_ids lists
  // the calls still blocking. The rendered tool list can hold more than one
  // row per call (use + result updates), so resolve one name per call id and
  // collapse equal names into "name ×N".
  const nameById = new Map<string, string>();
  for (const id of turn.awaitingToolCallIds ?? []) nameById.set(id, "tool");
  for (const tool of turn.render.tools) {
    if (!nameById.has(tool.toolCallId)) continue;
    const name = tool.toolName || tool.title;
    if (name) nameById.set(tool.toolCallId, name);
  }
  const counts = new Map<string, number>();
  for (const name of nameById.values()) counts.set(name, (counts.get(name) ?? 0) + 1);
  return [...counts].map(([name, n]) => (n > 1 ? `${name} ×${n}` : name));
}

function needsActionText(turn: CanonicalChatTurn): string {
  const names = awaitedToolNames(turn);
  return names.length > 0
    ? `Needs action · waiting on ${names.join(", ")}`
    : "Needs action · waiting on a tool result";
}

function canonicalTurnStatus(status: CanonicalChatTurn["status"]) {
  switch (status) {
    case "completed": return "complete" as const;
    case "errored": return "error" as const;
    case "terminated":
    case "interrupted": return "cancelled" as const;
    // Parked on requires_action: not finished, not working; the shared
    // turn view renders it without a spinner or terminal status line.
    case "awaiting": return "awaiting" as const;
    default: return "running" as const;
  }
}

function toolState(status: string | undefined, awaitingConfirmation = false) {
  // requires_action / always_ask: never label Completed while parked.
  if (awaitingConfirmation || status === "approval-requested") {
    return "approval-requested" as const;
  }
  switch (status) {
    case "pending": return "input-available" as const;
    case "in_progress": return "input-streaming" as const;
    case "failed": return "output-error" as const;
    default: return "output-available" as const;
  }
}

function formatToolOutput(output: unknown): string {
  if (typeof output === "string") return output;
  try {
    return JSON.stringify(output, null, 2);
  } catch {
    return String(output);
  }
}

function formatElapsed(seconds: number) {
  if (seconds < 60) return `${Math.max(0, seconds)}s`;
  const minutes = Math.floor(seconds / 60);
  return `${minutes}m ${seconds % 60}s`;
}
