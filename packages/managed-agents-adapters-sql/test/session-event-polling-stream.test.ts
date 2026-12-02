import { describe, expect, it } from "vitest";
import { createBetterSqlite3SqlClient } from "@open-managed-agents/sql-client";
import type { Session } from "@open-managed-agents/managed-agents-application";
import { SqlPersistedSessionEventStream } from "../src/session-event-polling-stream";

const session = {
  id: "session_01",
  agent: {} as never,
  archivedAt: null,
  budget: null,
  createdAt: "2026-09-08T00:00:00.000Z",
  environmentId: "env_self_01",
  metadata: {},
  outcomeEvaluations: [],
  resources: [],
  stats: {},
  status: "running",
  title: null,
  updatedAt: "2026-09-08T00:00:00.000Z",
  usage: {},
  vaultIds: [],
} satisfies Session;

async function fixture() {
  const client = await createBetterSqlite3SqlClient(":memory:");
  await client.exec(`CREATE TABLE managed_session_events (
    workspace_id text NOT NULL,
    session_id text NOT NULL,
    thread_id text,
    id text NOT NULL,
    type text NOT NULL,
    document text NOT NULL,
    processed_at integer NOT NULL,
    PRIMARY KEY (workspace_id, session_id, id)
  )`);
  await client.exec(`CREATE TABLE managed_sessions (
    workspace_id text NOT NULL,
    id text NOT NULL,
    archived_at integer,
    PRIMARY KEY (workspace_id, id)
  )`);
  await client.prepare(
    "INSERT INTO managed_sessions (workspace_id, id, archived_at) VALUES (?, ?, NULL)",
  ).bind("workspace_01", session.id).run();
  const sleepers: Array<() => void> = [];
  const stream = new SqlPersistedSessionEventStream(client, {
    pollIntervalMs: 1,
    sleep: async () => new Promise<void>((resolve) => sleepers.push(resolve)),
  });
  const append = async (event: Record<string, unknown>, threadId: string | null = null) => {
    await client.prepare(
      `INSERT INTO managed_session_events
        (workspace_id, session_id, thread_id, id, type, document, processed_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).bind(
      "workspace_01",
      session.id,
      threadId,
      event.id,
      event.type,
      JSON.stringify(event),
      Date.parse(String(event.processedAt)),
    ).run();
  };
  // Mirrors Node Session delete (event rows and Session row removed in one
  // batch) and archive (archived_at set, no event written).
  const deleteSession = async (sessionId = session.id) => {
    await client.prepare(
      "DELETE FROM managed_session_events WHERE workspace_id = ? AND session_id = ?",
    ).bind("workspace_01", sessionId).run();
    await client.prepare(
      "DELETE FROM managed_sessions WHERE workspace_id = ? AND id = ?",
    ).bind("workspace_01", sessionId).run();
  };
  const archiveSession = async (sessionId = session.id) => {
    await client.prepare(
      "UPDATE managed_sessions SET archived_at = ? WHERE workspace_id = ? AND id = ?",
    ).bind(Date.parse("2026-09-08T00:01:00.000Z"), "workspace_01", sessionId).run();
  };
  return { append, archiveSession, deleteSession, sleepers, stream };
}

async function waitForSleeper(sleepers: Array<() => void>) {
  for (let attempt = 0; attempt < 20 && sleepers.length === 0; attempt += 1) {
    await Promise.resolve();
  }
  expect(sleepers).toHaveLength(1);
}

describe("SqlPersistedSessionEventStream", () => {
  it("starts at the subscription watermark and emits new canonical events until idle", async () => {
    const { append, sleepers, stream } = await fixture();
    await append({
      id: "old",
      type: "session.status_running",
      processedAt: "2026-09-08T00:00:01.000Z",
    });
    const iterator = stream.subscribe({
      workspaceId: "workspace_01",
      sessionId: session.id,
      session,
    })[Symbol.asyncIterator]();
    const next = iterator.next();
    await waitForSleeper(sleepers);
    await append({
      id: "idle",
      type: "session.status_idle",
      processedAt: "2026-09-08T00:00:02.000Z",
      stopReason: { type: "end_turn" },
    });
    sleepers.shift()!();

    await expect(next).resolves.toMatchObject({
      done: false,
      value: { id: "idle", type: "session.status_idle" },
    });
    await expect(iterator.next()).resolves.toEqual({ done: true, value: undefined });
  });

  it("isolates a thread lane and terminates on its terminal event", async () => {
    const { append, sleepers, stream } = await fixture();
    const iterator = stream.subscribe({
      workspaceId: "workspace_01",
      sessionId: session.id,
      session,
      threadId: "thread_01",
      thread: {} as never,
    })[Symbol.asyncIterator]();
    const next = iterator.next();
    await waitForSleeper(sleepers);
    await append({
      id: "other",
      type: "agent.message",
      processedAt: "2026-09-08T00:00:02.000Z",
      content: [{ type: "text", text: "other" }],
    }, "thread_02");
    await append({
      id: "thread-idle",
      type: "session.thread_status_idle",
      processedAt: "2026-09-08T00:00:03.000Z",
      sessionThreadId: "thread_01",
      agentName: "worker",
      stopReason: { type: "end_turn" },
    }, "thread_01");
    sleepers.shift()!();

    await expect(next).resolves.toMatchObject({
      value: { id: "thread-idle", sessionThreadId: "thread_01" },
    });
    await expect(iterator.next()).resolves.toEqual({ done: true, value: undefined });
  });

  it("ends when the Session is deleted, which writes no terminal event", async () => {
    const { deleteSession, sleepers, stream } = await fixture();
    const iterator = stream.subscribe({
      workspaceId: "workspace_01",
      sessionId: session.id,
      session,
    })[Symbol.asyncIterator]();
    const next = iterator.next();
    await waitForSleeper(sleepers);
    await deleteSession();
    sleepers.shift()!();

    await expect(next).resolves.toEqual({ done: true, value: undefined });
  });

  it("delivers events committed before an archive, then ends", async () => {
    const { append, archiveSession, sleepers, stream } = await fixture();
    const iterator = stream.subscribe({
      workspaceId: "workspace_01",
      sessionId: session.id,
      session,
    })[Symbol.asyncIterator]();
    const first = iterator.next();
    await waitForSleeper(sleepers);
    sleepers.shift()!();
    await waitForSleeper(sleepers);
    await append({
      id: "last-word",
      type: "agent.message",
      processedAt: "2026-09-08T00:00:02.000Z",
      content: [{ type: "text", text: "bye" }],
    });
    await archiveSession();
    sleepers.shift()!();

    await expect(first).resolves.toMatchObject({
      done: false,
      value: { id: "last-word" },
    });
    const done = iterator.next();
    await waitForSleeper(sleepers);
    sleepers.shift()!();
    await expect(done).resolves.toEqual({ done: true, value: undefined });
  });

  it("ends a thread lane when its Session is deleted", async () => {
    const { deleteSession, sleepers, stream } = await fixture();
    const iterator = stream.subscribe({
      workspaceId: "workspace_01",
      sessionId: session.id,
      session,
      threadId: "thread_01",
      thread: {} as never,
    })[Symbol.asyncIterator]();
    const next = iterator.next();
    await waitForSleeper(sleepers);
    await deleteSession();
    sleepers.shift()!();

    await expect(next).resolves.toEqual({ done: true, value: undefined });
  });

  it("keeps polling a live Session through empty reads", async () => {
    const { append, sleepers, stream } = await fixture();
    const iterator = stream.subscribe({
      workspaceId: "workspace_01",
      sessionId: session.id,
      session,
    })[Symbol.asyncIterator]();
    const next = iterator.next();
    await waitForSleeper(sleepers);
    sleepers.shift()!();
    await waitForSleeper(sleepers);
    await append({
      id: "idle",
      type: "session.status_idle",
      processedAt: "2026-09-08T00:00:02.000Z",
      stopReason: { type: "end_turn" },
    });
    sleepers.shift()!();

    await expect(next).resolves.toMatchObject({ value: { id: "idle" } });
  });
});
