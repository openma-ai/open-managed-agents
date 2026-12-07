import { describe, expect, it } from "vitest";
import { SessionSlotRunner, type SlotLeaseFence } from "@open-managed-agents/session-runtime-contract/slot-runner";

interface FakeItem {
  id: string;
}

function makeFence(id: string, ownerId: string, nowMs: number, leaseTtlMs: number, generation = 1): SlotLeaseFence {
  return {
    id,
    ownerId,
    attemptId: `att_${id}_${generation}`,
    generation,
    leaseExpiresAtMs: nowMs + leaseTtlMs,
  };
}

describe("ADR 0018 SessionSlotRunner", () => {
  it("enforces strict maxSlots backpressure and processes all ready items", async () => {
    const queue: FakeItem[] = [{ id: "a" }, { id: "b" }, { id: "c" }, { id: "d" }];
    let inFlight = 0;
    let peakInFlight = 0;
    const processed: string[] = [];

    const runner = new SessionSlotRunner<FakeItem, SlotLeaseFence>({
      ownerId: "runner_1",
      maxSlots: 2,
      pollIntervalMs: 10,
      maxPollIntervalMs: 30,
      leaseTtlMs: 600,
      claim: async ({ ownerId, limit, nowMs, leaseTtlMs }) => {
        const batch = queue.splice(0, limit);
        return batch.map((item) => ({ item, fence: makeFence(item.id, ownerId, nowMs, leaseTtlMs) }));
      },
      renew: async ({ fence, nowMs, leaseTtlMs }) => ({
        type: "renewed",
        fence: { ...fence, leaseExpiresAtMs: nowMs + leaseTtlMs },
      }),
      execute: async ({ item }) => {
        inFlight += 1;
        peakInFlight = Math.max(peakInFlight, inFlight);
        await new Promise((r) => setTimeout(r, 20));
        processed.push(item.id);
        inFlight -= 1;
      },
    });

    runner.start();
    const deadline = Date.now() + 2000;
    while (processed.length < 4 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 10));
    }
    await runner.stop();

    expect(peakInFlight).toBeLessThanOrEqual(2);
    expect(processed.sort()).toEqual(["a", "b", "c", "d"]);
  });

  it("short-circuits backoff immediately when wake() is called", async () => {
    const queue: FakeItem[] = [];
    const processed: string[] = [];

    const runner = new SessionSlotRunner<FakeItem, SlotLeaseFence>({
      ownerId: "runner_wake",
      maxSlots: 1,
      pollIntervalMs: 5000,
      maxPollIntervalMs: 10000,
      leaseTtlMs: 600,
      claim: async ({ ownerId, limit, nowMs, leaseTtlMs }) => {
        const batch = queue.splice(0, limit);
        return batch.map((item) => ({ item, fence: makeFence(item.id, ownerId, nowMs, leaseTtlMs) }));
      },
      renew: async ({ fence, nowMs, leaseTtlMs }) => ({
        type: "renewed",
        fence: { ...fence, leaseExpiresAtMs: nowMs + leaseTtlMs },
      }),
      execute: async ({ item }) => {
        processed.push(item.id);
      },
    });

    runner.start();
    await new Promise((r) => setTimeout(r, 25));
    const t0 = Date.now();
    queue.push({ id: "fast_wake" });
    runner.wake();

    while (processed.length < 1 && Date.now() - t0 < 1000) {
      await new Promise((r) => setTimeout(r, 10));
    }
    const elapsed = Date.now() - t0;
    await runner.stop();

    expect(processed).toEqual(["fast_wake"]);
    expect(elapsed).toBeLessThan(1000);
  });

  it("aborts slot execution immediately if lease renewal returns lost", async () => {
    let renewCount = 0;
    let aborted = false;

    const runner = new SessionSlotRunner<FakeItem, SlotLeaseFence>({
      ownerId: "runner_lease",
      maxSlots: 1,
      pollIntervalMs: 10,
      maxPollIntervalMs: 30,
      leaseTtlMs: 300,
      claim: async ({ ownerId, nowMs, leaseTtlMs }) => [
        { item: { id: "slow" }, fence: makeFence("slow", ownerId, nowMs, leaseTtlMs) },
      ],
      renew: async () => {
        renewCount += 1;
        return { type: "lost" };
      },
      execute: async (_claim, { signal }) => {
        await new Promise<void>((resolve) => {
          if (signal.aborted) {
            aborted = true;
            resolve();
            return;
          }
          signal.addEventListener(
            "abort",
            () => {
              aborted = true;
              resolve();
            },
            { once: true },
          );
        });
      },
    });

    const pass = await runner.drainOnce();
    expect(pass).toEqual({ claimed: 1, hasMoreHint: true });
    expect(renewCount).toBeGreaterThanOrEqual(1);
    expect(aborted).toBe(true);
  });

  it("drainOnce() executes one bounded pass for serverless / DO alarm hosts", async () => {
    const queue: FakeItem[] = [{ id: "1" }, { id: "2" }, { id: "3" }];
    const processed: string[] = [];

    const runner = new SessionSlotRunner<FakeItem, SlotLeaseFence>({
      ownerId: "runner_once",
      maxSlots: 2,
      leaseTtlMs: 1000,
      claim: async ({ ownerId, limit, nowMs, leaseTtlMs }) =>
        queue.splice(0, limit).map((item) => ({ item, fence: makeFence(item.id, ownerId, nowMs, leaseTtlMs) })),
      renew: async ({ fence, nowMs, leaseTtlMs }) => ({
        type: "renewed",
        fence: { ...fence, leaseExpiresAtMs: nowMs + leaseTtlMs },
      }),
      execute: async ({ item }) => {
        processed.push(item.id);
      },
    });

    expect(await runner.drainOnce()).toEqual({ claimed: 2, hasMoreHint: true });
    expect(processed).toEqual(["1", "2"]);
    expect(await runner.drainOnce()).toEqual({ claimed: 1, hasMoreHint: false });
    expect(processed).toEqual(["1", "2", "3"]);
    expect(await runner.drainOnce()).toEqual({ claimed: 0, hasMoreHint: false });
  });

  it("clears loop/active handles on stop() so subsequent start()/stop() restarts cleanly", async () => {
    const queue: FakeItem[] = [{ id: "r1" }];
    const processed: string[] = [];
    const runner = new SessionSlotRunner<FakeItem, SlotLeaseFence>({
      ownerId: "runner_restart",
      maxSlots: 1,
      pollIntervalMs: 10,
      maxPollIntervalMs: 20,
      leaseTtlMs: 500,
      claim: async ({ ownerId, limit, nowMs, leaseTtlMs }) =>
        queue.splice(0, limit).map((item) => ({ item, fence: makeFence(item.id, ownerId, nowMs, leaseTtlMs) })),
      renew: async ({ fence, nowMs, leaseTtlMs }) => ({
        type: "renewed",
        fence: { ...fence, leaseExpiresAtMs: nowMs + leaseTtlMs },
      }),
      execute: async ({ item }) => {
        processed.push(item.id);
      },
    });

    runner.start();
    const deadline1 = Date.now() + 1000;
    while (processed.length < 1 && Date.now() < deadline1) await new Promise((r) => setTimeout(r, 10));
    await runner.stop();
    expect(runner.getMetrics().inFlight).toBe(0);

    queue.push({ id: "r2" });
    runner.start();
    const deadline2 = Date.now() + 1000;
    while (processed.length < 2 && Date.now() < deadline2) await new Promise((r) => setTimeout(r, 10));
    await runner.stop();
    expect(processed).toEqual(["r1", "r2"]);
    expect((runner as unknown as { loopPromise: unknown }).loopPromise).toBeNull();
  });
});
