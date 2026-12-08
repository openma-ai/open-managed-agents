import { expect, it } from "vitest";
import { transitionExecution, type ExecutionState } from "../src/execution-state";

it("keeps live attempts, requeues stopped lost attempts, and cancels an interrupt in the reclaim window", () => {
  const running = { state: "running", revision: 2, attemptId: "a", attemptCount: 1, maxAttempts: 3, leaseExpiresAtMs: 100, deadlineAtMs: null, interruptRequested: false } as const;
  expect(transitionExecution(running, { type: "lease_lost", nowMs: 101, liveAttemptIds: ["a"] })).toBeNull();
  expect(transitionExecution(running, { type: "lease_lost", nowMs: 101, liveAttemptIds: [] })).toMatchObject({ expectedRevision: 2, next: { state: "queued", revision: 3, reason: "lease_lost" } });
  expect(transitionExecution({ ...running, interruptRequested: true }, { type: "lease_lost", nowMs: 101, liveAttemptIds: [] })).toMatchObject({ next: { state: "cancelled", reason: "user_cancelled" } });
});

it("never leaves an expired no-deadline execution running beyond max_attempts", () => {
  expect(transitionExecution({ state: "running", revision: 9, attemptId: "a", attemptCount: 3, maxAttempts: 3, leaseExpiresAtMs: 100, deadlineAtMs: null, interruptRequested: false },
    { type: "lease_lost", nowMs: 101, liveAttemptIds: [] })).toMatchObject({ next: { state: "failed", reason: "retries_exhausted", revision: 10 } });
});

it("constructs clean variant fields without leaking stale running/queued keys across transitions (#671 1D)", () => {
  const running: ExecutionState = {
    state: "running",
    revision: 2,
    attemptId: "a",
    attemptCount: 1,
    maxAttempts: 3,
    leaseExpiresAtMs: 100,
    deadlineAtMs: null,
    interruptRequested: false,
  };
  const runningCopy = structuredClone(running);

  // running -> lease_lost -> queued must NOT retain attemptId or leaseExpiresAtMs.
  const requeued = transitionExecution(running, {
    type: "lease_lost",
    nowMs: 101,
    liveAttemptIds: [],
  });
  expect(requeued).toEqual({
    expectedRevision: 2,
    from: "running",
    next: {
      state: "queued",
      revision: 3,
      attemptCount: 1,
      maxAttempts: 3,
      deadlineAtMs: null,
      interruptRequested: false,
      reason: "lease_lost",
    },
  });
  expect("attemptId" in requeued!.next).toBe(false);
  expect("leaseExpiresAtMs" in requeued!.next).toBe(false);
  expect(running).toEqual(runningCopy);

  // queued(reason: "lease_lost") -> claim -> running must NOT retain stale reason.
  const reclaimed = transitionExecution(requeued!.next, {
    type: "claim",
    attemptId: "b",
    nowMs: 102,
    leaseTtlMs: 50,
  });
  expect(reclaimed).toEqual({
    expectedRevision: 3,
    from: "queued",
    next: {
      state: "running",
      revision: 4,
      attemptId: "b",
      attemptCount: 2,
      maxAttempts: 3,
      leaseExpiresAtMs: 152,
      deadlineAtMs: null,
      interruptRequested: false,
    },
  });
  expect("reason" in reclaimed!.next).toBe(false);

  // running -> terminal transitions must NOT retain attemptId or leaseExpiresAtMs.
  for (const signal of [
    { type: "completed", nowMs: 110 } as const,
    { type: "crashed", nowMs: 110 } as const,
    { type: "deadline", nowMs: 110 } as const,
    { type: "user_cancelled", nowMs: 110 } as const,
  ]) {
    const settled = transitionExecution(reclaimed!.next, signal);
    expect(settled).not.toBeNull();
    expect("attemptId" in settled!.next).toBe(false);
    expect("leaseExpiresAtMs" in settled!.next).toBe(false);
    // Terminal states reject all further signals.
    expect(transitionExecution(settled!.next, { type: "claim", attemptId: "c", nowMs: 120, leaseTtlMs: 50 })).toBeNull();
    expect(transitionExecution(settled!.next, { type: "lease_lost", nowMs: 120, liveAttemptIds: [] })).toBeNull();
    expect(transitionExecution(settled!.next, { type: "completed", nowMs: 120 })).toBeNull();
  }

  // running -> retries_exhausted must NOT retain attemptId or leaseExpiresAtMs.
  const exhausted = transitionExecution(
    { ...running, attemptCount: 3, maxAttempts: 3 },
    { type: "lease_lost", nowMs: 101, liveAttemptIds: [] },
  );
  expect(exhausted?.next).toEqual({
    state: "failed",
    revision: 3,
    attemptCount: 3,
    maxAttempts: 3,
    deadlineAtMs: null,
    interruptRequested: false,
    reason: "retries_exhausted",
  });
  expect("attemptId" in exhausted!.next).toBe(false);
  expect("leaseExpiresAtMs" in exhausted!.next).toBe(false);
});
