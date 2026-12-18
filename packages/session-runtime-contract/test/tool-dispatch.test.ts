import { describe, expect, it, vi } from "vitest";
import {
  classifyToolExecutionPlane,
  FencedResourceLockTable,
  HOST_IO_TOOL_NAMES,
  InMemoryToolRequestStore,
  matchesToolNameFilter,
  MCP_TOOL_NAME_PREFIX,
  normalizeToolResourcePath,
  resolveToolExecutionCapability,
  SANDBOX_LOCAL_TOOL_NAMES,
  ToolConcurrencyScheduler,
  ToolRequestDispatcher,
  ToolRequestWorker,
  toolResourcesOverlap,
} from "../src/tool-dispatch";
import type { ToolRequestInput } from "../src/tool-dispatch";
import { openBatchToolCalls } from "../src/worker-continuation";

const at = (seconds: number) => new Date(1_800_000_000_000 + seconds * 1_000).toISOString();

function request(overrides: Partial<ToolRequestInput> = {}): ToolRequestInput {
  return {
    id: overrides.id ?? "r1",
    idempotencyKey: overrides.idempotencyKey ?? overrides.id ?? "r1-key",
    workspaceId: overrides.workspaceId ?? "w1",
    sessionId: overrides.sessionId ?? "s1",
    ...(overrides.sessionThreadId !== undefined ? { sessionThreadId: overrides.sessionThreadId } : {}),
    toolUseId: overrides.toolUseId ?? overrides.id ?? "tool-1",
    toolName: overrides.toolName ?? "read",
    args: overrides.args ?? { path: "/tmp/a" },
    concurrency: overrides.concurrency ?? "parallel_safe",
    resourceKey: overrides.resourceKey,
    createdAt: overrides.createdAt ?? at(0),
    availableAt: overrides.availableAt,
  };
}

describe("tool request lifecycle contract", () => {
  it("backs off after a poll failure, recovers and can stop during backoff", async () => {
    vi.useFakeTimers();
    const store = new InMemoryToolRequestStore();
    const poll = vi.spyOn(store, "poll").mockRejectedValueOnce(new Error("queue unavailable"));
    const controller = new AbortController();
    const worker = new ToolRequestWorker({
      store, workerId: "worker", leaseTtlMs: 1_000, pollIntervalMs: 50, maxPollIntervalMs: 200, now: () => at(10),
      execute: async () => ({ status: "succeeded", isError: false }),
    });
    const running = worker.run(controller.signal);
    try {
      await vi.advanceTimersByTimeAsync(0);
      await store.enqueue(request());
      worker.wake();
      await vi.advanceTimersByTimeAsync(49);
      expect(poll).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(worker.getMetrics().completedTotal).toBe(1);
      poll.mockClear().mockRejectedValue(new Error("queue unavailable again"));
      worker.wake();
      await vi.advanceTimersByTimeAsync(200);
      expect(poll).toHaveBeenCalledTimes(3); // 0, 50, 150
    } finally {
      controller.abort();
      await running.finally(() => vi.useRealTimers());
    }
  });

  it("releases the execution slot while an older receipt is pending and preserves thread order", async () => {
    const store = new InMemoryToolRequestStore();
    const seen: string[] = [];
    let resume!: () => void;
    const blocked = new Promise<void>(resolve => { resume = resolve; });
    const controller = new AbortController();
    const worker = new ToolRequestWorker({
      store, workerId: "worker", leaseTtlMs: 1_000, pollLimit: 1, pollIntervalMs: 5, now: () => at(10),
      execute: async () => ({ status: "succeeded", isError: false }),
      onCompleted: async ({ id }) => {
        seen.push(id);
        if (id === "first") await blocked;
      },
    });
    await store.enqueue(request({ id: "first" }));
    const running = worker.run(controller.signal);
    try {
      await vi.waitFor(() => expect(seen).toEqual(["first"]));
      await store.enqueue(request({ id: "next", createdAt: at(1) }));
      await store.enqueue(request({ id: "other", sessionThreadId: "other", createdAt: at(2) }));
      worker.wake();
      await vi.waitFor(() => expect(seen).toEqual(["first", "other"]));
      expect(worker.getMetrics().completedTotal).toBe(3);
      resume();
      await vi.waitFor(() => expect(seen).toEqual(["first", "other", "next"]));
    } finally {
      resume();
      controller.abort();
      await running;
    }
  });

  it("retries a rejected acknowledgement before publishing the next receipt in that thread", async () => {
    const store = new InMemoryToolRequestStore();
    vi.spyOn(store, "markPublished").mockResolvedValueOnce(false);
    const seen: string[] = [];
    const controller = new AbortController();
    const worker = new ToolRequestWorker({
      store, workerId: "worker", leaseTtlMs: 1_000, pollIntervalMs: 5, maxPollIntervalMs: 50,
      execute: async () => ({ status: "succeeded", isError: false }),
      onCompleted: ({ id }) => { seen.push(id); },
    });
    await store.enqueue(request({ id: "one", createdAt: new Date(0).toISOString() }));
    await store.enqueue(request({ id: "two", createdAt: new Date(1).toISOString() }));
    const running = worker.run(controller.signal);
    try {
      await vi.waitFor(() => expect(worker.getMetrics().completedTotal).toBe(2));
      await vi.waitFor(async () => expect(await store.listPublishable()).toEqual([]), { timeout: 3_000 });
      expect(seen).toEqual(["one", "one", "two"]);
    } finally {
      controller.abort();
      await running;
    }
  });

  it("observes a failed lease task and keeps polling even if error reporting throws", async () => {
    const store = new InMemoryToolRequestStore();
    const failure = new Error("completion unavailable");
    vi.spyOn(store, "complete").mockRejectedValueOnce(failure);
    const onError = vi.fn(() => { throw new Error("observer unavailable"); });
    const controller = new AbortController();
    const worker = new ToolRequestWorker({
      store, workerId: "worker", leaseTtlMs: 30_000, pollIntervalMs: 5, now: () => at(10), onError,
      execute: async () => ({ status: "succeeded", isError: false }),
    });
    await store.enqueue(request({ id: "first" }));
    const running = worker.run(controller.signal);
    try {
      await vi.waitFor(() => expect(onError).toHaveBeenCalledWith(failure));
      await store.enqueue(request({ id: "second", sessionId: "s2" }));
      worker.wake();
      await vi.waitFor(() => expect(worker.getMetrics().completedTotal).toBe(1));
      expect((await store.find({ requestId: "second" }))?.state).toBe("completed");
    } finally {
      controller.abort();
      await running;
    }
  });

  it("deduplicates enqueue and rejects an idempotency conflict", async () => {
    const store = new InMemoryToolRequestStore();
    const first = await store.enqueue(request());
    expect(first.type).toBe("enqueued");
    expect((await store.enqueue(request())).type).toBe("replayed");
    expect((await store.enqueue(request({ args: { path: "/tmp/other" } }))).type).toBe("conflict");
  });

  it("claims parallel-safe work together while serial work waits", async () => {
    const store = new InMemoryToolRequestStore();
    await store.enqueue(request({ id: "parallel-1", idempotencyKey: "parallel-1", resourceKey: "session-files" }));
    await store.enqueue(request({ id: "parallel-2", idempotencyKey: "parallel-2", resourceKey: "session-files", createdAt: at(1) }));
    await store.enqueue(request({
      id: "serial", idempotencyKey: "serial", toolName: "write", concurrency: "resource_serial",
      resourceKey: "session-files", createdAt: at(2),
    }));
    const claimed = await store.poll({ workerId: "worker-a", now: at(3), leaseTtlMs: 30_000, limit: 3 });
    expect(claimed.type).toBe("claimed");
    if (claimed.type !== "claimed") return;
    expect(claimed.leases.map((lease) => lease.request.id)).toEqual(["parallel-1", "parallel-2"]);
    const blocked = await store.poll({ workerId: "worker-b", now: at(4), leaseTtlMs: 30_000, limit: 1 });
    expect(blocked.type).toBe("empty");
    await store.complete({
      fence: claimed.leases[0]!.fence,
      result: { status: "succeeded", isError: false, content: "ok", completedAt: at(5) },
    });
    await store.complete({
      fence: claimed.leases[1]!.fence,
      result: { status: "succeeded", isError: false, content: "ok", completedAt: at(5) },
    });
    const serial = await store.poll({ workerId: "worker-b", now: at(6), leaseTtlMs: 30_000, limit: 1 });
    expect(serial.type).toBe("claimed");
  });

  it("reclaims an expired lease and fences stale completion", async () => {
    const store = new InMemoryToolRequestStore();
    await store.enqueue(request({ id: "r-expire", idempotencyKey: "r-expire" }));
    const first = await store.poll({ workerId: "worker-a", now: at(0), leaseTtlMs: 1_000 });
    expect(first.type).toBe("claimed");
    if (first.type !== "claimed") return;
    const second = await store.poll({ workerId: "worker-b", now: at(2), leaseTtlMs: 1_000 });
    expect(second.type).toBe("claimed");
    if (second.type !== "claimed") return;
    expect((await store.complete({
      fence: first.leases[0]!.fence,
      result: { status: "succeeded", isError: false, completedAt: at(3) },
    })).type).toBe("lost");
    const completed = await store.complete({
      fence: second.leases[0]!.fence,
      result: { status: "succeeded", isError: false, content: "done", completedAt: at(2.5) },
    });
    expect(completed.type).toBe("completed");
    expect((await store.complete({
      fence: second.leases[0]!.fence,
      result: { status: "succeeded", isError: false, content: "done", completedAt: at(2.5) },
    })).type).toBe("replayed");
  });

  it("renews a live lease and rejects a stale generation", async () => {
    const store = new InMemoryToolRequestStore();
    await store.enqueue(request({ id: "r-heartbeat", idempotencyKey: "r-heartbeat" }));
    const claimed = await store.poll({ workerId: "worker-a", now: at(0), leaseTtlMs: 1_000 });
    expect(claimed.type).toBe("claimed");
    if (claimed.type !== "claimed") return;
    const renewed = await store.renew({ fence: claimed.leases[0]!.fence, renewedAt: at(0.5), leaseTtlMs: 2_000 });
    expect(renewed.type).toBe("renewed");
    if (renewed.type !== "renewed") return;
    expect((await store.complete({
      fence: claimed.leases[0]!.fence,
      result: { status: "succeeded", isError: false, completedAt: at(1) },
    })).type).toBe("lost");
    expect((await store.complete({
      fence: renewed.fence,
      result: { status: "succeeded", isError: false, completedAt: at(1) },
    })).type).toBe("completed");
  });

  it("polls, heartbeats, completes, and publishes worker results", async () => {
    const store = new InMemoryToolRequestStore();
    await store.enqueue(request({ id: "p1", idempotencyKey: "p1", resourceKey: "files" }));
    await store.enqueue(request({ id: "p2", idempotencyKey: "p2", resourceKey: "files", createdAt: at(1) }));
    await store.enqueue(request({
      id: "s1", idempotencyKey: "s1", toolName: "write", concurrency: "resource_serial",
      resourceKey: "files", createdAt: at(2),
    }));
    const active = new Map<string, number>();
    const peak = new Map<string, number>();
    const completed: string[] = [];
    const controller = new AbortController();
    const worker = new ToolRequestWorker({
      store,
      workerId: "worker-a",
      leaseTtlMs: 1_000,
      pollIntervalMs: 1,
      now: () => at(10),
      execute: async (item) => {
        const count = (active.get(item.toolName) ?? 0) + 1;
        active.set(item.toolName, count);
        peak.set(item.toolName, Math.max(peak.get(item.toolName) ?? 0, count));
        await new Promise((resolve) => setTimeout(resolve, 5));
        active.set(item.toolName, count - 1);
        return { status: "succeeded", isError: false, content: item.id };
      },
      onCompleted: (item) => {
        completed.push(item.id);
        if (completed.length === 3) controller.abort();
      },
    });
    await worker.run(controller.signal);
    expect(completed.sort()).toEqual(["p1", "p2", "s1"]);
    expect(peak.get("read")).toBe(2);
    expect(peak.get("write")).toBe(1);
  });

  it("connects a dispatcher wait to a polling worker result", async () => {
    const store = new InMemoryToolRequestStore();
    const workerController = new AbortController();
    const worker = new ToolRequestWorker({
      store,
      workerId: "worker-dispatch",
      leaseTtlMs: 1_000,
      pollIntervalMs: 1,
      execute: async (item) => ({ status: "succeeded", isError: false, content: `done:${item.toolName}` }),
      onCompleted: () => workerController.abort(),
    });
    const workerRun = worker.run(workerController.signal);
    const dispatcher = new ToolRequestDispatcher({
      store,
      workspaceId: "w1",
      sessionId: "s1",
      pollIntervalMs: 1,
    });
    await expect(dispatcher.dispatch({
      toolCallId: "call-1",
      toolName: "read",
      args: { path: "/tmp/a" },
      concurrency: "parallel_safe",
    }, new AbortController().signal)).resolves.toEqual({
      status: "succeeded",
      isError: false,
      content: "done:read",
    });
    await workerRun;
  });

  it("parks CMA dispatch after durable enqueue", async () => {
    const store = new InMemoryToolRequestStore();
    let woken = false;
    const dispatcher = new ToolRequestDispatcher({
      store,
      workspaceId: "w1",
      sessionId: "s1",
      parkAfterEnqueue: true,
      onEnqueued: () => { woken = true; },
    });
    await expect(dispatcher.dispatch({
      toolCallId: "call-park",
      toolName: "read",
      args: { path: "/tmp/a" },
      concurrency: "parallel_safe",
    }, new AbortController().signal)).resolves.toMatchObject({
      pending: true,
      requestId: "s1:tool:call-park",
    });
    expect(woken).toBe(true);
    expect((await store.find({ requestId: "s1:tool:call-park" }))?.state).toBe("queued");
  });

  it("normalizes resource paths and fails closed to exclusive for undeclared or unsafe capabilities", () => {
    expect(normalizeToolResourcePath("src/./a/../b.ts", "file", "/workspace")).toBe("file:/workspace/src/b.ts");
    expect(normalizeToolResourcePath("/app//nested/", "dir")).toBe("dir:/app/nested");
    expect(normalizeToolResourcePath("   ", "file")).toBeUndefined();
    expect(toolResourcesOverlap("dir:/workspace", "file:/workspace/src/a.ts")).toBe(true);
    expect(toolResourcesOverlap("dir:/workspace/a", "file:/workspace/ab/c.ts")).toBe(false);
    expect(toolResourcesOverlap("file:/workspace/a.ts", "file:/workspace/b.ts")).toBe(false);

    expect(resolveToolExecutionCapability(undefined, { file_path: "/a" })).toEqual({
      concurrency: "exclusive",
      sideEffects: true,
    });
    expect(resolveToolExecutionCapability({ concurrency: "parallel_safe", sideEffects: true }, {})).toEqual({
      concurrency: "exclusive",
      sideEffects: true,
    });
    expect(resolveToolExecutionCapability({
      concurrency: "resource_serial",
      sideEffects: true,
      resourceKey: () => undefined,
    }, {})).toEqual({
      concurrency: "exclusive",
      sideEffects: true,
    });
    expect(resolveToolExecutionCapability({
      concurrency: "resource_serial",
      sideEffects: true,
      resourceKey: (args) => normalizeToolResourcePath((args as { file_path?: string }).file_path, "file"),
    }, { file_path: "sub/../file.txt" })).toEqual({
      concurrency: "resource_serial",
      sideEffects: true,
      resourceKey: "file:/workspace/file.txt",
    });
  });

  it("enforces admission-order barriers so later reads cannot jump ahead of queued writes or exclusive calls", async () => {
    const store = new InMemoryToolRequestStore();
    await store.enqueue(request({ id: "r1", idempotencyKey: "r1", toolName: "read", concurrency: "parallel_safe", resourceKey: "file:/workspace/a.txt", createdAt: at(0) }));
    await store.enqueue(request({ id: "w1", idempotencyKey: "w1", toolName: "write", concurrency: "resource_serial", resourceKey: "file:/workspace/a.txt", createdAt: at(1) }));
    await store.enqueue(request({ id: "r2", idempotencyKey: "r2", toolName: "read", concurrency: "parallel_safe", resourceKey: "file:/workspace/a.txt", createdAt: at(2) }));
    await store.enqueue(request({ id: "w2", idempotencyKey: "w2", toolName: "write", concurrency: "resource_serial", resourceKey: "file:/workspace/b.txt", createdAt: at(3) }));

    // r1 and w2 touch disjoint files so they run together; w1 waits for r1; r2 MUST NOT jump over queued w1.
    const first = await store.poll({ workerId: "worker-a", now: at(4), leaseTtlMs: 30_000, limit: 8 });
    expect(first.type).toBe("claimed");
    if (first.type !== "claimed") return;
    expect(first.leases.map((lease) => lease.request.id)).toEqual(["r1", "w2"]);

    // Even a second worker poll cannot jump r2 ahead of queued w1.
    expect((await store.poll({ workerId: "worker-b", now: at(5), leaseTtlMs: 30_000, limit: 8 })).type).toBe("empty");

    // Complete r1 -> now w1 is claimable, while r2 still waits behind active w1.
    await store.complete({ fence: first.leases[0]!.fence, result: { status: "succeeded", isError: false, content: "v1", completedAt: at(6) } });
    const second = await store.poll({ workerId: "worker-a", now: at(7), leaseTtlMs: 30_000, limit: 8 });
    expect(second.type).toBe("claimed");
    if (second.type !== "claimed") return;
    expect(second.leases.map((lease) => lease.request.id)).toEqual(["w1"]);

    // Complete w1 -> now r2 is claimable.
    await store.complete({ fence: second.leases[0]!.fence, result: { status: "succeeded", isError: false, content: "wrote", completedAt: at(8) } });
    const third = await store.poll({ workerId: "worker-a", now: at(9), leaseTtlMs: 30_000, limit: 8 });
    expect(third.type).toBe("claimed");
    if (third.type !== "claimed") return;
    expect(third.leases.map((lease) => lease.request.id)).toEqual(["r2"]);
  });

  it("enforces per-session concurrency caps while allowing parallel sessions", async () => {
    const store = new InMemoryToolRequestStore();
    await store.enqueue(request({ id: "s1-1", idempotencyKey: "s1-1", sessionId: "s1", createdAt: at(0) }));
    await store.enqueue(request({ id: "s1-2", idempotencyKey: "s1-2", sessionId: "s1", createdAt: at(1) }));
    await store.enqueue(request({ id: "s1-3", idempotencyKey: "s1-3", sessionId: "s1", createdAt: at(2) }));
    await store.enqueue(request({ id: "s2-1", idempotencyKey: "s2-1", sessionId: "s2", createdAt: at(3) }));

    const claimed = await store.poll({ workerId: "w", now: at(4), leaseTtlMs: 30_000, limit: 8, maxSessionConcurrency: 2 });
    expect(claimed.type).toBe("claimed");
    if (claimed.type !== "claimed") return;
    expect(claimed.leases.map((lease) => lease.request.id)).toEqual(["s1-1", "s1-2", "s2-1"]);
  });

  it("settles expired side-effecting leases as dispatched_unknown instead of blindly re-executing, and rejects stale completion even after settlement", async () => {
    const store = new InMemoryToolRequestStore();
    await store.enqueue(request({ id: "mut-1", idempotencyKey: "mut-1", toolName: "bash", concurrency: "exclusive" }));
    const first = await store.poll({ workerId: "worker-a", now: at(0), leaseTtlMs: 1_000 });
    expect(first.type).toBe("claimed");
    if (first.type !== "claimed") return;

    const reclaimed = await store.reclaimExpired({ now: at(2) });
    expect(reclaimed.requeued).toEqual([]);
    expect(reclaimed.unknownOutcome).toHaveLength(1);
    expect(reclaimed.unknownOutcome[0]?.result).toMatchObject({
      status: "failed",
      isError: true,
      outcome: "dispatched_unknown",
    });
    // Another worker cannot reclaim the mutating call.
    expect((await store.poll({ workerId: "worker-b", now: at(3), leaseTtlMs: 1_000 })).type).toBe("empty");
    // Late stale worker completion is rejected as lost, never replayed.
    expect((await store.complete({
      fence: first.leases[0]!.fence,
      result: { status: "succeeded", isError: false, content: "late", completedAt: at(3) },
    })).type).toBe("lost");
  });

  it("marks parallel_safe requests exhausted after maxAttempts lease expiries", async () => {
    const store = new InMemoryToolRequestStore();
    await store.enqueue(request({ id: "read-retry", idempotencyKey: "read-retry", concurrency: "parallel_safe" }));
    const a1 = await store.poll({ workerId: "w1", now: at(0), leaseTtlMs: 1_000, maxAttempts: 2 });
    expect(a1.type).toBe("claimed");
    const a2 = await store.poll({ workerId: "w2", now: at(2), leaseTtlMs: 1_000, maxAttempts: 2 });
    expect(a2.type).toBe("claimed");
    if (a1.type !== "claimed" || a2.type !== "claimed") return;
    expect(a2.leases[0]!.request.attemptCount).toBe(2);

    // Third expiry exhausts the request instead of looping forever.
    const exhausted = await store.reclaimExpired({ now: at(4), maxAttempts: 2 });
    expect(exhausted.exhausted).toHaveLength(1);
    expect(exhausted.exhausted[0]?.result).toMatchObject({ status: "failed", isError: true, exhausted: true });
    expect((await store.poll({ workerId: "w3", now: at(5), leaseTtlMs: 1_000, maxAttempts: 2 })).type).toBe("empty");
    // Stale generation-1 fence is rejected as lost after generation-2/exhaustion.
    expect((await store.complete({
      fence: a1.leases[0]!.fence,
      result: { status: "succeeded", isError: false, content: "stale", completedAt: at(5) },
    })).type).toBe("lost");
  });

  it("publishes parallel batch results strictly in admission order regardless of completion order", async () => {
    const store = new InMemoryToolRequestStore();
    const dispatcher = new ToolRequestDispatcher({
      store,
      workspaceId: "w1",
      sessionId: "s1",
      parkAfterEnqueue: true,
      now: () => at(0),
    });
    await dispatcher.dispatch({ toolCallId: "first-slow", toolName: "read", args: { file_path: "/a" }, concurrency: "parallel_safe", resourceKey: "file:/a" }, new AbortController().signal);
    await dispatcher.dispatch({ toolCallId: "second-fast", toolName: "read", args: { file_path: "/b" }, concurrency: "parallel_safe", resourceKey: "file:/b" }, new AbortController().signal);

    const published: string[] = [];
    const worker = new ToolRequestWorker({
      store,
      workerId: "worker-order",
      leaseTtlMs: 10_000,
      pollLimit: 4,
      now: () => at(10),
      execute: async (item) => {
        await new Promise((resolve) => setTimeout(resolve, item.toolUseId === "first-slow" ? 25 : 2));
        return { status: "succeeded", isError: false, content: item.toolUseId };
      },
      onCompleted: (item) => { published.push(item.toolUseId); },
    });
    await worker.runOnce(new AbortController().signal);
    expect(published).toEqual(["first-slow", "second-fast"]);
    const metrics = worker.getMetrics();
    expect(metrics.claimedTotal).toBe(2);
    expect(metrics.completedTotal).toBe(2);
    expect(metrics.peakConcurrency).toBe(2);
  });

  it("releases fenced local resource locks immediately on lease loss and reports lock timeouts", async () => {
    const locks = new FencedResourceLockTable();
    const req = { workspaceId: "w1", sessionId: "s1", concurrency: "resource_serial" as const, resourceKey: "file:/workspace/a.ts" };
    const first = await locks.acquire({
      request: req,
      fence: { attemptId: "att-1", generation: 1 },
      timeoutMs: 500,
      signal: new AbortController().signal,
    });
    await expect(locks.acquire({
      request: req,
      fence: { attemptId: "att-2", generation: 2 },
      timeoutMs: 15,
      signal: new AbortController().signal,
    })).rejects.toThrow(/Timed out waiting/);

    // Releasing stale fence immediately unblocks the next generation.
    const pending = locks.acquire({
      request: req,
      fence: { attemptId: "att-3", generation: 3 },
      timeoutMs: 500,
      signal: new AbortController().signal,
    });
    locks.releaseFence(first.attemptId, first.generation);
    const acquired = await pending;
    expect(acquired.generation).toBe(3);
    acquired.release();
    expect(locks.activeCount).toBe(0);
  });

  it("cancels queued and claimed session requests and reconstructs open batch calls from canonical history", async () => {
    const store = new InMemoryToolRequestStore();
    await store.enqueue(request({ id: "c1", idempotencyKey: "c1", toolUseId: "tu-1", createdAt: at(0) }));
    await store.enqueue(request({ id: "c2", idempotencyKey: "c2", toolUseId: "tu-2", createdAt: at(1) }));
    const claimed = await store.poll({ workerId: "w", now: at(2), leaseTtlMs: 30_000, limit: 1 });
    expect(claimed.type).toBe("claimed");
    if (claimed.type !== "claimed") return;
    const cancelled = await store.cancelSession({ workspaceId: "w1", sessionId: "s1", cancelledAt: at(3) });
    expect(cancelled).toHaveLength(2);
    expect((await store.complete({
      fence: claimed.leases[0]!.fence,
      result: { status: "succeeded", isError: false, content: "late", completedAt: at(4) },
    })).type).toBe("lost");

    expect(openBatchToolCalls([
      { type: "agent.tool_use", id: "tu-run", name: "read" },
      { type: "agent.tool_use", id: "tu-ask", name: "bash", evaluated_permission: "ask" },
      { type: "agent.custom_tool_use", id: "tu-custom", name: "approve" },
    ])).toEqual({
      workerIds: ["tu-run"],
      clientIds: ["tu-ask", "tu-custom"],
      turnCustomIds: ["tu-custom"],
    });

    // Once tu-ask is approved, it becomes an open worker call until user.tool_result arrives.
    expect(openBatchToolCalls([
      { type: "agent.tool_use", id: "tu-ask", name: "bash", evaluated_permission: "ask" },
      { type: "user.tool_confirmation", tool_use_id: "tu-ask", result: "allow" },
    ])).toEqual({
      workerIds: ["tu-ask"],
      clientIds: [],
      turnCustomIds: [],
    });
  });

  it("serializes heartbeat renewal with completion so an in-flight renew never causes stale_result_rejected", async () => {
    const inner = new InMemoryToolRequestStore();
    let renewStarted!: () => void;
    const renewEntered = new Promise<void>((resolve) => { renewStarted = resolve; });
    let releaseRenew!: () => void;
    const renewGate = new Promise<void>((resolve) => { releaseRenew = resolve; });
    let renewCalls = 0;

    const slowRenewStore: typeof inner = Object.assign(Object.create(Object.getPrototypeOf(inner)), inner, {
      renew: async (input: Parameters<InMemoryToolRequestStore["renew"]>[0]) => {
        renewCalls += 1;
        if (renewCalls === 1) {
          renewStarted();
          await renewGate;
        }
        return inner.renew(input);
      },
    });
    await inner.enqueue(request({
      id: "hb-race-1",
      idempotencyKey: "hb-race-1",
      toolUseId: "tu-hb-1",
      concurrency: "exclusive",
      createdAt: new Date().toISOString(),
    }));

    const published: string[] = [];
    const worker = new ToolRequestWorker({
      store: slowRenewStore,
      workerId: "w-hb",
      leaseTtlMs: 30, // heartbeat fires at ~10ms
      pollLimit: 1,
      execute: async () => {
        // Wait until renewal #1 is in flight, then finish execution BEFORE renew #1 commits.
        await renewEntered;
        setTimeout(() => releaseRenew(), 25);
        return { status: "succeeded", isError: false, content: "ok-after-renew" };
      },
      onCompleted: async (req) => {
        published.push(String(req.result?.content));
      },
    });

    await worker.runOnce(new AbortController().signal);
    expect(renewCalls).toBe(1);
    expect(published).toEqual(["ok-after-renew"]);
    const metrics = worker.getMetrics();
    expect(metrics.completedTotal).toBe(1);
    expect(metrics.staleResultRejections).toBe(0);
    expect(metrics.unknownOutcomes).toBe(0);
    const saved = await inner.find({ requestId: "hb-race-1" });
    expect(saved?.state).toBe("completed");
    expect(saved?.result?.content).toBe("ok-after-renew");
  });

  it("partitions listPublishable by sessionThreadId so child subagent work does not block primary publication", async () => {
    const store = new InMemoryToolRequestStore();
    await store.enqueue(request({
      id: "child-slow",
      idempotencyKey: "child-slow",
      sessionThreadId: "sthr_child_1",
      toolUseId: "tu-child",
      createdAt: at(0),
    }));
    await store.enqueue(request({
      id: "primary-fast",
      idempotencyKey: "primary-fast",
      sessionThreadId: "sthr_primary",
      toolUseId: "tu-primary",
      createdAt: at(1),
    }));
    const claimed = await store.poll({ workerId: "w1", now: at(2), leaseTtlMs: 30_000, limit: 4 });
    expect(claimed.type).toBe("claimed");
    if (claimed.type !== "claimed") return;
    const primaryLease = claimed.leases.find((l) => l.request.id === "primary-fast")!;
    await store.complete({
      fence: primaryLease.fence,
      result: { status: "succeeded", isError: false, content: "primary-done", completedAt: at(3) },
    });
    const publishable = await store.listPublishable({ workspaceId: "w1", sessionId: "s1" });
    expect(publishable.map((r) => r.id)).toEqual(["primary-fast"]);
  });

  it("supports CC-style per-call resolveCall with strict fail-closed validation", () => {
    const cap = {
      concurrency: "exclusive" as const,
      sideEffects: true,
      resolveCall: (args: unknown) => {
        const mode = (args as { mode?: string } | null)?.mode;
        if (mode === "read") return { concurrency: "parallel_safe" as const, sideEffects: false, resourceKey: "dir:/" };
        if (mode === "bad-parallel") return { concurrency: "parallel_safe" as const, sideEffects: true };
        if (mode === "bad-serial") return { concurrency: "resource_serial" as const, sideEffects: true };
        if (mode === "throw") throw new Error("parser crash");
        return undefined;
      },
    };
    expect(resolveToolExecutionCapability(cap, { mode: "read" })).toEqual({
      concurrency: "parallel_safe",
      sideEffects: false,
      resourceKey: "dir:/",
    });
    expect(resolveToolExecutionCapability(cap, { mode: "bad-parallel" })).toEqual({
      concurrency: "exclusive",
      sideEffects: true,
    });
    expect(resolveToolExecutionCapability(cap, { mode: "bad-serial" })).toEqual({
      concurrency: "exclusive",
      sideEffects: true,
    });
    expect(resolveToolExecutionCapability(cap, { mode: "throw" })).toEqual({
      concurrency: "exclusive",
      sideEffects: true,
    });
    expect(resolveToolExecutionCapability(cap, { mode: "fallback" })).toEqual({
      concurrency: "exclusive",
      sideEffects: true,
    });
  });

  it("partitions parallel batches, enforces FIFO exclusive/resource barriers, and caps concurrency", async () => {
    const scheduler = new ToolConcurrencyScheduler({ maxConcurrency: 2 });
    const events: string[] = [];
    let active = 0;
    let peak = 0;
    const runOp = (label: string, ms: number) => async () => {
      active += 1;
      peak = Math.max(peak, active);
      events.push(`start:${label}`);
      await new Promise((r) => setTimeout(r, ms));
      events.push(`end:${label}`);
      active -= 1;
      return label;
    };

    // 3 parallel_safe calls capped at maxConcurrency=2, then exclusive barrier, then 2 parallel_safe calls
    const results = await Promise.all([
      scheduler.run({ concurrency: "parallel_safe" }, runOp("r1", 20)),
      scheduler.run({ concurrency: "parallel_safe" }, runOp("r2", 20)),
      scheduler.run({ concurrency: "parallel_safe" }, runOp("r3", 10)),
      scheduler.run({ concurrency: "exclusive" }, runOp("ex", 15)),
      scheduler.run({ concurrency: "parallel_safe" }, runOp("r4", 15)),
      scheduler.run({ concurrency: "parallel_safe" }, runOp("r5", 15)),
    ]);
    expect(results).toEqual(["r1", "r2", "r3", "ex", "r4", "r5"]);
    expect(peak).toBe(2);
    const exStart = events.indexOf("start:ex");
    const exEnd = events.indexOf("end:ex");
    expect(exStart).toBeGreaterThan(events.indexOf("end:r1"));
    expect(exStart).toBeGreaterThan(events.indexOf("end:r2"));
    expect(exStart).toBeGreaterThan(events.indexOf("end:r3"));
    expect(events.indexOf("start:r4")).toBeGreaterThan(exEnd);
    expect(events.indexOf("start:r5")).toBeGreaterThan(exEnd);

    // Disjoint resource_serial writes run concurrently, while overlapping dir:/ read waits behind file write.
    const resEvents: string[] = [];
    let resActive = 0;
    let resPeak = 0;
    const runRes = (label: string, ms: number) => async () => {
      resActive += 1;
      resPeak = Math.max(resPeak, resActive);
      resEvents.push(`start:${label}`);
      await new Promise((r) => setTimeout(r, ms));
      resEvents.push(`end:${label}`);
      resActive -= 1;
    };
    await Promise.all([
      scheduler.run({ concurrency: "resource_serial", resourceKey: "file:/workspace/a.ts" }, runRes("wa", 25)),
      scheduler.run({ concurrency: "resource_serial", resourceKey: "file:/workspace/b.ts" }, runRes("wb", 25)),
      scheduler.run({ concurrency: "parallel_safe", resourceKey: "dir:/" }, runRes("scan", 10)),
    ]);
    expect(resPeak).toBe(2);
    expect(resEvents.indexOf("start:scan")).toBeGreaterThan(resEvents.indexOf("end:wa"));
    expect(resEvents.indexOf("start:scan")).toBeGreaterThan(resEvents.indexOf("end:wb"));
  });

  it("keeps parallel calls immediately claimable under a frozen workerd clock while preserving monotonic admission order", async () => {
    const store = new InMemoryToolRequestStore();
    const frozenNow = "2026-01-01T00:00:00.000Z";
    const dispatcher = new ToolRequestDispatcher({
      store,
      workspaceId: "ws_1",
      sessionId: "ses_1",
      now: () => frozenNow,
      parkAfterEnqueue: true,
    });
    const signal = new AbortController().signal;

    await Promise.all([
      dispatcher.dispatch({ toolCallId: "t1", toolName: "bash", args: { command: "git status" }, concurrency: "parallel_safe", resourceKey: "dir:/" }, signal),
      dispatcher.dispatch({ toolCallId: "t2", toolName: "bash", args: { command: "ls -la" }, concurrency: "parallel_safe", resourceKey: "dir:/" }, signal),
      dispatcher.dispatch({ toolCallId: "t3", toolName: "bash", args: { command: "npm test" }, concurrency: "exclusive" }, signal),
    ]);

    const polled = await store.poll({
      workerId: "w1",
      now: frozenNow,
      leaseTtlMs: 30_000,
      limit: 4,
      maxSessionConcurrency: 4,
    });
    expect(polled.type).toBe("claimed");
    if (polled.type !== "claimed") return;
    // Both parallel_safe calls must be claimable immediately at frozenNow even though
    // `createdAt` bumped monotonically (`+0ms`, `+1ms`, `+2ms`) for admission ordering.
    expect(polled.leases.map((l) => l.request.toolUseId)).toEqual(["t1", "t2"]);
    expect(polled.leases[0]!.request.createdAt).toBe("2026-01-01T00:00:00.000Z");
    expect(polled.leases[1]!.request.createdAt).toBe("2026-01-01T00:00:00.001Z");
    expect(polled.leases[0]!.request.availableAt).toBe(frozenNow);
    expect(polled.leases[1]!.request.availableAt).toBe(frozenNow);
  });

  it("classifies execution planes and filters multi-plane polls with cross-plane barriers", async () => {
    expect(classifyToolExecutionPlane("bash")).toBe("sandbox_local");
    expect(classifyToolExecutionPlane("read")).toBe("sandbox_local");
    expect(classifyToolExecutionPlane("web_search")).toBe("host_io");
    expect(classifyToolExecutionPlane("web_fetch")).toBe("host_io");
    expect(classifyToolExecutionPlane("codemode")).toBe("host_io");
    expect(classifyToolExecutionPlane("mcp_invoke")).toBe("host_io");
    expect(classifyToolExecutionPlane("mcp__github__get_issue")).toBe("host_io");
    expect(classifyToolExecutionPlane("schedule")).toBe("session_local");
    expect(classifyToolExecutionPlane("browser_navigate")).toBe("session_local");

    expect(matchesToolNameFilter("mcpXXtest", { toolNamePrefixes: [MCP_TOOL_NAME_PREFIX] })).toBe(false);
    expect(matchesToolNameFilter("mcp__github__issue", { toolNames: HOST_IO_TOOL_NAMES, toolNamePrefixes: [MCP_TOOL_NAME_PREFIX] })).toBe(true);
    expect(matchesToolNameFilter("bash", { toolNames: [] })).toBe(false);

    const store = new InMemoryToolRequestStore();
    await store.enqueue(request({ id: "bash-1", idempotencyKey: "bash-1", toolName: "bash", concurrency: "exclusive", createdAt: at(0) }));
    await store.enqueue(request({ id: "web-1", idempotencyKey: "web-1", toolName: "web_search", concurrency: "parallel_safe", createdAt: at(1) }));
    // Host worker cannot bypass earlier exclusive bash request.
    await expect(store.poll({
      workerId: "host", now: at(2), leaseTtlMs: 30_000, limit: 4,
      toolNames: HOST_IO_TOOL_NAMES, toolNamePrefixes: [MCP_TOOL_NAME_PREFIX],
    })).resolves.toEqual({ type: "empty" });
    const sbx = await store.poll({
      workerId: "sbx", now: at(2), leaseTtlMs: 30_000, limit: 4, toolNames: SANDBOX_LOCAL_TOOL_NAMES,
    });
    expect(sbx.type === "claimed" ? sbx.leases.map((l) => l.request.id) : []).toEqual(["bash-1"]);
    if (sbx.type !== "claimed") return;
    await store.complete({ fence: sbx.leases[0]!.fence, result: { status: "succeeded", isError: false, content: "ok", completedAt: at(3) } });
    const host = await store.poll({
      workerId: "host", now: at(4), leaseTtlMs: 30_000, limit: 4,
      toolNames: HOST_IO_TOOL_NAMES, toolNamePrefixes: [MCP_TOOL_NAME_PREFIX],
    });
    expect(host.type === "claimed" ? host.leases.map((l) => l.request.id) : []).toEqual(["web-1"]);
  });

  it("INV-S7/INV-L4: rejects mismatched id on existing idempotencyKey and keeps listPublishable thread order consistent with SQL", async () => {
    const store = new InMemoryToolRequestStore();
    await store.enqueue(request({ id: "r1", idempotencyKey: "k1", createdAt: at(0) }));
    const mismatch = await store.enqueue(request({ id: "r1-other", idempotencyKey: "k1", createdAt: at(0) }));
    expect(mismatch.type).toBe("conflict");
    expect(mismatch.request.id).toBe("r1");

    const pubStore = new InMemoryToolRequestStore();
    await pubStore.enqueue(request({ id: "a1", idempotencyKey: "ka1", sessionThreadId: "sthr_alpha", createdAt: at(0) }));
    await pubStore.enqueue(request({ id: "b1", idempotencyKey: "kb1", sessionThreadId: "sthr_beta", createdAt: at(1) }));
    await pubStore.enqueue(request({ id: "a2", idempotencyKey: "ka2", sessionThreadId: "sthr_alpha", createdAt: at(2) }));

    const claimed = await pubStore.poll({ workerId: "w", now: at(3), leaseTtlMs: 30_000, limit: 4 });
    expect(claimed.type).toBe("claimed");
    if (claimed.type !== "claimed") return;
    for (const lease of claimed.leases) {
      await pubStore.complete({
        fence: lease.fence,
        result: { status: "succeeded", isError: false, content: lease.request.id, completedAt: at(4) },
      });
    }
    // Publishing a1 leaves [b1, a2] ordered by remaining earliest request (at(1) before at(2)), matching SQL.
    expect(await pubStore.markPublished({ requestId: "a1", publishedAt: at(5) })).toBe(true);
    const remaining = await pubStore.listPublishable({ workspaceId: "w1", sessionId: "s1" });
    expect(remaining.map((r) => r.id)).toEqual(["b1", "a2"]);
  });
});
