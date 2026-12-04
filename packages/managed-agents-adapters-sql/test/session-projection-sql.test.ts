import { createBetterSqlite3SqlClient } from "@open-managed-agents/sql-client/adapters/better-sqlite3";
import { sessionProjectionSchema } from "../src/session-projection-sql";
import { sessionProjectionSqlAuthorityConformance } from "./session-projection-authority.shared";

const managedSessionEventsDdl = `
CREATE TABLE IF NOT EXISTS managed_session_events (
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
CREATE INDEX IF NOT EXISTS idx_managed_session_events_workspace_session_seq
  ON managed_session_events (workspace_id, session_id, event_seq);
`;

sessionProjectionSqlAuthorityConformance("sqlite", async (run) => {
  const sql = await createBetterSqlite3SqlClient(":memory:");
  try {
    await sql.exec(managedSessionEventsDdl);
    await sql.exec(sessionProjectionSchema);
    await run(sql);
  } finally {
    const closeable = sql as { close?: () => Promise<void> | void };
    await closeable.close?.();
  }
});
