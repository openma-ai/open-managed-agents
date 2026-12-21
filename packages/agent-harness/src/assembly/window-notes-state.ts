import type { SessionEvent } from "@open-managed-agents/shared";

export const WINDOW_NOTES_WARNING_SOURCE = "oma.window_notes";

export interface WindowNoteRecord {
  path: string;
  content: string;
  windowIndex: number;
  updatedAtEventIndex: number;
}

const MAX_NOTE_PATH_CHARS = 128;

export function normalizeWindowNotePath(
  rawPath: string,
): { ok: true; path: string } | { ok: false; error: string } {
  const replaced = rawPath.trim().replaceAll("\\", "/");
  if (!replaced) {
    return { ok: false, error: "Note path must not be empty." };
  }
  if (replaced.includes("\0")) {
    return { ok: false, error: "Note path must not contain null bytes." };
  }
  const stripped = replaced.replace(/^(\.\/)+/, "").replace(/^\/+/, "").replace(/\/+/g, "/").replace(/\/+$/, "");
  if (!stripped) {
    return { ok: false, error: "Note path must refer to a file path." };
  }
  if (stripped.length > MAX_NOTE_PATH_CHARS) {
    return { ok: false, error: `Note path exceeds ${MAX_NOTE_PATH_CHARS} characters.` };
  }
  const segments = stripped.split("/");
  for (const segment of segments) {
    if (!segment || segment === "." || segment === "..") {
      return { ok: false, error: `Invalid note path segment in "${rawPath}".` };
    }
  }
  return { ok: true, path: stripped };
}

/**
 * Rebuild durable working notes from the full session event log.
 * Notes persist across window resets and crash recovery regardless of
 * compaction/window boundaries.
 */
export function restoreWindowNotes(events: readonly SessionEvent[]): Map<string, WindowNoteRecord> {
  const notes = new Map<string, WindowNoteRecord>();
  for (let i = 0; i < events.length; i++) {
    const event = events[i];
    if (!event || event.type !== "session.warning" || event.source !== WINDOW_NOTES_WARNING_SOURCE) {
      continue;
    }
    const details = event.details as Record<string, unknown> | undefined;
    if (!details || typeof details !== "object") continue;
    const action = details.action;
    const rawPath = details.path;
    if (typeof rawPath !== "string") continue;
    const normalized = normalizeWindowNotePath(rawPath);
    if (!normalized.ok) continue;

    if (action === "delete") {
      notes.delete(normalized.path);
      continue;
    }
    if (action === "write" && typeof details.content === "string") {
      const rawWindow = details.window_index ?? details.windowIndex;
      const windowIndex = typeof rawWindow === "number" && Number.isFinite(rawWindow)
        ? Math.max(0, Math.floor(rawWindow))
        : 0;
      notes.set(normalized.path, {
        path: normalized.path,
        content: details.content,
        windowIndex,
        updatedAtEventIndex: i,
      });
    }
  }
  return notes;
}

export function broadcastWindowNoteWrite(
  broadcast: (event: SessionEvent) => void,
  input: { path: string; content: string; windowIndex: number },
): void {
  // Store user paths as string values and use snake_case detail keys so Node's
  // camelCase <-> snake_case history codec round-trips losslessly.
  broadcast({
    type: "session.warning",
    source: WINDOW_NOTES_WARNING_SOURCE,
    message: `Saved window note: ${input.path}`,
    details: {
      action: "write",
      path: input.path,
      content: input.content,
      window_index: input.windowIndex,
    },
  });
}

export function broadcastWindowNoteDelete(
  broadcast: (event: SessionEvent) => void,
  input: { path: string; windowIndex: number },
): void {
  broadcast({
    type: "session.warning",
    source: WINDOW_NOTES_WARNING_SOURCE,
    message: `Deleted window note: ${input.path}`,
    details: {
      action: "delete",
      path: input.path,
      window_index: input.windowIndex,
    },
  });
}

export function formatWindowNotesIndex(notes: ReadonlyMap<string, WindowNoteRecord>): string {
  if (notes.size === 0) return "Saved notes: none.";
  const sorted = [...notes.values()].sort((a, b) => a.path.localeCompare(b.path));
  const lines = [
    "Saved notes:",
    ...sorted.map(
      (note) => `- ${note.path} (${note.content.length} chars, window ${note.windowIndex})`,
    ),
  ];
  return lines.join("\n");
}
