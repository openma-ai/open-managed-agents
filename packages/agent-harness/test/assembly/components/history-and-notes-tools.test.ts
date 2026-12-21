import { describe, expect, it } from "vitest";
import type { SessionEvent } from "@open-managed-agents/shared";
import { createHistoryTool, buildSessionHistoryIndex } from "../../../src/assembly/components/history-tool";
import { createNotesTool } from "../../../src/assembly/components/notes-tool";
import {
  normalizeWindowNotePath,
  restoreWindowNotes,
  WINDOW_NOTES_WARNING_SOURCE,
} from "../../../src/assembly/window-notes-state";

function textOf(result: { content: Array<{ type: string; text?: string }> }): string {
  return result.content.map((b) => (b.type === "text" ? b.text ?? "" : "")).join("");
}

function snakeCaseKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(snakeCaseKeys);
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value).map(([k, v]) => [
      k.replace(/[A-Z]/gu, (c) => `_${c.toLowerCase()}`),
      snakeCaseKeys(v),
    ]),
  );
}

describe("notes tool and window-notes-state", () => {
  it("normalizes valid virtual paths and rejects traversal/invalid paths", () => {
    expect(normalizeWindowNotePath("./plan.md")).toEqual({ ok: true, path: "plan.md" });
    expect(normalizeWindowNotePath("/research//api.md/")).toEqual({ ok: true, path: "research/api.md" });
    expect(normalizeWindowNotePath("../escape.md").ok).toBe(false);
    expect(normalizeWindowNotePath("   ").ok).toBe(false);
    expect(normalizeWindowNotePath("a/\0/b").ok).toBe(false);
    expect(normalizeWindowNotePath("a".repeat(200)).ok).toBe(false);
  });

  it("writes, appends, lists, reads with chunking, deletes, and survives window resets + Node snake_case round-trip", async () => {
    const events: SessionEvent[] = [];
    const notes = createNotesTool({
      getEvents: () => events,
      broadcast: (e) => events.push(e),
      noteMaxChars: 600,
      maxNotes: 2,
    });

    const w1 = await notes.execute("c1", {
      action: "write",
      path: "/plan/MySteps.md",
      content: "Step 1: inspect schema",
    });
    expect(w1.isError).toBeFalsy();
    expect(JSON.parse(textOf(w1))).toMatchObject({ saved: true, path: "plan/MySteps.md", window: 0 });

    const w2 = await notes.execute("c2", {
      action: "write",
      path: "plan/MySteps.md",
      content: "Step 2: implement policy",
      append: true,
    });
    expect(w2.isError).toBeFalsy();

    // Enforce max size per note
    const tooLarge = await notes.execute("c3", {
      action: "write",
      path: "big.md",
      content: "x".repeat(700),
    });
    expect(tooLarge.isError).toBe(true);
    expect(textOf(tooLarge)).toContain("exceeds max size");

    // Second distinct note succeeds, third hits maxNotes=2
    await notes.execute("c4", { action: "write", path: "findings.md", content: "Key finding alpha" });
    const tooMany = await notes.execute("c5", { action: "write", path: "third.md", content: "overflow" });
    expect(tooMany.isError).toBe(true);
    expect(textOf(tooMany)).toContain("Maximum note count");

    // Emit a window_reset boundary event; notes must survive across it!
    events.push({
      type: "agent.thread_context_compacted",
      policy: "window_reset",
      window_index: 1,
      original_message_count: 6,
      compacted_message_count: 1,
      summary: [{ type: "text", text: "Window 1 started" }],
    });

    // Simulate Node history codec round-trip (snake_case keys on reload)
    const nodeRoundTripped = events.map((e) => snakeCaseKeys(e) as SessionEvent);
    const restored = restoreWindowNotes(nodeRoundTripped);
    expect(restored.get("plan/MySteps.md")?.content).toBe("Step 1: inspect schema\nStep 2: implement policy");
    expect(restored.get("findings.md")?.content).toBe("Key finding alpha");

    // Read in chunks via a fresh tool instance reading recovered events
    const recoveredNotes = createNotesTool({
      getEvents: () => nodeRoundTripped,
      broadcast: (e) => nodeRoundTripped.push(e),
      noteMaxChars: 600,
    });
    const listRes = await recoveredNotes.execute("c6", { action: "list" });
    expect(JSON.parse(textOf(listRes)).notes.map((n: { path: string }) => n.path)).toEqual([
      "findings.md",
      "plan/MySteps.md",
    ]);

    const readChunk = await recoveredNotes.execute("c7", {
      action: "read",
      path: "plan/MySteps.md",
      char_offset: 0,
      char_limit: 100,
    });
    expect(JSON.parse(textOf(readChunk))).toMatchObject({
      path: "plan/MySteps.md",
      content: "Step 1: inspect schema\nStep 2: implement policy",
      has_more: false,
    });

    // Delete persists tombstone in window 1
    const delRes = await recoveredNotes.execute("c8", { action: "delete", path: "findings.md" });
    expect(delRes.isError).toBeFalsy();
    expect(restoreWindowNotes(nodeRoundTripped).has("findings.md")).toBe(false);
    expect(nodeRoundTripped.some((e) =>
      e.type === "session.warning"
      && e.source === WINDOW_NOTES_WARNING_SOURCE
      && (e.details as { action?: string })?.action === "delete")).toBe(true);
  });
});

describe("history tool", () => {
  const sampleEvents: SessionEvent[] = [
    { type: "user.message", content: [{ type: "text", text: "Investigate timeout in payment-gateway service" }] },
    { type: "agent.tool_use", id: "tu-1", name: "bash", input: { command: "grep -rn ERR_TIMEOUT_99 src/" } },
    {
      type: "agent.tool_result",
      tool_use_id: "tu-1",
      content: [{ type: "text", text: `src/pay.ts:42 ERR_TIMEOUT_99 ${"log-line ".repeat(400)}` }],
    },
    { type: "agent.message", message_id: "m-1", content: [{ type: "text", text: "Found ERR_TIMEOUT_99 at src/pay.ts:42" }] },
    {
      type: "session.warning",
      source: WINDOW_NOTES_WARNING_SOURCE,
      message: "Saved note",
      details: { action: "write", path: "notes.md", content: "internal note", window_index: 0 },
    },
    {
      type: "user.message",
      content: [{ type: "text", text: "cancelled message" }],
      cancelled_at_ms: 12345,
    } as SessionEvent,
    {
      type: "agent.thread_context_compacted",
      policy: "window_reset",
      window_index: 1,
      original_message_count: 4,
      compacted_message_count: 1,
      summary: [{ type: "text", text: "Window 1 started" }],
    },
    { type: "user.message", content: [{ type: "text", text: "Now patch retry backoff" }] },
    { type: "agent.message", message_id: "m-2", content: [{ type: "text", text: "Patched exponential backoff" }] },
  ];

  it("segments windows cleanly and omits internal warnings and cancelled events", () => {
    const idx = buildSessionHistoryIndex(sampleEvents);
    expect(idx.currentWindow).toBe(1);
    expect(idx.windows).toHaveLength(2);
    expect(idx.windows[0]).toMatchObject({ window: 0, status: "window_reset", entryCount: 4 });
    expect(idx.windows[1]).toMatchObject({ window: 1, status: "active", entryCount: 2 });
    expect(idx.entries.some((e) => e.text.includes("cancelled message"))).toBe(false);
    expect(idx.entries.some((e) => e.text.includes("internal note"))).toBe(false);
  });

  it("supports list_windows, paginated list, keyword/substring search, and bounded chunked reads", async () => {
    const history = createHistoryTool({ getEvents: () => sampleEvents });

    const windowsOut = JSON.parse(textOf(await history.execute("h1", { action: "list_windows" })));
    expect(windowsOut.current_window).toBe(1);
    expect(windowsOut.windows).toHaveLength(2);

    // Paginated list of window 0 with short snippet cap
    const page1 = JSON.parse(textOf(await history.execute("h2", {
      action: "list",
      window: 0,
      offset: 0,
      limit: 2,
      snippet_chars: 80,
    })));
    expect(page1.total).toBe(4);
    expect(page1.has_more).toBe(true);
    expect(page1.next_offset).toBe(2);
    expect(page1.entries).toHaveLength(2);
    expect(page1.entries[0].snippet.length).toBeLessThanOrEqual(80);

    // Search for exact token ERR_TIMEOUT_99 from prior window 0
    const searchOut = JSON.parse(textOf(await history.execute("h3", {
      action: "search",
      window: 0,
      query: "ERR_TIMEOUT_99",
      snippet_chars: 120,
    })));
    expect(searchOut.total_matches).toBeGreaterThanOrEqual(2);
    expect(searchOut.matches[0].window).toBe(0);
    expect(searchOut.matches[0].snippet).toContain("ERR_TIMEOUT_99");
    expect(searchOut.matches[0].snippet.length).toBeLessThanOrEqual(122);

    // Read large tool_result entry (entry_index 2) in bounded slices
    const read1 = JSON.parse(textOf(await history.execute("h4", {
      action: "read",
      entry_index: 2,
      char_offset: 0,
      char_limit: 200,
    })));
    expect(read1.returned_chars).toBe(200);
    expect(read1.has_more).toBe(true);
    expect(read1.next_char_offset).toBe(200);
    expect(read1.content).toContain("ERR_TIMEOUT_99");

    const read2 = JSON.parse(textOf(await history.execute("h5", {
      action: "read",
      entry_index: 2,
      char_offset: read1.next_char_offset,
      char_limit: 200,
    })));
    expect(read2.char_offset).toBe(200);
    expect(read2.returned_chars).toBe(200);
  });
});
