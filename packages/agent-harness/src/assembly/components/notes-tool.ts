import { Type } from "@earendil-works/pi-ai";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { SessionEvent } from "@open-managed-agents/shared";
import type { ToolConcurrencyScheduler } from "@open-managed-agents/session-runtime-contract/tool-dispatch";
import { countCompactionBoundaries } from "../context-reassembled-state";
import {
  DEFAULT_WINDOW_RESET_MAX_NOTES,
  DEFAULT_WINDOW_RESET_NOTE_MAX_CHARS,
} from "../reassembly-config";
import {
  broadcastWindowNoteDelete,
  broadcastWindowNoteWrite,
  normalizeWindowNotePath,
  restoreWindowNotes,
} from "../window-notes-state";

export const NOTES_TOOL_NAME = "notes";

const DEFAULT_READ_CHAR_LIMIT = 8_000;
const MIN_READ_CHAR_LIMIT = 100;

export interface CreateNotesToolOptions {
  getEvents: () => readonly SessionEvent[];
  broadcast: (event: SessionEvent) => void;
  scheduler?: ToolConcurrencyScheduler;
  noteMaxChars?: number;
  maxNotes?: number;
}

export function createNotesTool(options: CreateNotesToolOptions): AgentTool {
  const noteMaxChars = Math.max(
    512,
    Math.min(65_536, Math.floor(options.noteMaxChars ?? DEFAULT_WINDOW_RESET_NOTE_MAX_CHARS)),
  );
  const maxNotes = Math.max(
    1,
    Math.min(128, Math.floor(options.maxNotes ?? DEFAULT_WINDOW_RESET_MAX_NOTES)),
  );

  const runWithScheduler = <T>(
    concurrency: "parallel_safe" | "exclusive",
    fn: () => Promise<T>,
  ): Promise<T> => (options.scheduler ? options.scheduler.run({ concurrency }, fn) : fn());

  return {
    name: NOTES_TOOL_NAME,
    label: NOTES_TOOL_NAME,
    executionMode: "parallel",
    description:
      "Read, write, list, or delete durable working notes persisted in the session event log. "
      + `Notes survive context window resets and session crash recovery (max ${noteMaxChars} chars per note, up to ${maxNotes} notes).`,
    parameters: Type.Object({
      action: Type.Optional(
        Type.Union([
          Type.Literal("list"),
          Type.Literal("read"),
          Type.Literal("write"),
          Type.Literal("delete"),
        ], { description: "Operation to perform (default: list)" }),
      ),
      path: Type.Optional(
        Type.String({ description: "Virtual note path, e.g. 'plan.md' or 'research/api.md'" }),
      ),
      content: Type.Optional(
        Type.String({ description: "Note content for action='write'" }),
      ),
      append: Type.Optional(
        Type.Boolean({ description: "When true with action='write', append to existing note content" }),
      ),
      char_offset: Type.Optional(
        Type.Number({ description: "Start character offset for action='read' (default 0)" }),
      ),
      char_limit: Type.Optional(
        Type.Number({ description: `Max characters to return for action='read' (default ${DEFAULT_READ_CHAR_LIMIT})` }),
      ),
    }),
    execute: (_toolCallId, params) => {
      const record = (params ?? {}) as {
        action?: string;
        path?: string;
        content?: string;
        append?: boolean;
        char_offset?: number;
        char_limit?: number;
      };
      const action = typeof record.action === "string"
        ? record.action
        : (typeof record.content === "string" ? "write" : typeof record.path === "string" ? "read" : "list");
      const concurrency = action === "write" || action === "delete" ? "exclusive" : "parallel_safe";

      return runWithScheduler(concurrency, async () => {
        const events = options.getEvents();
        const notes = restoreWindowNotes(events);
        const currentWindow = countCompactionBoundaries(events);

        if (action === "list") {
          const items = [...notes.values()]
            .sort((a, b) => a.path.localeCompare(b.path))
            .map((note) => ({
              path: note.path,
              chars: note.content.length,
              window: note.windowIndex,
            }));
          return {
            content: [{
              type: "text",
              text: JSON.stringify({
                count: items.length,
                max_notes: maxNotes,
                note_max_chars: noteMaxChars,
                notes: items,
              }, null, 2),
            }],
            details: { count: items.length, notes: items },
          };
        }

        if (typeof record.path !== "string") {
          return {
            content: [{ type: "text", text: `Error: action="${action}" requires a string "path".` }],
            details: { error: "missing_path" },
            isError: true,
          };
        }
        const normalized = normalizeWindowNotePath(record.path);
        if (!normalized.ok) {
          return {
            content: [{ type: "text", text: `Error: ${normalized.error}` }],
            details: { error: "invalid_path" },
            isError: true,
          };
        }
        const path = normalized.path;

        if (action === "read") {
          const note = notes.get(path);
          if (!note) {
            return {
              content: [{ type: "text", text: `Error: Note "${path}" not found.` }],
              details: { error: "not_found", path },
              isError: true,
            };
          }
          const offset = typeof record.char_offset === "number" && Number.isFinite(record.char_offset)
            ? Math.max(0, Math.floor(record.char_offset))
            : 0;
          const limit = typeof record.char_limit === "number" && Number.isFinite(record.char_limit)
            ? Math.max(MIN_READ_CHAR_LIMIT, Math.min(noteMaxChars, Math.floor(record.char_limit)))
            : Math.min(DEFAULT_READ_CHAR_LIMIT, noteMaxChars);
          const slice = note.content.slice(offset, offset + limit);
          const hasMore = offset + slice.length < note.content.length;
          return {
            content: [{
              type: "text",
              text: JSON.stringify({
                path: note.path,
                window: note.windowIndex,
                total_chars: note.content.length,
                char_offset: offset,
                returned_chars: slice.length,
                has_more: hasMore,
                ...(hasMore ? { next_char_offset: offset + slice.length } : {}),
                content: slice,
              }, null, 2),
            }],
            details: { path: note.path, total_chars: note.content.length, has_more: hasMore },
          };
        }

        if (action === "write") {
          if (typeof record.content !== "string") {
            return {
              content: [{ type: "text", text: 'Error: action="write" requires a string "content".' }],
              details: { error: "missing_content", path },
              isError: true,
            };
          }
          const existing = notes.get(path);
          if (!existing && notes.size >= maxNotes) {
            return {
              content: [{
                type: "text",
                text: `Error: Maximum note count (${maxNotes}) reached. Delete or overwrite an existing note first.`,
              }],
              details: { error: "max_notes_exceeded", max_notes: maxNotes },
              isError: true,
            };
          }
          const nextContent = record.append === true && existing
            ? `${existing.content}\n${record.content}`
            : record.content;
          if (nextContent.length > noteMaxChars) {
            return {
              content: [{
                type: "text",
                text: `Error: Note "${path}" exceeds max size (${nextContent.length} > ${noteMaxChars} chars). Condense or split the note.`,
              }],
              details: { error: "note_too_large", chars: nextContent.length, max_chars: noteMaxChars },
              isError: true,
            };
          }
          broadcastWindowNoteWrite(options.broadcast, {
            path,
            content: nextContent,
            windowIndex: currentWindow,
          });
          return {
            content: [{
              type: "text",
              text: JSON.stringify({
                saved: true,
                path,
                chars: nextContent.length,
                window: currentWindow,
              }),
            }],
            details: { saved: true, path, chars: nextContent.length, window: currentWindow },
          };
        }

        if (action === "delete") {
          if (!notes.has(path)) {
            return {
              content: [{ type: "text", text: `Error: Note "${path}" not found.` }],
              details: { error: "not_found", path },
              isError: true,
            };
          }
          broadcastWindowNoteDelete(options.broadcast, {
            path,
            windowIndex: currentWindow,
          });
          return {
            content: [{
              type: "text",
              text: JSON.stringify({ deleted: true, path, window: currentWindow }),
            }],
            details: { deleted: true, path, window: currentWindow },
          };
        }

        return {
          content: [{ type: "text", text: `Error: Unknown notes action "${action}".` }],
          details: { error: "unknown_action" },
          isError: true,
        };
      });
    },
  };
}
