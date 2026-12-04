import { describe, expect, it } from "vitest";
import { createBetterSqlite3SqlClient } from "@open-managed-agents/sql-client/adapters/better-sqlite3";
import type { SessionRecord } from "@open-managed-agents/domain/sessions";
import { SqlSessionEventStore } from "../src/index";

const DDL = `
CREATE TABLE managed_sessions (
  workspace_id TEXT NOT NULL,
  id TEXT NOT NULL,
  document TEXT NOT NULL,
  revision INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  archived_at INTEGER,
  environment_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  agent_version INTEGER NOT NULL,
  deployment_id TEXT,
  status TEXT NOT NULL,
  PRIMARY KEY (workspace_id, id)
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
CREATE INDEX idx_managed_session_events_workspace_session_seq
  ON managed_session_events (workspace_id, session_id, event_seq);
`;

function sessionRecord(updatedAt: string, revision = 1): SessionRecord {
  return {
    id: "sess_seq",
    type: "session",
    status: "running",
    agent: { id: "agent_1", version: 1, type: "agent" },
    environmentId: "env_1",
    title: null,
    metadata: {},
    resources: [],
    usage: { inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 },
    stats: { activeSeconds: 0, durationSeconds: 0 },
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt,
    archivedAt: null,
    revision,
  } as unknown as SessionRecord;
}

describe("SqlSessionEventStore immutable event_seq (ADR 0018)", () => {
  it("assigns strictly monotonic event_seq across batches and keeps event_seq immutable across markProcessed", async () => {
    const sql = await createBetterSqlite3SqlClient(":memory:");
    try {
      await sql.exec(DDL);
      const initial = sessionRecord("2026-01-01T00:00:00.000Z", 1);
      await sql
        .prepare(
          `INSERT INTO managed_sessions
             (workspace_id, id, document, revision, created_at, updated_at, archived_at, environment_id, agent_id, agent_version, deployment_id, status)
           VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, NULL, ?)`,
        )
        .bind("ws_1", "sess_seq", JSON.stringify(initial), 1, 1000, 1000, "env_1", "agent_1", 1, "running")
        .run();

      const notified: Array<{ seq: number; id: string }> = [];
      const store = new SqlSessionEventStore(sql, {
        onEventsAppended: ({ events }) => {
          for (const item of events) notified.push({ seq: item.seq, id: item.event.id });
        },
      });

      const r1 = await store.append({
        workspaceId: "ws_1",
        sessionId: "sess_seq",
        expectedRevision: 1,
        events: [
          { id: "evt_1", type: "user.message", content: [{ type: "text", text: "first" }] } as any,
          { id: "evt_2", type: "user.message", content: [{ type: "text", text: "second" }] } as any,
        ],
        nextSession: sessionRecord("2026-01-01T00:00:01.000Z", 2),
      });
      expect(r1.type).toBe("appended");

      // Losing revision conflict must NOT insert rows or fire hook.
      const conflict = await store.append({
        workspaceId: "ws_1",
        sessionId: "sess_seq",
        expectedRevision: 1,
        events: [{ id: "evt_stale", type: "user.message", content: [{ type: "text", text: "stale" }] } as any],
        nextSession: sessionRecord("2026-01-01T00:00:02.000Z", 2),
      });
      expect(conflict.type).toBe("revision_conflict");

      // Second valid batch continues strictly at seq = 3.
      const r2 = await store.append({
        workspaceId: "ws_1",
        sessionId: "sess_seq",
        expectedRevision: 2,
        events: [{ id: "evt_3", type: "agent.message", content: [{ type: "text", text: "reply" }], processedAt: "2026-01-01T00:00:03.000Z" } as any],
        nextSession: sessionRecord("2026-01-01T00:00:03.000Z", 3),
      });
      expect(r2.type).toBe("appended");

      // markProcessed changes processed_at on evt_1 to a MUCH later time, but event_seq MUST stay 1!
      await store.markProcessed({
        workspaceId: "ws_1",
        sessionId: "sess_seq",
        eventIds: ["evt_1"],
        processedAt: "2026-01-01T01:00:00.000Z",
      });

      const rows = await sql
        .prepare("SELECT id, event_seq, processed_at FROM managed_session_events WHERE workspace_id = ? AND session_id = ? ORDER BY event_seq ASC")
        .bind("ws_1", "sess_seq")
        .all<{ id: string; event_seq: number; processed_at: number }>();

      expect(rows.results.map((r) => [r.id, r.event_seq])).toEqual([
        ["evt_1", 1],
        ["evt_2", 2],
        ["evt_3", 3],
      ]);
      expect(rows.results[0]!.processed_at).toBeGreaterThan(rows.results[2]!.processed_at);
      expect(notified).toEqual([
        { seq: 1, id: "evt_1" },
        { seq: 2, id: "evt_2" },
        { seq: 3, id: "evt_3" },
      ]);
    } finally {
      await sql.close?.();
    }
  });
});
