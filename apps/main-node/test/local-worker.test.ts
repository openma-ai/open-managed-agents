import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createBetterSqlite3SqlClient } from "@open-managed-agents/sql-client";
import { SqlToolRequestStore } from "@open-managed-agents/managed-agents-adapters-sql";
import { LocalPullToolWorker } from "@open-managed-agents/control-plane-node/local-worker";
import type { ToolRequest } from "@open-managed-agents/session-runtime-contract/tool-dispatch";

const TOOL_REQUESTS_DDL = `
CREATE TABLE managed_tool_requests (
  id TEXT PRIMARY KEY,
  idempotency_key TEXT NOT NULL UNIQUE,
  workspace_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  session_thread_id TEXT,
  tool_use_id TEXT NOT NULL,
  tool_name TEXT NOT NULL,
  args_json TEXT NOT NULL,
  concurrency TEXT NOT NULL,
  resource_key TEXT,
  created_at_ms INTEGER NOT NULL,
  available_at_ms INTEGER NOT NULL,
  state TEXT NOT NULL,
  attempt_count INTEGER NOT NULL DEFAULT 0,
  revision INTEGER NOT NULL DEFAULT 1,
  owner_id TEXT,
  attempt_id TEXT,
  generation INTEGER,
  claimed_at_ms INTEGER,
  lease_expires_at_ms INTEGER,
  result_json TEXT,
  cancelled_at_ms INTEGER,
  published_at_ms INTEGER,
  sandbox_token_hashes TEXT,
  sealed_egress_ca TEXT
);
`;

describe("LocalPullToolWorker — zero-BoxLite personal-PC pull tool worker (ADR 0018)", () => {
  it("executes built-in write, read, and bash tools directly in a local workspace over SQLite without BoxLite", async () => {
    const dir = mkdtempSync(join(tmpdir(), "oma-local-worker-"));
    const sql = await createBetterSqlite3SqlClient(":memory:");
    try {
      await sql.exec(TOOL_REQUESTS_DDL);
      const store = new SqlToolRequestStore(sql, { dialect: "sqlite" });
      const published: ToolRequest[] = [];

      const worker = new LocalPullToolWorker({
        ownerId: "local-pc-worker-1",
        store,
        cwd: dir,
        maxSlots: 2,
        publishResult: async (req) => {
          published.push(req);
        },
      });

      const base = Date.now();
      await store.enqueue({
        id: "req_1",
        idempotencyKey: "sess_local:tool:tu_1",
        workspaceId: "ws_local",
        sessionId: "sess_local",
        toolUseId: "tu_1",
        toolName: "write",
        args: { file_path: "hello.txt", content: "hello from local worker" },
        concurrency: "resource_serial",
        resourceKey: "file:/workspace/hello.txt",
        createdAt: new Date(base).toISOString(),
      });
      await store.enqueue({
        id: "req_2",
        idempotencyKey: "sess_local:tool:tu_2",
        workspaceId: "ws_local",
        sessionId: "sess_local",
        toolUseId: "tu_2",
        toolName: "read",
        args: { file_path: "hello.txt" },
        concurrency: "parallel_safe",
        resourceKey: "file:/workspace/hello.txt",
        createdAt: new Date(base + 1).toISOString(),
      });
      await store.enqueue({
        id: "req_3",
        idempotencyKey: "sess_local:tool:tu_3",
        workspaceId: "ws_local",
        sessionId: "sess_local",
        toolUseId: "tu_3",
        toolName: "bash",
        args: { command: "cat hello.txt | tr 'a-z' 'A-Z'" },
        concurrency: "exclusive",
        createdAt: new Date(base + 2).toISOString(),
      });

      // Because req_1 (write) blocks req_2 (same-path read) which blocks req_3 (exclusive bash),
      // three bounded drainOnce() calls execute them in strict admission order.
      const d1 = await worker.drainOnce();
      expect(d1.claimed).toBe(1);
      const d2 = await worker.drainOnce();
      expect(d2.claimed).toBe(1);
      const d3 = await worker.drainOnce();
      expect(d3.claimed).toBe(1);
      const d4 = await worker.drainOnce();
      expect(d4.claimed).toBe(0);

      expect(readFileSync(join(dir, "hello.txt"), "utf8")).toBe("hello from local worker");
      expect(published.map((r) => r.toolUseId)).toEqual(["tu_1", "tu_2", "tu_3"]);
      expect(published.every((r) => r.result?.status === "succeeded" && !r.result?.isError)).toBe(true);
      expect(String(published[1]?.result?.content)).toContain("hello from local worker");
      expect(String(published[2]?.result?.content)).toContain("HELLO FROM LOCAL WORKER");
    } finally {
      await sql.close?.();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
