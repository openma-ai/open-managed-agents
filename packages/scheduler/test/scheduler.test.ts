import { describe, expect, it } from "vitest";
import {
  createCfScheduler,
  createHttpCronDispatcher,
  createManualScheduler,
  createMemoryScheduleLease,
} from "../src/index";
import { oauthKeepaliveJob } from "../src/jobs/oauth-keepalive";

describe("@open-managed-agents/scheduler abstraction", () => {
  it("enforces utcGate, singleton overlap, and force bypass in ScheduleRunner", async () => {
    let nowMs = Date.parse("2026-10-01T02:59:00.000Z");
    const clock = { now: () => new Date(nowMs) };
    let runs = 0;
    let releaseBlocker!: () => void;

    const scheduler = createManualScheduler({ clock });
    scheduler.register({
      name: "daily-sweep",
      cron: "* * * * *",
      utcGate: { hour: 3, minute: 0 },
      handler: () => {
        runs += 1;
      },
    });
    scheduler.register({
      name: "slow-job",
      cron: "* * * * *",
      singleton: true,
      handler: () =>
        new Promise<void>((resolve) => {
          releaseBlocker = resolve;
        }),
    });

    expect(await scheduler.run("daily-sweep")).toEqual({
      job: "daily-sweep",
      status: "skipped",
      reason: "gated",
    });
    expect(runs).toBe(0);

    // force: true bypasses utcGate
    const forced = await scheduler.run("daily-sweep", { force: true });
    expect(forced.status).toBe("completed");
    expect(runs).toBe(1);

    // Matching UTC time runs normally
    nowMs = Date.parse("2026-10-01T03:00:00.000Z");
    const scheduled = await scheduler.run("daily-sweep");
    expect(scheduled.status).toBe("completed");
    expect(runs).toBe(2);

    // Concurrent singleton run skips while first run is in flight
    const first = scheduler.run("slow-job");
    const second = await scheduler.run("slow-job");
    expect(second).toEqual({
      job: "slow-job",
      status: "skipped",
      reason: "in_flight",
    });
    releaseBlocker();
    expect((await first).status).toBe("completed");
  });

  it("coordinates multi-replica leases, crash expiry, and cross-isolate minIntervalMs cooldown", async () => {
    let nowMs = Date.parse("2026-10-01T00:00:00.000Z");
    const clock = { now: () => new Date(nowMs) };
    const sharedLease = createMemoryScheduleLease({ clock });

    let runs = 0;
    let shouldFail = false;

    const makeReplica = (ownerId: string) => {
      const s = createManualScheduler({ clock, lease: sharedLease, ownerId });
      s.register({
        name: "oauth-keepalive",
        cron: "* * * * *",
        minIntervalMs: 5 * 60_000,
        lease: { ttlMs: 60_000 },
        handler: async () => {
          runs += 1;
          if (shouldFail) throw new Error("boom");
        },
      });
      return s;
    };

    const replicaA = makeReplica("replica-a");
    const replicaB = makeReplica("replica-b");

    // Replica A runs and completes -> sets distributed 5m cooldown
    expect((await replicaA.run("oauth-keepalive")).status).toBe("completed");
    expect(runs).toBe(1);

    // 1 minute later, a brand new isolate (Replica B) sees min_interval skipped
    nowMs += 60_000;
    expect(await replicaB.run("oauth-keepalive")).toEqual({
      job: "oauth-keepalive",
      status: "skipped",
      reason: "min_interval",
    });
    expect(runs).toBe(1);

    // force: true still allows manual invocation
    expect((await replicaB.run("oauth-keepalive", { force: true })).status).toBe("completed");
    expect(runs).toBe(2);

    // After 5m expires, a failing run releases cooldown so the next tick retries immediately
    nowMs += 5 * 60_000;
    shouldFail = true;
    const failed = await replicaA.run("oauth-keepalive");
    expect(failed.status).toBe("failed");
    expect(runs).toBe(3);

    shouldFail = false;
    nowMs += 60_000;
    expect((await replicaB.run("oauth-keepalive")).status).toBe("completed");
    expect(runs).toBe(4);
  });

  it("dispatches CF jobs under waitUntil and triggers HTTP cron requests with auth + status mapping", async () => {
    const scheduler = createCfScheduler();
    const seen: string[] = [];
    scheduler.register(
      oauthKeepaliveJob({
        cron: "* * * * *",
        runSweep: async () => {
          seen.push("oauth-keepalive");
          return {
            scanned: 2,
            eligible: 1,
            refreshed: 1,
            alreadyRotated: 0,
            skippedInactive: 0,
            skippedLeaseHeld: 0,
            skippedBackoff: 0,
            skippedTerminal: 0,
            transientFailures: 0,
            terminalFailures: 0,
            truncated: false,
          };
        },
        logger: { info: () => {}, warn: () => {}, error: () => {} },
      }),
    );

    const pending: Array<Promise<unknown>> = [];
    const dispatched = scheduler.dispatchWithWaitUntil("* * * * *", (p) => pending.push(p));
    expect(dispatched).toEqual(["oauth-keepalive"]);
    await Promise.all(pending);
    expect(seen).toEqual(["oauth-keepalive"]);

    // HTTP cron dispatcher enforces secret, method, and job lookup
    const unconfigured = createHttpCronDispatcher({ scheduler });
    expect((await unconfigured(new Request("https://cron.test/run"))).status).toBe(503);

    const handler = createHttpCronDispatcher({ scheduler, secret: "super-secret" });
    expect((await handler(new Request("https://cron.test/run", { method: "DELETE" }))).status).toBe(405);
    expect((await handler(new Request("https://cron.test/run"))).status).toBe(401);
    expect(
      (await handler(new Request("https://cron.test/run?job=missing", {
        headers: { authorization: "Bearer super-secret" },
      }))).status,
    ).toBe(404);

    const ok = await handler(
      new Request("https://cron.test/run?job=oauth-keepalive&force=1", {
        method: "POST",
        headers: { authorization: "Bearer super-secret" },
      }),
    );
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({
      ok: true,
      outcomes: [{ job: "oauth-keepalive", status: "completed" }],
    });
    expect(seen).toHaveLength(2);
  });
});
