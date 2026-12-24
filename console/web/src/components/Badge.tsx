import type { ReactNode } from "react";

export type StatusTone =
  | "idle"
  | "running"
  | "rescheduling"
  | "awaiting"
  | "completed"
  | "errored"
  | "terminated"
  | "neutral";

const TONE_CLASS: Record<StatusTone, string> = {
  idle: "bg-bg-surface text-fg-muted border border-border",
  running: "bg-info-subtle text-info",
  rescheduling: "bg-warning-subtle text-warning",
  awaiting: "bg-warning-subtle text-warning",
  completed: "bg-success-subtle text-success",
  errored: "bg-danger-subtle text-danger",
  terminated: "bg-danger-subtle text-danger",
  neutral: "bg-bg-surface text-fg-muted",
};

export function StatusPill({ status, label }: { status: StatusTone | string; label?: string }) {
  const tone: StatusTone = (TONE_CLASS as Record<string, unknown>)[status]
    ? (status as StatusTone)
    : "neutral";
  const text = label ?? (status ? status[0]!.toUpperCase() + status.slice(1) : "Unknown");
  return (
    <span
      className={`inline-flex items-center gap-1.5 rounded px-2 py-0.5 text-xs font-medium ${TONE_CLASS[tone]}`}
    >
      {(tone === "running" || tone === "rescheduling") && (
        <span
          className={`inline-block size-1.5 rounded-full ${
            tone === "rescheduling" ? "bg-warning" : "bg-info"
          } animate-pulse`}
        />
      )}
      {text}
    </span>
  );
}

export function Badge({
  icon,
  label,
  title,
  onClick,
}: {
  icon?: ReactNode;
  label: ReactNode;
  title?: string;
  onClick?: () => void;
}) {
  const inner = (
    <>
      {icon && <span className="flex shrink-0 text-fg-subtle">{icon}</span>}
      <span className="truncate">{label}</span>
    </>
  );

  if (onClick) {
    return (
      <button
        type="button"
        onClick={onClick}
        className="inline-flex max-w-xs cursor-pointer items-center gap-1.5 rounded border border-border px-2 py-0.5 font-mono text-xs text-fg-muted transition-colors hover:border-border-strong hover:bg-bg-surface hover:text-fg"
        title={title ?? (typeof label === "string" ? label : undefined)}
      >
        {inner}
      </button>
    );
  }

  return (
    <span
      className="inline-flex items-center gap-1.5 rounded bg-bg-surface px-2 py-0.5 font-mono text-xs text-fg-muted"
      title={title}
    >
      {inner}
    </span>
  );
}
