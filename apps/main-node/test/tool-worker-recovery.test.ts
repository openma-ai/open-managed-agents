import { expect, it, vi } from "vitest";
import { createBetterSqlite3SqlClient } from "@open-managed-agents/sql-client";
import { managedToolRequestSchema, SqlToolRequestStore } from "@open-managed-agents/managed-agents-adapters-sql";
import { ToolRequestWorker } from "@open-managed-agents/session-runtime-contract/tool-dispatch";
import { createManagedNodeToolWorker } from "../../../packages/control-plane-node/src/lib/node-managed-tool-worker";

it("keeps taking work when another workspace cannot accept a persisted receipt", async () => {
  const sql = await createBetterSqlite3SqlClient(":memory:");
  await sql.exec(managedToolRequestSchema);
  const store = new SqlToolRequestStore(sql);
  const enqueue = (id: string) => store.enqueue({
    id, workspaceId: id, sessionId: id, toolUseId: id, idempotencyKey: id,
    toolName: "bash", args: {}, concurrency: "parallel_safe", createdAt: new Date().toISOString(),
  });

  // A previous worker completed the tool but stopped before sending the receipt.
  await enqueue("old");
  await new ToolRequestWorker({
    workerId: "seed", store, leaseTtlMs: 30_000,
    execute: async () => ({ status: "succeeded", isError: false }),
  }).runOnce(new AbortController().signal);
  const execute = vi.fn(async () => "ok");
  const error = vi.fn();
  let unavailable = true;
  const send = vi.fn(async (workspace: string, _input: { idempotencyKey: string }) => {
    if (workspace === "old" && unavailable) throw new Error("temporarily unavailable");
    return { type: "accepted" as const };
  });
  const worker = createManagedNodeToolWorker({
    store, workerId: "consumer", sendSessionEvents: send, logger: { error, warn: vi.fn() },
    context: { find: async () => ({ session: {}, environment: {} }) as never },
    executeInSandbox: async ({ run }) => run({} as never),
    buildExecutableTools: async () => ({ bash: { execute } }),
  });

  worker.start();
  try {
    await vi.waitFor(() => expect(error).toHaveBeenCalled());
    await enqueue("fresh");
    worker.wake();
    await vi.waitFor(async () => {
      expect((await store.find({ requestId: "fresh" }))?.result?.publishedAt).toBeTruthy();
    });
    expect((await store.listPublishable()).map(row => row.id)).toEqual(["old"]);
    unavailable = false;
    await vi.waitFor(async () => expect(await store.listPublishable()).toEqual([]), { timeout: 4_000 });
    const retries = send.mock.calls.filter(([workspace]) => workspace === "old");
    expect(retries.length).toBeGreaterThan(1);
    expect(new Set(retries.map(([, input]) => input.idempotencyKey))).toEqual(new Set(["tool-result:old"]));
    expect(execute).toHaveBeenCalledTimes(1);
  } finally {
    await worker.stop();
  }
});
