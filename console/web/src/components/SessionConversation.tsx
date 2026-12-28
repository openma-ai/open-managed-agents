import type {
  ProjectedOutcomeEvaluation,
  ProjectedToolCall,
  ProjectedTurn,
} from "@openma/console-engine";
import { type FormEvent, type KeyboardEvent, useEffect, useRef, useState } from "react";
import {
  CheckCircleIcon,
  CheckIcon,
  ChevronRightIcon,
  ClockIcon,
  CopyIcon,
  CornerDownLeftIcon,
  PlusIcon,
  SquareIcon,
  WrenchIcon,
  XCircleIcon,
} from "./Icons.tsx";

function formatElapsed(seconds?: number): string {
  if (seconds === undefined || seconds <= 0) return "<1s";
  if (seconds < 60) return `${seconds}s`;
  return `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

function formatTurnClock(ms?: number): string | null {
  if (!ms) return null;
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return null;
  return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

function ToolCallCard({ tool }: { readonly tool: ProjectedToolCall }) {
  const [open, setOpen] = useState(
    tool.status === "running" || tool.status === "pending" || Boolean(tool.childThread),
  );

  const statusBadge =
    tool.status === "failed" ? (
      <span className="inline-flex items-center gap-1 rounded-full bg-danger-subtle px-1.5 py-0.5 text-[11px] font-normal text-danger">
        <XCircleIcon className="size-3.5" />
        Error
      </span>
    ) : tool.status === "interrupted" ? (
      <span className="inline-flex items-center gap-1 rounded-full bg-warning-subtle px-1.5 py-0.5 text-[11px] font-normal text-warning">
        <SquareIcon className="size-3" />
        Interrupted
      </span>
    ) : tool.status === "running" || tool.status === "pending" ? (
      <span className="inline-flex items-center gap-1 rounded-full bg-bg-surface px-1.5 py-0.5 text-[11px] font-normal text-fg-muted">
        <ClockIcon className="size-3.5 animate-pulse" />
        Running
      </span>
    ) : (
      <span className="inline-flex items-center gap-1 rounded-full bg-bg-surface px-1.5 py-0.5 text-[11px] font-normal text-fg-muted">
        <CheckCircleIcon className="size-3.5 text-success" />
        Completed
      </span>
    );

  const label = tool.serverName
    ? `${tool.serverName} / ${tool.name}`
    : tool.childThread?.agentName
      ? `${tool.childThread.agentName} (${tool.name})`
      : tool.name;

  return (
    <div className="w-full max-w-2xl rounded-md border border-border bg-bg-surface/70 transition-colors hover:bg-bg-surface">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        className="flex w-full cursor-pointer items-center justify-between gap-3 px-3 py-2 text-left"
      >
        <div className="flex min-w-0 items-center gap-2">
          <WrenchIcon className="size-3.5 shrink-0 text-fg-subtle" />
          <span className="truncate font-mono text-xs font-medium text-fg">{label}</span>
          {tool.childThread && (
            <span className="rounded bg-bg px-1.5 py-0.5 font-mono text-[10px] text-fg-subtle">
              {tool.childThread.threadId}
            </span>
          )}
          {statusBadge}
        </div>
        <ChevronRightIcon
          className={`size-3.5 shrink-0 text-fg-subtle transition-transform ${
            open ? "rotate-90" : ""
          }`}
        />
      </button>

      {open && (
        <div className="space-y-2 border-t border-border/60 px-3 py-2.5 text-xs">
          {tool.childThread && (
            <div className="space-y-2 rounded-md border border-border/70 bg-bg/70 p-2.5">
              <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-fg-muted">
                <span className="font-medium text-fg">
                  Sub-Agent Thread · {tool.childThread.agentName ?? tool.childThread.threadId}
                </span>
                <div className="flex items-center gap-1.5 font-mono text-[10px]">
                  {tool.childThread.shieldLevel && (
                    <span className="rounded bg-bg-surface px-1.5 py-0.5 text-fg-subtle">
                      shield:{tool.childThread.shieldLevel}
                    </span>
                  )}
                  <span className="rounded bg-bg-surface px-1.5 py-0.5 text-fg-muted">
                    {tool.childThread.status}
                  </span>
                </div>
              </div>
              {tool.childThread.task && (
                <p className="text-[11px] leading-5 text-fg-muted">{tool.childThread.task}</p>
              )}
              {tool.childThread.tools.length > 0 && (
                <div className="space-y-1.5 border-l border-border pl-2.5">
                  {tool.childThread.tools.map((subTool) => (
                    <ToolCallCard key={`${tool.childThread!.threadId}:${subTool.id}`} tool={subTool} />
                  ))}
                </div>
              )}
              {tool.childThread.assistantText && (
                <p className="whitespace-pre-wrap break-words rounded bg-bg-surface/80 px-2.5 py-1.5 text-[12px] leading-5 text-fg">
                  {tool.childThread.assistantText}
                </p>
              )}
              {tool.childThread.errorMessage && (
                <p className="rounded bg-danger-subtle px-2.5 py-1.5 text-[11px] text-danger">
                  {tool.childThread.errorMessage}
                </p>
              )}
            </div>
          )}
          {tool.input !== undefined && !tool.childThread && (
            <div className="overflow-x-auto rounded-md bg-bg px-3 py-2 font-mono text-[11px] text-fg-muted">
              <pre className="whitespace-pre-wrap break-words">
                {typeof tool.input === "string"
                  ? tool.input
                  : JSON.stringify(tool.input, null, 2)}
              </pre>
            </div>
          )}
          {tool.output !== undefined && !tool.childThread && (
            <div
              className={`max-h-60 overflow-auto rounded-md px-3 py-2 font-mono text-[11px] ${
                tool.isError ? "bg-danger-subtle text-danger" : "bg-bg text-fg"
              }`}
            >
              <pre className="whitespace-pre-wrap break-words">
                {typeof tool.output === "string"
                  ? tool.output
                  : JSON.stringify(tool.output, null, 2)}
              </pre>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function OutcomeEvaluationCard({
  outcome,
}: {
  readonly outcome: ProjectedOutcomeEvaluation;
}) {
  const [open, setOpen] = useState(
    outcome.status === "running" || outcome.status === "needs_revision",
  );

  const badge =
    outcome.status === "satisfied" ? (
      <span className="inline-flex items-center gap-1 rounded-full bg-success-subtle px-2 py-0.5 text-[11px] font-medium text-success">
        <CheckCircleIcon className="size-3.5" />
        Satisfied
      </span>
    ) : outcome.status === "needs_revision" ? (
      <span className="inline-flex items-center gap-1 rounded-full bg-warning-subtle px-2 py-0.5 text-[11px] font-medium text-warning">
        <ClockIcon className="size-3.5" />
        Needs Revision
      </span>
    ) : outcome.status === "running" ? (
      <span className="inline-flex items-center gap-1 rounded-full bg-info-subtle px-2 py-0.5 text-[11px] font-medium text-info">
        <ClockIcon className="size-3.5 animate-pulse" />
        Grading…
      </span>
    ) : outcome.status === "interrupted" ? (
      <span className="inline-flex items-center gap-1 rounded-full bg-warning-subtle px-2 py-0.5 text-[11px] font-medium text-warning">
        <SquareIcon className="size-3" />
        Interrupted
      </span>
    ) : (
      <span className="inline-flex items-center gap-1 rounded-full bg-danger-subtle px-2 py-0.5 text-[11px] font-medium text-danger">
        <XCircleIcon className="size-3.5" />
        {outcome.status === "max_iterations_reached" ? "Max Iterations" : "Failed"}
      </span>
    );

  return (
    <div className="w-full max-w-2xl rounded-lg border border-border bg-bg-surface/80">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        className="flex w-full cursor-pointer items-center justify-between gap-3 px-3 py-2 text-left"
      >
        <div className="flex min-w-0 items-center gap-2">
          <span className="truncate font-mono text-xs font-medium text-fg">
            Outcome · {outcome.outcomeId}
          </span>
          <span className="rounded bg-bg px-1.5 py-0.5 font-mono text-[10px] text-fg-subtle">
            iter {outcome.iteration + 1}
            {outcome.maxIterations ? `/${outcome.maxIterations}` : ""}
          </span>
          {badge}
        </div>
        <ChevronRightIcon
          className={`size-3.5 shrink-0 text-fg-subtle transition-transform ${
            open ? "rotate-90" : ""
          }`}
        />
      </button>

      {open && (
        <div className="space-y-2 border-t border-border/60 px-3 py-2.5 text-xs">
          {outcome.explanation && (
            <p className="whitespace-pre-wrap break-words leading-5 text-fg">
              {outcome.explanation}
            </p>
          )}
          {outcome.evidence.length > 0 && (
            <div className="flex flex-wrap gap-1.5">
              {outcome.evidence.map((ev, idx) => (
                <span
                  key={`${ev.kind}:${ev.target}:${idx}`}
                  className="inline-flex items-center gap-1 rounded bg-bg px-2 py-0.5 font-mono text-[11px] text-fg-muted"
                  title={ev.summary}
                >
                  <span>{ev.kind}:</span>
                  <span className="max-w-[200px] truncate text-fg">{ev.target}</span>
                  {ev.exit_code !== undefined && (
                    <span className={ev.exit_code === 0 ? "text-success" : "text-danger"}>
                      ({ev.exit_code})
                    </span>
                  )}
                </span>
              ))}
            </div>
          )}
          {outcome.graderThread && outcome.graderThread.tools.length > 0 && (
            <div className="space-y-1.5 border-l border-border pl-2.5">
              <div className="flex items-center justify-between text-[11px] text-fg-subtle">
                <span className="font-mono">
                  Grader Thread · {outcome.graderThread.threadId}
                </span>
                <span className="rounded bg-bg px-1.5 py-0.5 font-mono text-[10px]">
                  shield:{outcome.graderThread.shieldLevel ?? "read_only"}
                </span>
              </div>
              {outcome.graderThread.tools.map((tool) => (
                <ToolCallCard key={`${outcome.graderThread!.threadId}:${tool.id}`} tool={tool} />
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function TurnView({ turn }: { readonly turn: ProjectedTurn }) {
  const [processOpen, setProcessOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const copyTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    };
  }, []);

  const hasProcess = turn.tools.length > 0 || turn.thinkingText.length > 0;
  const toolSummary =
    turn.tools.length === 1
      ? `Used ${turn.tools[0]!.name}`
      : turn.tools.length > 1
        ? `Used ${turn.tools.length} tools`
        : "Thought process";
  const processLabel =
    turn.status === "running"
      ? `Working… · ${toolSummary}`
      : `Worked for ${formatElapsed(turn.elapsedSeconds)} · ${toolSummary}`;
  const clockLabel = formatTurnClock(turn.endedAtMs ?? turn.startedAtMs);

  const handleCopy = () => {
    if (!turn.assistantText) return;
    void navigator.clipboard?.writeText(turn.assistantText).then(() => {
      setCopied(true);
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
      copyTimerRef.current = window.setTimeout(() => {
        copyTimerRef.current = null;
        setCopied(false);
      }, 1200);
    });
  };

  return (
    <article
      className="group/turn mb-7 space-y-3"
      data-turn-id={turn.id}
      data-session-turn-status={turn.status}
    >
      {/* v1 SessionTurnFrame user prompt bubble — clean, right-aligned, zero debug chrome */}
      {turn.userText && (
        <div
          className="ml-auto flex w-full max-w-[92%] flex-col items-end"
          data-session-turn-prompt="true"
        >
          <div className="ml-auto flex w-fit max-w-full flex-col overflow-hidden rounded-lg bg-bg-surface px-4 py-3 text-sm leading-6 text-fg">
            <p className="whitespace-pre-wrap break-words">{turn.userText}</p>
          </div>
        </div>
      )}

      {/* v1 AgentUITurnView response column — borderless disclosure + borderless prose */}
      <div className="min-w-0 space-y-2.5" data-session-turn-response="true">
        {hasProcess && (
          <div className="py-0.5">
            <button
              type="button"
              onClick={() => setProcessOpen((v) => !v)}
              aria-expanded={processOpen}
              className="chat-disclosure-row"
            >
              <span className="truncate">{processLabel}</span>
              <ChevronRightIcon
                className={`size-3.5 shrink-0 text-fg-subtle transition-transform ${
                  processOpen ? "rotate-90" : ""
                }`}
              />
            </button>

            {processOpen && (
              <div className="mt-2 space-y-2 pl-3 border-l border-border">
                {turn.thinkingText && (
                  <p className="whitespace-pre-wrap text-[13px] leading-6 text-fg-muted">
                    {turn.thinkingText}
                  </p>
                )}
                {turn.tools.map((tool) => (
                  <ToolCallCard key={tool.id} tool={tool} />
                ))}
              </div>
            )}
          </div>
        )}

        {turn.assistantText && (
          <div className="min-w-0 text-[14px] leading-7 text-fg">
            <p className="whitespace-pre-wrap break-words">{turn.assistantText}</p>
          </div>
        )}

        {turn.outcomes.length > 0 && (
          <div className="space-y-2 pt-0.5">
            {turn.outcomes.map((outcome) => (
              <OutcomeEvaluationCard key={outcome.id} outcome={outcome} />
            ))}
          </div>
        )}

        {turn.status === "errored" && (
          <p
            className="rounded-md bg-danger-subtle px-3 py-2 text-sm text-danger"
            role="alert"
          >
            {turn.errorMessage ?? "The turn failed."}
          </p>
        )}

        {turn.status === "awaiting" && (
          <p
            className="rounded-md bg-warning-subtle px-3 py-2 text-sm text-warning"
            role="status"
          >
            Needs action · waiting on external tool result or confirmation
          </p>
        )}

        {turn.status === "interrupted" && (
          <p
            className="rounded-md bg-warning-subtle px-3 py-2 text-sm text-warning"
            role="status"
          >
            Turn interrupted by user
          </p>
        )}

        {/* v1 SessionTurnFooter: subtle timestamp + circular ghost copy button */}
        {turn.status !== "running" && (turn.assistantText || clockLabel) && (
          <div className="flex h-7 items-center gap-1 pt-0.5">
            {clockLabel && (
              <time className="mr-1 text-xs leading-5 text-fg-subtle">{clockLabel}</time>
            )}
            {turn.assistantText && (
              <button
                type="button"
                onClick={handleCopy}
                title={copied ? "Copied" : "Copy response"}
                aria-label={copied ? "Copied" : "Copy response"}
                className="inline-flex size-7 cursor-pointer items-center justify-center rounded-full text-fg-subtle transition-colors hover:bg-bg-surface hover:text-fg"
              >
                {copied ? <CheckIcon className="size-3.5" /> : <CopyIcon className="size-3.5" />}
              </button>
            )}
          </div>
        )}
      </div>
    </article>
  );
}

export interface SessionComposerProps {
  readonly disabled: boolean;
  readonly running: boolean;
  readonly placeholder?: string;
  readonly notice?: string | null;
  readonly onSubmit: (text: string) => void;
  readonly onStop?: () => void;
}

/**
 * Exact v1 Backchat-style managed session composer:
 * one quiet rounded-2xl panel on --bg-surface, 48px borderless writing tier,
 * 28px icon-only tool/action footer (no heavy borders, no bulky coral button).
 */
export function SessionComposer({
  disabled,
  running,
  placeholder = "Send a message…",
  notice,
  onSubmit,
  onStop,
}: SessionComposerProps) {
  const [draft, setDraft] = useState("");
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  const canSend = draft.trim().length > 0;
  const stopIsPrimary = running && !canSend && Boolean(onStop);

  const submit = () => {
    const cleaned = draft.trim();
    if (!cleaned || disabled) return;
    onSubmit(cleaned);
    setDraft("");
    if (textareaRef.current) {
      textareaRef.current.style.height = "";
    }
  };

  const handleFormSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (stopIsPrimary) {
      onStop?.();
      return;
    }
    submit();
  };

  const handleKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      submit();
    }
  };

  return (
    <div className="chat-composer-frame">
      {notice && (
        <div
          className="mb-1.5 px-1 text-xs text-fg-muted"
          role="status"
        >
          {notice}
        </div>
      )}
      <form onSubmit={handleFormSubmit} className="session-composer">
        <div className="session-composer-shell" data-slot="input-group">
          <textarea
            ref={textareaRef}
            aria-label="Message"
            rows={1}
            disabled={disabled}
            value={draft}
            onChange={(e) => {
              setDraft(e.target.value);
              const el = e.currentTarget;
              el.style.height = "auto";
              el.style.height = `${Math.min(el.scrollHeight, 240)}px`;
            }}
            onKeyDown={handleKeyDown}
            placeholder={placeholder}
            className="session-composer-textarea"
          />
          <div className="session-composer-footer">
            <div className="flex items-center gap-1">
              <button
                type="button"
                disabled
                title="Attachments coming soon"
                aria-label="Add attachment"
                className="session-composer-control"
              >
                <PlusIcon className="size-4" />
              </button>
            </div>
            <button
              type="submit"
              disabled={disabled || (!stopIsPrimary && !canSend)}
              title={stopIsPrimary ? "Stop response" : "Send message"}
              aria-label={stopIsPrimary ? "Stop response" : "Send message"}
              className="session-composer-control"
              data-session-composer-action="true"
            >
              {stopIsPrimary ? (
                <SquareIcon className="size-3.5" />
              ) : (
                <CornerDownLeftIcon className="size-4" />
              )}
            </button>
          </div>
        </div>
      </form>
    </div>
  );
}

export interface SessionConversationProps {
  readonly turns: ReadonlyArray<ProjectedTurn>;
  readonly streamState: string;
  readonly authState: string;
  readonly submitState: string;
  readonly onAuthenticate: () => void;
  readonly onConnect: () => void;
  readonly onReconcile: () => void;
  readonly onSendMessage: (text: string) => void;
}

/**
 * Exact v1 AgentChatView layout:
 * flex-1 centered max-w-3xl scrolling transcript above + pinned Backchat composer below.
 */
export function SessionConversation({
  turns,
  streamState,
  authState,
  submitState,
  onAuthenticate,
  onConnect,
  onReconcile,
  onSendMessage,
}: SessionConversationProps) {
  const isLive = streamState === "Live";
  const isRunning = turns.some((t) => t.status === "running");

  const composerNotice =
    submitState === "UnknownOutcome"
      ? "Previous submission outcome is ambiguous — reconcile snapshot before sending another message."
      : authState !== "Authenticated"
        ? "Authenticate to connect and send messages."
        : !isLive
          ? "Connect SSE stream to sync and send messages."
          : null;

  return (
    <div className="flex min-h-0 flex-1 flex-col bg-bg" data-chat-surface="console">
      <div className="min-h-0 flex-1 overflow-y-auto">
        {turns.length === 0 ? (
          <div className="flex h-full min-h-[260px] flex-col items-center justify-center px-6 text-center">
            <img src="/logo.svg" alt="" className="mb-3 size-7 opacity-85" />
            <p className="text-sm text-fg-muted">
              {isLive
                ? "Send a message to start this session."
                : "Connect to the live session EventLog to resume this conversation."}
            </p>
            <div className="mt-4 flex flex-wrap items-center justify-center gap-2">
              {authState !== "Authenticated" && (
                <button
                  type="button"
                  onClick={onAuthenticate}
                  className="console-pill-btn console-pill-btn--brand"
                >
                  Authenticate
                </button>
              )}
              {authState === "Authenticated" && !isLive && (
                <button
                  type="button"
                  onClick={onConnect}
                  className="console-pill-btn console-pill-btn--brand"
                >
                  Connect SSE
                </button>
              )}
            </div>
          </div>
        ) : (
          <div className="chat-turn-frame">
            {turns.map((turn) => (
              <TurnView key={turn.id} turn={turn} />
            ))}
          </div>
        )}
      </div>

      {submitState === "UnknownOutcome" && (
        <div className="chat-composer-frame pb-2">
          <div className="flex items-center justify-between gap-3 rounded-lg bg-warning-subtle px-3.5 py-2 text-xs text-warning">
            <span>Submission outcome unknown (fail-closed ILVM guard active).</span>
            <button
              type="button"
              onClick={onReconcile}
              className="console-pill-btn console-pill-btn--warning"
            >
              Reconcile Snapshot
            </button>
          </div>
        </div>
      )}

      <SessionComposer
        disabled={!isLive || submitState === "UnknownOutcome"}
        running={isRunning}
        placeholder={isRunning ? "Add to queue…" : "Send a message…"}
        notice={composerNotice}
        onSubmit={onSendMessage}
      />
    </div>
  );
}
