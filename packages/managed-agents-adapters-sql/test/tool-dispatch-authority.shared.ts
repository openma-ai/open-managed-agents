import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { SqlClient } from "@open-managed-agents/sql-client";
import {
  buildToolRequestPoolState,
  checkToolRequestPoolInvariants,
  HOST_IO_TOOL_NAMES,
  InMemoryToolRequestStore,
  MCP_TOOL_NAME_PREFIX,
  SANDBOX_LOCAL_TOOL_NAMES,
  type ToolRequest,
  type ToolRequestFence,
  type ToolRequestInput,
} from "@open-managed-agents/session-runtime-contract/tool-dispatch";
import { SqlToolRequestStore } from "../src/tool-dispatch-sql";

const DIFF_SEEDS = Math.max(1, Number.parseInt(process.env.OMA_FVDD_DIFF_SEEDS ?? "25", 10) || 25);

const t0 = "2026-11-21T00:00:00.000Z";
const at = (seconds: number) => new Date(Date.parse(t0) + seconds * 1_000).toISOString();

function makeRequest(
  scope: { workspaceId: string; sessionId: string },
  id: string,
  toolName: string,
  overrides: Partial<ToolRequestInput> = {},
): ToolRequestInput {
  return {
    id,
    idempotencyKey: `idem-${id}`,
    workspaceId: scope.workspaceId,
    sessionId: scope.sessionId,
    toolUseId: `tool-${id}`,
    toolName,
    args: { id },
    concurrency: "parallel_safe",
    createdAt: t0,
    ...overrides,
  };
}

/**
 * Backend-neutral SQL authority conformance suite for `SqlToolRequestStore`.
 * Runs identically against SQLite/D1, real PostgreSQL, and real MySQL.
 */
export function toolDispatchSqlAuthorityConformance(
  dialect: "sqlite" | "postgres" | "mysql",
  withSql: (run: (sql: SqlClient) => Promise<void>) => Promise<void>,
): void {
  describe(`SqlToolRequestStore authority (${dialect})`, () => {
    it("persists idempotency, rejects conflicts, and stores a durable fenced result", async () => {
      await withSql(async (sql) => {
        const store = new SqlToolRequestStore(sql, { dialect });
        const scope = { workspaceId: `ws-${randomUUID()}`, sessionId: `s-${randomUUID()}` };
        const first = makeRequest(scope, `r1-${randomUUID()}`, "read", { resourceKey: "file:/workspace/a.txt" });
        await expect(store.enqueue(first)).resolves.toMatchObject({ type: "enqueued" });
        await expect(store.enqueue(first)).resolves.toMatchObject({ type: "replayed" });
        await expect(store.enqueue({ ...first, args: { changed: true } })).resolves.toMatchObject({ type: "conflict" });
        await expect(store.enqueue({ ...first, idempotencyKey: `different-${randomUUID()}` })).resolves.toMatchObject({ type: "conflict" });
        await expect(store.enqueue({ ...first, id: `different-id-${randomUUID()}` })).resolves.toMatchObject({ type: "conflict" });

        const second = makeRequest(scope, `r2-${randomUUID()}`, "read", { resourceKey: "file:/workspace/b.txt", createdAt: at(1) });
        await store.enqueue(second);

        const claimed = await store.poll({ workerId: "worker-1", now: at(2), leaseTtlMs: 30_000, limit: 8, ...scope });
        expect(claimed.type).toBe("claimed");
        if (claimed.type !== "claimed") return;
        expect(claimed.leases).toHaveLength(2);

        // Case-sensitive fence check (especially important on MySQL utf8mb4_unicode_ci).
        await expect(store.renew({
          fence: { ...claimed.leases[0]!.fence, ownerId: "WORKER-1" },
          renewedAt: at(3),
          leaseTtlMs: 30_000,
        })).resolves.toEqual({ type: "lost" });

        const renewed = await store.renew({
          fence: claimed.leases[0]!.fence,
          renewedAt: at(3),
          leaseTtlMs: 30_000,
        });
        expect(renewed.type).toBe("renewed");
        if (renewed.type !== "renewed") return;

        // Stale pre-renewal fence cannot complete.
        await expect(store.complete({
          fence: claimed.leases[0]!.fence,
          result: { status: "succeeded", isError: false, content: "stale", completedAt: at(4) },
        })).resolves.toEqual({ type: "lost" });

        const completed = await store.complete({
          fence: renewed.fence,
          result: { status: "succeeded", isError: false, content: "ok", completedAt: at(4) },
        });
        expect(completed.type).toBe("completed");
        // Same fence replay returns replayed; different attempt/generation returns lost.
        await expect(store.complete({
          fence: renewed.fence,
          result: { status: "succeeded", isError: false, content: "ok", completedAt: at(4) },
        })).resolves.toMatchObject({ type: "replayed" });
        await expect(store.complete({
          fence: { ...renewed.fence, generation: renewed.fence.generation + 1 },
          result: { status: "succeeded", isError: false, content: "stale-gen", completedAt: at(4) },
        })).resolves.toEqual({ type: "lost" });

        const found = await store.find({ requestId: first.id });
        expect(found?.result?.content).toBe("ok");
      });
    });

    it("enforces admission-order barriers, per-resource locking, and per-session concurrency", async () => {
      await withSql(async (sql) => {
        const store = new SqlToolRequestStore(sql, { dialect });
        const scope = { workspaceId: `ws-${randomUUID()}`, sessionId: `s-${randomUUID()}` };
        const r1 = makeRequest(scope, `1-read-${randomUUID()}`, "read", { concurrency: "parallel_safe", resourceKey: "file:/workspace/a.txt", createdAt: at(0) });
        const w1 = makeRequest(scope, `2-write-${randomUUID()}`, "write", { concurrency: "resource_serial", resourceKey: "file:/workspace/a.txt", createdAt: at(1) });
        const r2 = makeRequest(scope, `3-read-${randomUUID()}`, "read", { concurrency: "parallel_safe", resourceKey: "file:/workspace/a.txt", createdAt: at(2) });
        const w2 = makeRequest(scope, `4-write-${randomUUID()}`, "write", { concurrency: "resource_serial", resourceKey: "file:/workspace/b.txt", createdAt: at(3) });
        const g1 = makeRequest(scope, `5-grep-${randomUUID()}`, "grep", { concurrency: "parallel_safe", resourceKey: "dir:/workspace", createdAt: at(4) });
        for (const req of [r1, w1, r2, w2, g1]) await store.enqueue(req);

        // r1 + w2 touch disjoint files so they claim together; w1 waits for r1; r2 MUST NOT jump w1; g1 (dir:/workspace) overlaps w1 and w2!
        const first = await store.poll({ workerId: "worker-a", now: at(5), leaseTtlMs: 30_000, limit: 8, maxSessionConcurrency: 4, ...scope });
        expect(first.type).toBe("claimed");
        if (first.type !== "claimed") return;
        expect(first.leases.map((l) => l.request.id)).toEqual([r1.id, w2.id]);

        // Second poll cannot jump r2 or g1 ahead of queued w1 / active w2.
        await expect(store.poll({ workerId: "worker-b", now: at(6), leaseTtlMs: 30_000, limit: 8, ...scope })).resolves.toEqual({ type: "empty" });

        // Complete r1 -> w1 claims; r2 still blocked behind active w1; g1 still blocked behind active w1/w2.
        await store.complete({ fence: first.leases[0]!.fence, result: { status: "succeeded", isError: false, content: "r1", completedAt: at(7) } });
        const second = await store.poll({ workerId: "worker-a", now: at(8), leaseTtlMs: 30_000, limit: 8, ...scope });
        expect(second.type).toBe("claimed");
        if (second.type !== "claimed") return;
        expect(second.leases.map((l) => l.request.id)).toEqual([w1.id]);

        // Complete w1 and w2 -> r2 and g1 (both parallel_safe) claim together!
        await store.complete({ fence: second.leases[0]!.fence, result: { status: "succeeded", isError: false, content: "w1", completedAt: at(9) } });
        await store.complete({ fence: first.leases[1]!.fence, result: { status: "succeeded", isError: false, content: "w2", completedAt: at(9) } });
        const third = await store.poll({ workerId: "worker-a", now: at(10), leaseTtlMs: 30_000, limit: 8, ...scope });
        expect(third.type).toBe("claimed");
        if (third.type !== "claimed") return;
        expect(third.leases.map((l) => l.request.id)).toEqual([r2.id, g1.id]);
      });
    });

    it("serializes concurrent workers polling the same session for exclusive work (no double claim)", async () => {
      await withSql(async (sql) => {
        const storeA = new SqlToolRequestStore(sql, { dialect });
        const storeB = new SqlToolRequestStore(sql, { dialect });
        const scope = { workspaceId: `ws-${randomUUID()}`, sessionId: `s-${randomUUID()}` };
        const e1 = makeRequest(scope, `e1-${randomUUID()}`, "bash", { concurrency: "exclusive", createdAt: at(0) });
        const e2 = makeRequest(scope, `e2-${randomUUID()}`, "bash", { concurrency: "exclusive", createdAt: at(1) });
        await storeA.enqueue(e1);
        await storeA.enqueue(e2);

        const [pollA, pollB] = await Promise.all([
          storeA.poll({ workerId: "worker-a", now: at(2), leaseTtlMs: 30_000, limit: 1, ...scope }),
          storeB.poll({ workerId: "worker-b", now: at(2), leaseTtlMs: 30_000, limit: 1, ...scope }),
        ]);
        const claimed = [
          ...(pollA.type === "claimed" ? pollA.leases : []),
          ...(pollB.type === "claimed" ? pollB.leases : []),
        ];
        expect(claimed).toHaveLength(1);
        expect(claimed[0]!.request.id).toBe(e1.id);
      });
    });

    it("redelivers expired parallel_safe leases up to maxAttempts and settles expired side-effecting leases as dispatched_unknown", async () => {
      await withSql(async (sql) => {
        const store = new SqlToolRequestStore(sql, { dialect });
        const scopeRead = { workspaceId: `ws-${randomUUID()}`, sessionId: `s-read-${randomUUID()}` };
        const scopeMut = { workspaceId: `ws-${randomUUID()}`, sessionId: `s-mut-${randomUUID()}` };
        const readReq = makeRequest(scopeRead, `read-${randomUUID()}`, "read", { concurrency: "parallel_safe", createdAt: at(0) });
        const mutReq = makeRequest(scopeMut, `bash-${randomUUID()}`, "bash", { concurrency: "exclusive", createdAt: at(0) });
        await store.enqueue(readReq);
        await store.enqueue(mutReq);

        const r1 = await store.poll({ workerId: "w1", now: at(0), leaseTtlMs: 5_000, maxAttempts: 2, ...scopeRead });
        const m1 = await store.poll({ workerId: "w1", now: at(0), leaseTtlMs: 5_000, maxAttempts: 2, ...scopeMut });
        expect(r1.type).toBe("claimed");
        expect(m1.type).toBe("claimed");
        if (r1.type !== "claimed" || m1.type !== "claimed") return;

        // Expire both leases at t+6s.
        const r2 = await store.poll({ workerId: "w2", now: at(6), leaseTtlMs: 5_000, maxAttempts: 2, ...scopeRead });
        expect(r2.type).toBe("claimed");
        if (r2.type !== "claimed") return;
        expect(r2.leases[0]!.request.attemptCount).toBe(2);
        // Stale gen-1 completion rejected.
        await expect(store.complete({
          fence: r1.leases[0]!.fence,
          result: { status: "succeeded", isError: false, content: "stale", completedAt: at(7) },
        })).resolves.toEqual({ type: "lost" });
        // Expire gen-2 -> exhausted.
        const exhausted = await store.reclaimExpired({ now: at(12), maxAttempts: 2, ...scopeRead });
        expect(exhausted.exhausted).toHaveLength(1);
        expect(exhausted.exhausted[0]!.result?.exhausted).toBe(true);

        // Mutating call MUST NOT be reclaimed for blind re-execution; settles to dispatched_unknown.
        const mutReclaim = await store.reclaimExpired({ now: at(6), maxAttempts: 2, ...scopeMut });
        expect(mutReclaim.requeued).toEqual([]);
        expect(mutReclaim.unknownOutcome).toHaveLength(1);
        expect(mutReclaim.unknownOutcome[0]!.result).toMatchObject({
          status: "failed",
          isError: true,
          outcome: "dispatched_unknown",
        });
        await expect(store.poll({ workerId: "w2", now: at(7), leaseTtlMs: 5_000, ...scopeMut })).resolves.toEqual({ type: "empty" });
        await expect(store.complete({
          fence: m1.leases[0]!.fence,
          result: { status: "succeeded", isError: false, content: "late", completedAt: at(7) },
        })).resolves.toEqual({ type: "lost" });
      });
    });

    it("gates publication strictly on admission order and cancels in-flight session requests", async () => {
      await withSql(async (sql) => {
        const store = new SqlToolRequestStore(sql, { dialect });
        const scope = { workspaceId: `ws-${randomUUID()}`, sessionId: `s-${randomUUID()}` };
        const first = makeRequest(scope, `p1-${randomUUID()}`, "read", { createdAt: at(0) });
        const second = makeRequest(scope, `p2-${randomUUID()}`, "read", { createdAt: at(1) });
        await store.enqueue(first);
        await store.enqueue(second);

        const claimed = await store.poll({ workerId: "w1", now: at(2), leaseTtlMs: 30_000, limit: 4, ...scope });
        expect(claimed.type).toBe("claimed");
        if (claimed.type !== "claimed") return;

        // Complete second BEFORE first -> nothing publishable yet.
        await store.complete({ fence: claimed.leases[1]!.fence, result: { status: "succeeded", isError: false, content: "second", completedAt: at(3) } });
        expect(await store.listPublishable(scope)).toEqual([]);

        // Complete first -> BOTH become publishable in strict admission order [first, second].
        await store.complete({ fence: claimed.leases[0]!.fence, result: { status: "succeeded", isError: false, content: "first", completedAt: at(4) } });
        const ready = await store.listPublishable(scope);
        expect(ready.map((r) => r.id)).toEqual([first.id, second.id]);

        for (const item of ready) {
          expect(await store.markPublished({ requestId: item.id, publishedAt: at(5) })).toBe(true);
        }
        expect(await store.listPublishable(scope)).toEqual([]);

        // Enqueue + claim a third call, then cancelSession -> fences out worker.
        const third = makeRequest(scope, `p3-${randomUUID()}`, "bash", { concurrency: "exclusive", createdAt: at(6) });
        await store.enqueue(third);
        const claimed3 = await store.poll({ workerId: "w1", now: at(7), leaseTtlMs: 30_000, limit: 1, ...scope });
        expect(claimed3.type).toBe("claimed");
        if (claimed3.type !== "claimed") return;
        const cancelled = await store.cancelSession({ ...scope, cancelledAt: at(8) });
        expect(cancelled.map((r) => r.id)).toEqual([third.id]);
        await expect(store.complete({
          fence: claimed3.leases[0]!.fence,
          result: { status: "succeeded", isError: false, content: "after-cancel", completedAt: at(9) },
        })).resolves.toEqual({ type: "lost" });
      });
    });

    it("publishes results containing nested publishedAt JSON keys and isolates threads in listPublishable", async () => {
      await withSql(async (sql) => {
        const store = new SqlToolRequestStore(sql, { dialect });
        const scope = { workspaceId: `ws-${randomUUID()}`, sessionId: `s-${randomUUID()}` };
        const child = makeRequest(scope, `child-${randomUUID()}`, "read", {
          sessionThreadId: "sthr_child_sub",
          createdAt: at(0),
        });
        const primary = makeRequest(scope, `prim-${randomUUID()}`, "read", {
          sessionThreadId: "sthr_primary",
          createdAt: at(1),
        });
        await store.enqueue(child);
        await store.enqueue(primary);

        const claimed = await store.poll({ workerId: "w1", now: at(2), leaseTtlMs: 30_000, limit: 4, ...scope });
        expect(claimed.type).toBe("claimed");
        if (claimed.type !== "claimed") return;
        const primaryLease = claimed.leases.find((l) => l.request.id === primary.id)!;

        // Result payload contains `"publishedAt":"..."` — must NOT trick listPublishable into skipping it!
        await store.complete({
          fence: primaryLease.fence,
          result: {
            status: "succeeded",
            isError: false,
            content: { article: { publishedAt: "2026-01-01T00:00:00Z", title: "Release Notes" } },
            completedAt: at(3),
          },
        });

        // Primary is publishable immediately even while child thread request is still claimed.
        const ready = await store.listPublishable(scope);
        expect(ready.map((r) => r.id)).toEqual([primary.id]);
        expect(await store.markPublished({ requestId: primary.id, publishedAt: at(4) })).toBe(true);
        expect(await store.listPublishable(scope)).toEqual([]);
      });
    });

    it("allows resource-less parallel_safe calls alongside file-scoped writes and enforces dir/file containment and maxSessionConcurrency under concurrent pollers", async () => {
      await withSql(async (sql) => {
        const storeA = new SqlToolRequestStore(sql, { dialect });
        const storeB = new SqlToolRequestStore(sql, { dialect });
        const scope = { workspaceId: `ws-${randomUUID()}`, sessionId: `s-${randomUUID()}` };

        // 1. web_fetch (parallel_safe, no resourceKey) runs alongside file-scoped write.
        const writeA = makeRequest(scope, `w-a-${randomUUID()}`, "write", {
          concurrency: "resource_serial",
          resourceKey: "file:/workspace/sub/a.txt",
          createdAt: at(0),
        });
        const webFetch = makeRequest(scope, `web-${randomUUID()}`, "web_fetch", {
          concurrency: "parallel_safe",
          createdAt: at(1),
        });
        const globDir = makeRequest(scope, `glob-${randomUUID()}`, "glob", {
          concurrency: "parallel_safe",
          resourceKey: "dir:/workspace",
          createdAt: at(2),
        });
        const readAfterWrite = makeRequest(scope, `read-a-${randomUUID()}`, "read", {
          concurrency: "parallel_safe",
          resourceKey: "file:/workspace/sub/a.txt",
          createdAt: at(3),
        });
        for (const req of [writeA, webFetch, globDir, readAfterWrite]) await storeA.enqueue(req);

        // Concurrent pollers with maxSessionConcurrency=2:
        // writeA + webFetch claim (disjoint); globDir (dir:/workspace contains /workspace/sub/a.txt)
        // and readAfterWrite MUST remain blocked behind writeA!
        const [p1, p2] = await Promise.all([
          storeA.poll({ workerId: "w-a", now: at(4), leaseTtlMs: 30_000, limit: 4, maxSessionConcurrency: 2, ...scope }),
          storeB.poll({ workerId: "w-b", now: at(4), leaseTtlMs: 30_000, limit: 4, maxSessionConcurrency: 2, ...scope }),
        ]);
        const claimedIds = [
          ...(p1.type === "claimed" ? p1.leases : []),
          ...(p2.type === "claimed" ? p2.leases : []),
        ].map((l) => l.request.id).sort();
        expect(claimedIds).toEqual([writeA.id, webFetch.id].sort());
      });
    });

    it("filters by multi-plane tool name/prefix rules while preserving cross-plane admission barriers", async () => {
      await withSql(async (sql) => {
        const store = new SqlToolRequestStore(sql, { dialect });
        const scope = { workspaceId: `ws-${randomUUID()}`, sessionId: `s-${randomUUID()}` };
        const hostFilter = { toolNames: HOST_IO_TOOL_NAMES, toolNamePrefixes: [MCP_TOOL_NAME_PREFIX] };
        const sessionLocalFilter = {
          excludeToolNames: [...SANDBOX_LOCAL_TOOL_NAMES, ...HOST_IO_TOOL_NAMES],
          excludeToolNamePrefixes: [MCP_TOOL_NAME_PREFIX],
        };

        // 1. Prefix matching treats "_" literally (mcpXX must NOT match "mcp__"), and
        // sandbox vs host vs session_local pools stay cleanly partitioned when non-conflicting.
        const rRead = makeRequest(scope, `read-${randomUUID()}`, "read", { concurrency: "parallel_safe", createdAt: at(0) });
        const rWeb = makeRequest(scope, `web-${randomUUID()}`, "web_search", { concurrency: "parallel_safe", createdAt: at(1) });
        const rMcp = makeRequest(scope, `mcp-${randomUUID()}`, "mcp__gh__create_issue", { concurrency: "exclusive", createdAt: at(2) });
        const rLookalike = makeRequest(scope, `fake-${randomUUID()}`, "mcpXXfake", { concurrency: "parallel_safe", createdAt: at(3) });
        const rSched = makeRequest(scope, `sched-${randomUUID()}`, "schedule", { concurrency: "parallel_safe", createdAt: at(4) });
        for (const req of [rRead, rWeb, rLookalike, rSched]) await store.enqueue(req);

        const sClaim = await store.poll({ workerId: "sbx", now: at(5), leaseTtlMs: 30_000, limit: 4, toolNames: SANDBOX_LOCAL_TOOL_NAMES, ...scope });
        expect(sClaim.type === "claimed" ? sClaim.leases.map((l) => l.request.id) : []).toEqual([rRead.id]);

        const hClaim = await store.poll({ workerId: "host", now: at(5), leaseTtlMs: 30_000, limit: 4, ...hostFilter, ...scope });
        expect(hClaim.type === "claimed" ? hClaim.leases.map((l) => l.request.id) : []).toEqual([rWeb.id]);

        const lClaim = await store.poll({ workerId: "do", now: at(5), leaseTtlMs: 30_000, limit: 4, ...sessionLocalFilter, ...scope });
        expect(lClaim.type === "claimed" ? lClaim.leases.map((l) => l.request.id) : []).toEqual([rLookalike.id, rSched.id]);

        // Settle initial calls before testing exclusive cross-plane barriers.
        for (const lease of [
          ...(sClaim.type === "claimed" ? sClaim.leases : []),
          ...(hClaim.type === "claimed" ? hClaim.leases : []),
          ...(lClaim.type === "claimed" ? lClaim.leases : []),
        ]) {
          await store.complete({ fence: lease.fence, result: { status: "succeeded", isError: false, content: "ok", completedAt: at(6) } });
        }

        // 2. Exclusive bash blocks a later parallel_safe web_search until bash completes.
        const bash1 = makeRequest(scope, `bash-${randomUUID()}`, "bash", { concurrency: "exclusive", createdAt: at(10) });
        const webAfterBash = makeRequest(scope, `web2-${randomUUID()}`, "web_search", { concurrency: "parallel_safe", createdAt: at(11) });
        await store.enqueue(bash1);
        await store.enqueue(webAfterBash);

        await expect(store.poll({ workerId: "host", now: at(12), leaseTtlMs: 30_000, limit: 4, ...hostFilter, ...scope }))
          .resolves.toEqual({ type: "empty" });
        const bashClaim = await store.poll({ workerId: "sbx", now: at(12), leaseTtlMs: 30_000, limit: 4, toolNames: SANDBOX_LOCAL_TOOL_NAMES, ...scope });
        expect(bashClaim.type).toBe("claimed");
        if (bashClaim.type !== "claimed") return;
        await expect(store.poll({ workerId: "host", now: at(13), leaseTtlMs: 30_000, limit: 4, ...hostFilter, ...scope }))
          .resolves.toEqual({ type: "empty" });
        await store.complete({ fence: bashClaim.leases[0]!.fence, result: { status: "succeeded", isError: false, content: "ok", completedAt: at(14) } });

        // 3. Enqueue exclusive mcp__ before parallel_safe read: complete webAfterBash, then host claims mcp__, and sandbox CANNOT claim read until mcp__ completes.
        await store.enqueue({ ...rMcp, createdAt: at(15) });
        const readAfterMcp = makeRequest(scope, `read2-${randomUUID()}`, "read", { concurrency: "parallel_safe", createdAt: at(16) });
        await store.enqueue(readAfterMcp);

        const web2Claim = await store.poll({ workerId: "host", now: at(17), leaseTtlMs: 30_000, limit: 4, ...hostFilter, ...scope });
        expect(web2Claim.type === "claimed" ? web2Claim.leases.map((l) => l.request.id) : []).toEqual([webAfterBash.id]);
        if (web2Claim.type === "claimed") {
          await store.complete({ fence: web2Claim.leases[0]!.fence, result: { status: "succeeded", isError: false, content: "ok", completedAt: at(18) } });
        }
        // Even while rMcp is still queued ahead of readAfterMcp, sandbox cannot claim readAfterMcp.
        await expect(store.poll({ workerId: "sbx", now: at(18), leaseTtlMs: 30_000, limit: 4, toolNames: SANDBOX_LOCAL_TOOL_NAMES, ...scope }))
          .resolves.toEqual({ type: "empty" });
        const mcpClaim = await store.poll({ workerId: "host", now: at(19), leaseTtlMs: 30_000, limit: 4, ...hostFilter, ...scope });
        expect(mcpClaim.type === "claimed" ? mcpClaim.leases.map((l) => l.request.id) : []).toEqual([rMcp.id]);
        await expect(store.poll({ workerId: "sbx", now: at(19), leaseTtlMs: 30_000, limit: 4, toolNames: SANDBOX_LOCAL_TOOL_NAMES, ...scope }))
          .resolves.toEqual({ type: "empty" });
        if (mcpClaim.type === "claimed") {
          await store.complete({ fence: mcpClaim.leases[0]!.fence, result: { status: "succeeded", isError: false, content: "ok", completedAt: at(20) } });
        }
        const readUnblocked = await store.poll({ workerId: "sbx", now: at(21), leaseTtlMs: 30_000, limit: 4, toolNames: SANDBOX_LOCAL_TOOL_NAMES, ...scope });
        expect(readUnblocked.type === "claimed" ? readUnblocked.leases.map((l) => l.request.id) : []).toEqual([readAfterMcp.id]);

        // Empty include arrays fail closed.
        await expect(store.poll({ workerId: "none", now: at(22), leaseTtlMs: 30_000, toolNames: [], ...scope }))
          .resolves.toEqual({ type: "empty" });
      });
    });

    it("Slot 5 Differential Oracle: SqlToolRequestStore matches InMemoryToolRequestStore across 25 seeded sequences (INV-S5, INV-S7, INV-L4)", async () => {
      let seedState = 0x7001d150;
      const nextRand = (max: number) => {
        seedState = (seedState + 0x6d2b79f5) | 0;
        let t = Math.imul(seedState ^ (seedState >>> 15), 1 | seedState);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return Math.floor((((t ^ (t >>> 14)) >>> 0) / 4294967296) * max);
      };
      const pick = <T,>(items: readonly T[]): T => items[nextRand(items.length)]!;

      await withSql(async (sql) => {
        for (let seed = 1; seed <= DIFF_SEEDS; seed++) {
          const memStore = new InMemoryToolRequestStore();
          const sqlStore = new SqlToolRequestStore(sql, { dialect });
          const scope = { workspaceId: `ws_td_${dialect}_${seed}_${randomUUID()}`, sessionId: `s_${seed}` };
          const baseIds = [0, 1, 2, 3].map((idx) => `r_${seed}_${idx}_${randomUUID()}`);
          const knownIds = new Set<string>();
          const knownFences: ToolRequestFence[] = [];
          let clockMs = Date.parse(t0);

          const syncCheck = async (stepLabel: string) => {
            const sqlReqs: ToolRequest[] = [];
            for (const id of knownIds) {
              const [mReq, sReq] = await Promise.all([
                memStore.find({ requestId: id }),
                sqlStore.find({ requestId: id }),
              ]);
              expect(sReq, `seed=${seed} ${stepLabel} find(${id})`).toEqual(mReq);
              if (sReq !== null) sqlReqs.push(sReq);
            }
            const pool = buildToolRequestPoolState(sqlReqs, { maxAttempts: 2 });
            expect(checkToolRequestPoolInvariants(pool), `seed=${seed} ${stepLabel} invariants`).toEqual([]);
          };

          for (let step = 0; step < 30; step++) {
            clockMs += 500 + nextRand(2500);
            const nowIso = new Date(clockMs).toISOString();
            const op = nextRand(10);

            if (op <= 2) {
              const slot = nextRand(baseIds.length);
              const baseId = baseIds[slot]!;
              const variant = nextRand(10);
              const concurrency = pick(["parallel_safe", "resource_serial", "exclusive"] as const);
              const resourceKey = concurrency === "exclusive"
                ? undefined
                : pick([undefined, "file:/workspace/a.txt", "file:/workspace/b.txt", "dir:/workspace"] as const);
              const toolName = concurrency === "exclusive"
                ? "bash"
                : concurrency === "resource_serial"
                  ? "write"
                  : pick(["read", "web_search", "mcp__gh__get"] as const);
              const reqInput: ToolRequestInput = variant === 0
                // Different id with same idempotencyKey (tests INV-S7 id mismatch conflict when baseId exists).
                ? {
                    id: `${baseId}_alt_${step}`,
                    idempotencyKey: `idem-${baseId}`,
                    workspaceId: scope.workspaceId,
                    sessionId: scope.sessionId,
                    sessionThreadId: slot % 2 === 0 ? "sthr_primary" : "sthr_child",
                    toolUseId: `tu-${baseId}`,
                    toolName,
                    args: { slot },
                    concurrency,
                    ...(resourceKey !== undefined ? { resourceKey } : {}),
                    createdAt: nowIso,
                  }
                : {
                    id: baseId,
                    idempotencyKey: variant === 1 ? `idem-alt-${baseId}-${step}` : `idem-${baseId}`,
                    workspaceId: scope.workspaceId,
                    sessionId: scope.sessionId,
                    sessionThreadId: slot % 2 === 0 ? "sthr_primary" : "sthr_child",
                    toolUseId: `tu-${baseId}`,
                    toolName,
                    args: variant === 2 ? { mutated: step } : { slot },
                    concurrency,
                    ...(resourceKey !== undefined ? { resourceKey } : {}),
                    createdAt: nowIso,
                  };
              const [mRes, sRes] = await Promise.all([memStore.enqueue(reqInput), sqlStore.enqueue(reqInput)]);
              expect(sRes, `seed=${seed} step=${step} enqueue`).toEqual(mRes);
              if (sRes.type === "enqueued") knownIds.add(sRes.request.id);
              await syncCheck(`step=${step}:enqueue`);
            } else if (op <= 4) {
              const filterKind = nextRand(4);
              const pollInput = {
                workerId: pick(["w_1", "w_2"] as const),
                now: nowIso,
                leaseTtlMs: 3_000,
                limit: 1 + nextRand(3),
                maxSessionConcurrency: 2,
                maxAttempts: 2,
                ...scope,
                ...(filterKind === 1 ? { toolNames: SANDBOX_LOCAL_TOOL_NAMES } : {}),
                ...(filterKind === 2 ? { toolNames: HOST_IO_TOOL_NAMES, toolNamePrefixes: [MCP_TOOL_NAME_PREFIX] } : {}),
              };
              const [mPoll, sPoll] = await Promise.all([memStore.poll(pollInput), sqlStore.poll(pollInput)]);
              expect(sPoll, `seed=${seed} step=${step} poll`).toEqual(mPoll);
              if (sPoll.type === "claimed") {
                for (const lease of sPoll.leases) {
                  knownFences.push(lease.fence);
                }
              }
              await syncCheck(`step=${step}:poll`);
            } else if (op === 5) {
              const [mReclaim, sReclaim] = await Promise.all([
                memStore.reclaimExpired({ now: nowIso, maxAttempts: 2, ...scope }),
                sqlStore.reclaimExpired({ now: nowIso, maxAttempts: 2, ...scope }),
              ]);
              expect(sReclaim, `seed=${seed} step=${step} reclaim`).toEqual(mReclaim);
              await syncCheck(`step=${step}:reclaim`);
            } else if (op === 6 && knownFences.length > 0) {
              const fence = pick(knownFences);
              const [mRenew, sRenew] = await Promise.all([
                memStore.renew({ fence, renewedAt: nowIso, leaseTtlMs: 3_000 }),
                sqlStore.renew({ fence, renewedAt: nowIso, leaseTtlMs: 3_000 }),
              ]);
              expect(sRenew, `seed=${seed} step=${step} renew`).toEqual(mRenew);
              if (sRenew.type === "renewed") {
                knownFences.push(sRenew.fence);
              }
              await syncCheck(`step=${step}:renew`);
            } else if (op === 7 && knownFences.length > 0) {
              const fence = pick(knownFences);
              const resultPayload = {
                status: nextRand(5) === 0 ? ("failed" as const) : ("succeeded" as const),
                isError: nextRand(5) === 0,
                content: { ok: step },
                completedAt: nowIso,
              };
              const [mComp, sComp] = await Promise.all([
                memStore.complete({ fence, result: resultPayload }),
                sqlStore.complete({ fence, result: resultPayload }),
              ]);
              expect(sComp, `seed=${seed} step=${step} complete`).toEqual(mComp);
              await syncCheck(`step=${step}:complete`);
            } else if (op === 8) {
              if (nextRand(4) === 0) {
                const threadFilter = nextRand(2) === 0 ? "sthr_primary" : undefined;
                const [mCs, sCs] = await Promise.all([
                  memStore.cancelSession({ ...scope, ...(threadFilter ? { sessionThreadId: threadFilter } : {}), cancelledAt: nowIso }),
                  sqlStore.cancelSession({ ...scope, ...(threadFilter ? { sessionThreadId: threadFilter } : {}), cancelledAt: nowIso }),
                ]);
                expect(sCs, `seed=${seed} step=${step} cancelSession`).toEqual(mCs);
              } else if (knownIds.size > 0) {
                const requestId = pick([...knownIds]);
                const matchingFence = [...knownFences].reverse().find((f) => f.requestId === requestId);
                const useFence = matchingFence !== undefined && nextRand(4) !== 0 ? matchingFence : undefined;
                const [mCan, sCan] = await Promise.all([
                  memStore.cancel({ requestId, cancelledAt: nowIso, ...(useFence ? { fence: useFence } : {}) }),
                  sqlStore.cancel({ requestId, cancelledAt: nowIso, ...(useFence ? { fence: useFence } : {}) }),
                ]);
                expect(sCan, `seed=${seed} step=${step} cancel`).toEqual(mCan);
              }
              await syncCheck(`step=${step}:cancel`);
            } else {
              const [mPub, sPub] = await Promise.all([
                memStore.listPublishable(scope),
                sqlStore.listPublishable(scope),
              ]);
              expect(sPub, `seed=${seed} step=${step} listPublishable`).toEqual(mPub);
              if (sPub.length > 0) {
                const target = pick(sPub);
                const [mMark, sMark] = await Promise.all([
                  memStore.markPublished({ requestId: target.id, publishedAt: nowIso }),
                  sqlStore.markPublished({ requestId: target.id, publishedAt: nowIso }),
                ]);
                expect(sMark, `seed=${seed} step=${step} markPublished`).toBe(mMark);
              }
              await syncCheck(`step=${step}:publish`);
            }
          }
        }

        // Anti-vacuity: verify the shared invariant checker catches corrupted SQL state.
        const mutReq = makeRequest({ workspaceId: `ws_neg_${dialect}_${randomUUID()}`, sessionId: "s_neg" }, `neg_${randomUUID()}`, "bash", {
          concurrency: "exclusive",
        });
        const sqlStore = new SqlToolRequestStore(sql, { dialect });
        await sqlStore.enqueue(mutReq);
        const claimed = await sqlStore.poll({ workerId: "w_neg", now: t0, leaseTtlMs: 5_000, workspaceId: mutReq.workspaceId, sessionId: mutReq.sessionId });
        expect(claimed.type).toBe("claimed");
        const corrupted = await sqlStore.find({ requestId: mutReq.id });
        expect(corrupted).not.toBeNull();
        const mutantQueuedWithAttempt1: ToolRequest = { ...corrupted!, state: "queued", claim: null };
        const violations = checkToolRequestPoolInvariants(buildToolRequestPoolState([mutantQueuedWithAttempt1]));
        expect(violations.some((v) => v.id === "INV-S7")).toBe(true);
      });
    });
  });
}
