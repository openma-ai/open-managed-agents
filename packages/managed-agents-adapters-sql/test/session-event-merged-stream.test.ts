import { describe, expect, it } from "vitest";
import { createBetterSqlite3SqlClient } from "@open-managed-agents/sql-client/adapters/better-sqlite3";
import { encodeSessionEventDocument } from "@open-managed-agents/session-runtime-contract/history";
import type { Session, SessionEventView, StreamSessionEvent } from "@open-managed-agents/domain/sessions";
import { SqlEphemeralDeltaStore } from "../src/ephemeral-delta-sql";
import { SqlMergedSessionEventStream } from "../src/session-event-merged-stream";

function fixtureSession(id = "sess_merged_1"): Session {
  return {
    id,
    agent: {
      id: "agent_1",
      version: 1,
      name: "Agent",
      description: null,
      model: { id: "claude-sonnet-4-6" },
      system: null,
      tools: [],
      mcpServers: [],
      skills: [],
      metadata: {},
    },
    environmentId: "env_1",
    deploymentId: null,
    title: null,
    metadata: {},
    resources: [],
    vaultIds: [],
    status: "running",
    stopReason: null,
    stats: { activeSeconds: 0, durationSeconds: 0 },
    usage: { inputTokens: 0, outputTokens: 0, cacheCreationInputTokens: 0, cacheReadInputTokens: 0 },
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    archivedAt: null,
  };
}

async function setupDb() {
  const sql = await createBetterSqlite3SqlClient(":memory:");
  await sql.exec(`
    CREATE TABLE managed_sessions (
      id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL,
      archived_at INTEGER
    );
    CREATE TABLE managed_session_events (
      workspace_id TEXT NOT NULL,
      session_id TEXT NOT NULL,
      thread_id TEXT,
      id TEXT NOT NULL,
      type TEXT NOT NULL,
      document TEXT NOT NULL,
      processed_at INTEGER NOT NULL,
      event_seq INTEGER,
      PRIMARY KEY (workspace_id, session_id, id)
    );
  `);
  await sql
    .prepare("INSERT INTO managed_sessions (id, workspace_id, archived_at) VALUES (?, ?, NULL)")
    .bind("sess_merged_1", "ws_1")
    .run();
  return sql;
}

async function appendCanonicalEvent(
  sql: Awaited<ReturnType<typeof setupDb>>,
  input: {
    workspaceId: string;
    sessionId: string;
    threadId?: string | null;
    event: SessionEventView;
    revision: number;
    index: number;
    seq: number;
  },
) {
  const doc = encodeSessionEventDocument(input.event, { revision: input.revision, index: input.index });
  const processedAtMs = "processedAt" in input.event && typeof input.event.processedAt === "string"
    ? Date.parse(input.event.processedAt)
    : 1000 + input.seq * 10;
  await sql
    .prepare(
      `INSERT INTO managed_session_events
        (workspace_id, session_id, thread_id, id, type, document, processed_at, event_seq)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      input.workspaceId,
      input.sessionId,
      input.threadId ?? null,
      input.event.id,
      input.event.type,
      doc,
      processedAtMs,
      input.seq,
    )
    .run();
}

describe("SqlMergedSessionEventStream", () => {
  it("merges ephemeral Pub/Sub deltas with canonical SQL events, deduping after canonical commit", async () => {
    const sql = await setupDb();
    try {
      const deltaStore = new SqlEphemeralDeltaStore(sql, "sqlite");
      const stream = new SqlMergedSessionEventStream(sql, {
        ephemeralDeltas: deltaStore,
        pollIntervalMs: 5,
      });

      const received: StreamSessionEvent[] = [];
      const iter = stream
        .subscribe({
          workspaceId: "ws_1",
          sessionId: "sess_merged_1",
          session: fixtureSession(),
          deltaEventTypes: ["agent.message", "agent.thinking"],
        })
        [Symbol.asyncIterator]();

      // Start consumer loop; first tick reads initial empty cursor and sleeps.
      const consumePromise = (async () => {
        for (;;) {
          const next = await iter.next();
          if (next.done) break;
          received.push(next.value);
        }
      })();

      await new Promise((r) => setTimeout(r, 15));

      // Push ephemeral deltas first (before canonical message commits).
      await deltaStore.appendBatch({
        workspaceId: "ws_1",
        sessionId: "sess_merged_1",
        threadId: "sthr_primary",
        frames: [
          { type: "message_start", messageId: "msg_live_1", threadId: "sthr_primary" },
          { type: "message_delta", messageId: "msg_live_1", threadId: "sthr_primary", delta: "Hel" },
          { type: "message_delta", messageId: "msg_live_1", threadId: "sthr_primary", delta: "lo!" },
        ],
        createdAtMs: 2_000,
      });

      await new Promise((r) => setTimeout(r, 25));

      // Commit canonical agent.message with the SAME block id, followed by trailing stale delta + terminal.
      await appendCanonicalEvent(sql, {
        workspaceId: "ws_1",
        sessionId: "sess_merged_1",
        event: {
          id: "msg_live_1",
          type: "agent.message",
          content: [{ type: "text", text: "Hello!" }],
          processedAt: "2026-01-01T00:00:02.000Z",
        },
        revision: 2,
        index: 0,
        seq: 1,
      });

      await new Promise((r) => setTimeout(r, 25));

      // Late stale delta for msg_live_1 must be suppressed since canonical msg_live_1 was emitted.
      await deltaStore.appendBatch({
        workspaceId: "ws_1",
        sessionId: "sess_merged_1",
        threadId: "sthr_primary",
        frames: [
          { type: "message_delta", messageId: "msg_live_1", threadId: "sthr_primary", delta: "STALE" },
        ],
        createdAtMs: 2_500,
      });

      await appendCanonicalEvent(sql, {
        workspaceId: "ws_1",
        sessionId: "sess_merged_1",
        event: {
          id: "term_1",
          type: "session.status_terminated",
          processedAt: "2026-01-01T00:00:03.000Z",
        },
        revision: 3,
        index: 0,
        seq: 2,
      });

      await consumePromise;

      expect(received).toEqual([
        { type: "event_start", event: { id: "msg_live_1", type: "agent.message" } },
        {
          type: "event_delta",
          eventId: "msg_live_1",
          delta: { type: "content_delta", content: { type: "text", text: "Hello!" } },
        },
        expect.objectContaining({ id: "msg_live_1", type: "agent.message" }),
        expect.objectContaining({ id: "term_1", type: "session.status_terminated" }),
      ]);
    } finally {
      const closeable = sql as { close?: () => Promise<void> };
      await closeable.close?.();
    }
  });

  it("omits deltas when deltaEventTypes is empty and closes cleanly on session archival", async () => {
    const sql = await setupDb();
    try {
      const deltaStore = new SqlEphemeralDeltaStore(sql, "sqlite");
      const stream = new SqlMergedSessionEventStream(sql, {
        ephemeralDeltas: deltaStore,
        pollIntervalMs: 5,
      });

      const received: StreamSessionEvent[] = [];
      const iter = stream
        .subscribe({
          workspaceId: "ws_1",
          sessionId: "sess_merged_1",
          session: fixtureSession(),
        })
        [Symbol.asyncIterator]();

      const done = (async () => {
        for (;;) {
          const next = await iter.next();
          if (next.done) break;
          received.push(next.value);
        }
      })();

      await new Promise((r) => setTimeout(r, 15));
      await deltaStore.appendBatch({
        workspaceId: "ws_1",
        sessionId: "sess_merged_1",
        frames: [
          { type: "message_start", messageId: "msg_skip", threadId: "sthr_primary" },
          { type: "message_delta", messageId: "msg_skip", threadId: "sthr_primary", delta: "hidden" },
        ],
        createdAtMs: 1_500,
      });

      await appendCanonicalEvent(sql, {
        workspaceId: "ws_1",
        sessionId: "sess_merged_1",
        event: {
          id: "msg_only",
          type: "agent.message",
          content: [{ type: "text", text: "canonical" }],
          processedAt: "2026-01-01T00:00:01.000Z",
        },
        revision: 2,
        index: 0,
        seq: 1,
      });

      await new Promise((r) => setTimeout(r, 20));
      await sql
        .prepare("UPDATE managed_sessions SET archived_at = ? WHERE id = ?")
        .bind(9_999, "sess_merged_1")
        .run();

      await done;
      expect(received).toHaveLength(1);
      expect(received[0]).toMatchObject({ id: "msg_only", type: "agent.message" });
    } finally {
      const closeable = sql as { close?: () => Promise<void> };
      await closeable.close?.();
    }
  });

  it("orders canonical events monotonically by event_seq even with out-of-order processed_at", async () => {
    const sql = await setupDb();
    try {
      const stream = new SqlMergedSessionEventStream(sql, {
        pollIntervalMs: 5,
      });

      const received: StreamSessionEvent[] = [];
      const iter = stream
        .subscribe({
          workspaceId: "ws_1",
          sessionId: "sess_merged_1",
          session: fixtureSession(),
        })
        [Symbol.asyncIterator]();

      const done = (async () => {
        for (;;) {
          const next = await iter.next();
          if (next.done) break;
          received.push(next.value);
        }
      })();

      await new Promise((r) => setTimeout(r, 15));
      await appendCanonicalEvent(sql, {
        workspaceId: "ws_1",
        sessionId: "sess_merged_1",
        event: {
          id: "evt_seq_1",
          type: "user.message",
          content: [{ type: "text", text: "first" }],
          processedAt: "2026-01-01T00:00:10.000Z",
        },
        revision: 1,
        index: 0,
        seq: 1,
      });

      // Emit seq 2 with an EARLIER processedAt than seq 1; event_seq cursoring must not drop it.
      await appendCanonicalEvent(sql, {
        workspaceId: "ws_1",
        sessionId: "sess_merged_1",
        event: {
          id: "evt_seq_2",
          type: "agent.message",
          content: [{ type: "text", text: "second" }],
          processedAt: "2026-01-01T00:00:05.000Z",
        },
        revision: 2,
        index: 0,
        seq: 2,
      });

      await new Promise((r) => setTimeout(r, 20));
      await sql
        .prepare("UPDATE managed_sessions SET archived_at = ? WHERE id = ?")
        .bind(9_999, "sess_merged_1")
        .run();

      await done;
      expect(received.map((e) => ("id" in e ? e.id : e.type))).toEqual(["evt_seq_1", "evt_seq_2"]);
    } finally {
      const closeable = sql as { close?: () => Promise<void> };
      await closeable.close?.();
    }
  });

  it("aborts cleanly on AbortSignal and invokes onRetain release & onClose across all exit paths", async () => {
    const sql = await setupDb();
    try {
      let retains = 0;
      let releases = 0;
      let closes = 0;
      const ac = new AbortController();

      const stream = new SqlMergedSessionEventStream(sql, {
        pollIntervalMs: 500,
        signal: ac.signal,
        onRetain: () => {
          retains += 1;
          return () => {
            releases += 1;
          };
        },
        onClose: () => {
          closes += 1;
        },
      });

      const iterable = stream
        .subscribe({
          workspaceId: "ws_1",
          sessionId: "sess_merged_1",
          session: fixtureSession(),
        });
      // onRetain must fire synchronously on subscribe() before .next() is awaited.
      expect(retains).toBe(1);
      expect(releases).toBe(0);

      const iter = iterable[Symbol.asyncIterator]();
      const pendingNext = iter.next();
      await new Promise((r) => setTimeout(r, 15));

      ac.abort();
      const result = await pendingNext;
      expect(result.done).toBe(true);
      expect(releases).toBe(1);
      expect(closes).toBe(1);

      // Aborting before .next() is ever called still releases cleanly without hanging or leaking.
      const preAc = new AbortController();
      const preStream = new SqlMergedSessionEventStream(sql, {
        pollIntervalMs: 500,
        signal: preAc.signal,
        onRetain: () => {
          retains += 1;
          return () => {
            releases += 1;
          };
        },
        onClose: () => {
          closes += 1;
        },
      });
      const preIterable = preStream.subscribe({
        workspaceId: "ws_1",
        sessionId: "sess_merged_1",
        session: fixtureSession(),
      });
      expect(retains).toBe(2);
      expect(releases).toBe(1);
      preAc.abort();
      expect(releases).toBe(2);
      expect(closes).toBe(2);
      const preIter = preIterable[Symbol.asyncIterator]();
      expect((await preIter.next()).done).toBe(true);
      expect(releases).toBe(2);
      expect(closes).toBe(2);

      // Early consumer break via iter.return() also invokes release + onClose without double-firing.
      const stream2 = new SqlMergedSessionEventStream(sql, {
        pollIntervalMs: 500,
        onRetain: () => {
          retains += 1;
          return () => {
            releases += 1;
          };
        },
        onClose: () => {
          closes += 1;
        },
      });
      const iter2 = stream2
        .subscribe({
          workspaceId: "ws_1",
          sessionId: "sess_merged_1",
          session: fixtureSession(),
        })
        [Symbol.asyncIterator]();
      const firstPromise = iter2.next();
      await new Promise((r) => setTimeout(r, 10));
      await iter2.return?.();
      await firstPromise.catch(() => undefined);
      expect(retains).toBe(3);
      expect(releases).toBe(3);
      expect(closes).toBe(3);
    } finally {
      const closeable = sql as { close?: () => Promise<void> };
      await closeable.close?.();
    }
  });
});
