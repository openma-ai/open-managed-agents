import { describe, expect, it } from "vitest";
import {
  checkSessionSandboxInvariants,
  checkSessionSandboxTransitionInvariants,
  droppedSandboxSnapshots,
  hashSessionSandboxDiscreteState,
  initialSessionSandboxFsmState,
  isSessionSandboxCleanupComplete,
  stepSessionSandbox,
  type SandboxHandleRef,
  type SandboxResumeRef,
  type SandboxSnapshotRef,
  type SessionSandboxFsmState,
  type SessionSandboxInput,
} from "../src/session-sandbox";
import type { InvariantViolation } from "../src/types";

const h1: SandboxHandleRef = { provider: "fake", runtimeId: "r1" };
const h2: SandboxHandleRef = { provider: "fake", runtimeId: "r2" };
const handles = [h1, h2] as const;

const s1: SandboxSnapshotRef = { provider: "fake", ref: "s1", kind: "snapshot" };
const s2: SandboxSnapshotRef = { provider: "fake", ref: "s2", kind: "snapshot" };
const snapshots = [s1, s2] as const;

const selfRef: SandboxResumeRef = { provider: "fake", ref: "self", kind: "self" };
const pauseRefs: readonly SandboxResumeRef[] = [selfRef, s1, s2];

interface SandboxBfsReport {
  readonly visitedCount: number;
  readonly transitionsCount: number;
  readonly exhausted: boolean;
  readonly reachedPhases: ReadonlySet<SessionSandboxFsmState["phase"]>;
  readonly states: ReadonlyMap<string, { readonly state: SessionSandboxFsmState; readonly trace: readonly string[] }>;
  readonly adjacency: ReadonlyMap<string, ReadonlySet<string>>;
  readonly invariantFailure: { readonly trace: readonly string[]; readonly violations: readonly InvariantViolation[] } | null;
}

function buildDomainInputs(state: SessionSandboxFsmState): Array<{ label: string; input: SessionSandboxInput }> {
  const inputs: Array<{ label: string; input: SessionSandboxInput }> = [];
  const nextAt = state.version + 1;

  for (const handle of handles) {
    inputs.push({ label: `acquire(${handle.runtimeId})`, input: { type: "acquire", handle, at: nextAt } });
    inputs.push({
      label: `acquire_fallback(${handle.runtimeId})`,
      input: { type: "acquire", handle, at: nextAt, preparedFallback: true },
    });
    inputs.push({ label: `attach(${handle.runtimeId})`, input: { type: "attach", handle, at: nextAt } });
    inputs.push({ label: `renew(${handle.runtimeId})`, input: { type: "renew", handle, at: nextAt } });
    inputs.push({ label: `resume(${handle.runtimeId})`, input: { type: "resume", handle, at: nextAt } });
    for (const ref of snapshots) {
      inputs.push({
        label: `restore(${handle.runtimeId},${ref.ref})`,
        input: { type: "restoreFromSnapshot", handle, at: nextAt, ref },
      });
    }
    inputs.push({ label: `retireHandle(${handle.runtimeId})`, input: { type: "retireHandle", handle } });
    inputs.push({ label: `handleReleased(${handle.runtimeId})`, input: { type: "handleReleased", handle } });
  }

  for (const pauseRef of pauseRefs) {
    inputs.push({ label: `idlePause(${pauseRef.kind}:${pauseRef.ref})`, input: { type: "idlePause", pauseRef } });
  }

  for (const ref of snapshots) {
    inputs.push({ label: `publishSnapshot(${ref.ref})`, input: { type: "publishSnapshot", ref } });
    inputs.push({ label: `queueDiscard(${ref.ref})`, input: { type: "queueDiscard", ref } });
    inputs.push({ label: `discarded(${ref.ref})`, input: { type: "discarded", refs: [ref] } });
  }
  inputs.push({ label: "discarded(all)", input: { type: "discarded", refs: snapshots } });
  inputs.push({ label: "lose()", input: { type: "lose" } });
  inputs.push({ label: "lose(retire)", input: { type: "lose", retire: true } });
  inputs.push({ label: "release()", input: { type: "release" } });

  return inputs;
}

function exploreSessionSandboxBfs(options: {
  readonly initial: SessionSandboxFsmState;
  readonly maxStates: number;
  readonly stepFn?: typeof stepSessionSandbox;
}): SandboxBfsReport {
  const stepFn = options.stepFn ?? stepSessionSandbox;
  const states = new Map<string, { state: SessionSandboxFsmState; trace: string[] }>();
  const adjacency = new Map<string, Set<string>>();
  const reachedPhases = new Set<SessionSandboxFsmState["phase"]>();
  const queue: string[] = [];

  const startKey = hashSessionSandboxDiscreteState(options.initial);
  states.set(startKey, { state: options.initial, trace: [] });
  adjacency.set(startKey, new Set());
  reachedPhases.add(options.initial.phase);
  queue.push(startKey);

  let transitionsCount = 0;
  let head = 0;
  let exhausted = true;

  while (head < queue.length) {
    const key = queue[head++]!;
    const current = states.get(key)!;
    const preViolations = checkSessionSandboxInvariants(current.state);
    if (preViolations.length > 0) {
      return {
        visitedCount: states.size,
        transitionsCount,
        exhausted: false,
        reachedPhases,
        states,
        adjacency,
        invariantFailure: { trace: current.trace, violations: preViolations },
      };
    }

    const outEdges = adjacency.get(key)!;
    for (const action of buildDomainInputs(current.state)) {
      const res = stepFn(current.state, action.input);
      const transViolations = checkSessionSandboxTransitionInvariants(current.state, action.input, res);
      if (transViolations.length > 0) {
        return {
          visitedCount: states.size,
          transitionsCount,
          exhausted: false,
          reachedPhases,
          states,
          adjacency,
          invariantFailure: { trace: [...current.trace, action.label], violations: transViolations },
        };
      }
      if (!res.ok) continue;

      transitionsCount += 1;
      const nextKey = hashSessionSandboxDiscreteState(res.state);
      outEdges.add(nextKey);
      reachedPhases.add(res.state.phase);

      if (!states.has(nextKey)) {
        if (states.size >= options.maxStates) {
          exhausted = false;
          continue;
        }
        states.set(nextKey, { state: res.state, trace: [...current.trace, action.label] });
        adjacency.set(nextKey, new Set());
        queue.push(nextKey);
      }
    }
  }

  return {
    visitedCount: states.size,
    transitionsCount,
    exhausted,
    reachedPhases,
    states,
    adjacency,
    invariantFailure: null,
  };
}

function backwardReachable(
  adjacency: ReadonlyMap<string, ReadonlySet<string>>,
  goalKeys: ReadonlySet<string>,
): Set<string> {
  const reverse = new Map<string, string[]>();
  for (const key of adjacency.keys()) reverse.set(key, []);
  for (const [src, dsts] of adjacency.entries()) {
    for (const dst of dsts) {
      reverse.get(dst)?.push(src);
    }
  }
  const canReach = new Set<string>(goalKeys);
  const stack = [...goalKeys];
  while (stack.length > 0) {
    const curr = stack.pop()!;
    for (const prev of reverse.get(curr) ?? []) {
      if (!canReach.has(prev)) {
        canReach.add(prev);
        stack.push(prev);
      }
    }
  }
  return canReach;
}

describe("Slot 2: SessionSandbox bounded BFS explorer & INV-L6 liveness", () => {
  it("exhausts finite domain over all 13 actions and preserves INV-S9 and INV-L6", () => {
    const report = exploreSessionSandboxBfs({
      initial: initialSessionSandboxFsmState(),
      maxStates: 20_000,
    });

    expect(report.invariantFailure).toBeNull();
    expect(report.exhausted).toBe(true);
    expect(report.visitedCount).toBeGreaterThan(200);
    expect([...report.reachedPhases].sort()).toEqual(["lost", "none", "paused", "released", "running"]);

    // Liveness 1: every reachable state can reach clean `released` (zero pendingDiscards, all retired released).
    const cleanTerminalGoals = new Set<string>();
    for (const [key, node] of report.states.entries()) {
      if (node.state.phase === "released" && isSessionSandboxCleanupComplete(node.state)) {
        cleanTerminalGoals.add(key);
      }
    }
    expect(cleanTerminalGoals.size).toBeGreaterThan(0);
    const reachesCleanRelease = backwardReachable(report.adjacency, cleanTerminalGoals);
    expect(reachesCleanRelease.size).toBe(report.visitedCount);

    // Liveness 2: every non-released state that retains an unretired handle can return to `running`.
    const runningGoals = new Set<string>();
    for (const [key, node] of report.states.entries()) {
      if (node.state.phase === "running") runningGoals.add(key);
    }
    const reachesRunning = backwardReachable(report.adjacency, runningGoals);
    for (const [key, node] of report.states.entries()) {
      if (node.state.phase === "released") continue;
      const retiredIds = new Set((node.state.retiredHandles ?? []).map((e) => e.handle.runtimeId));
      const hasAvailableHandle = handles.some((h) => !retiredIds.has(h.runtimeId));
      if (hasAvailableHandle) {
        expect(reachesRunning.has(key), `state blocked from running: ${node.trace.join(" -> ")}`).toBe(true);
      }
    }
  });
});

describe("Stage 4 Anti-Vacuity Negative Fault-Injection Tests (SessionSandbox)", () => {
  it("test_neg_resurrect_retired_handle: rejects live handle matching tombstoned handle and catches corrupted state [INV-S9]", () => {
    const acquired = stepSessionSandbox(initialSessionSandboxFsmState(), {
      type: "acquire",
      handle: h1,
      at: 1,
    });
    expect(acquired.ok).toBe(true);
    if (!acquired.ok) return;

    const released = stepSessionSandbox(acquired.state, { type: "release" });
    expect(released.ok).toBe(true);
    if (!released.ok) return;

    // Even after losing and starting a new handle, r1 stays permanently tombstoned.
    const pausedToLost = stepSessionSandbox(acquired.state, { type: "lose", retire: true });
    expect(pausedToLost.ok).toBe(true);
    if (!pausedToLost.ok) return;

    // Cannot resurrect retired h1 via acquire, attach, renew, resume, or restoreFromSnapshot.
    expect(stepSessionSandbox(pausedToLost.state, { type: "acquire", handle: h1, at: 2 })).toMatchObject({
      ok: false,
      reason: "handle_retired",
    });
    expect(stepSessionSandbox(pausedToLost.state, { type: "resume", handle: h1, at: 2 })).toMatchObject({
      ok: false,
      reason: "handle_retired",
    });
    expect(
      stepSessionSandbox(pausedToLost.state, {
        type: "restoreFromSnapshot",
        handle: h1,
        at: 2,
        ref: s1,
      }),
    ).toMatchObject({
      ok: false,
      reason: "handle_retired",
    });

    // Injecting retired h1 into running.handle triggers INV-S9 in invariant checker.
    const corrupted: SessionSandboxFsmState = {
      phase: "running",
      handle: h1,
      runStartedAt: 5,
      latestSnapshot: { status: "none" },
      retiredHandles: [{ handle: h1, released: true }],
      version: 9,
      lifecycleRevision: 9,
    };
    const violations = checkSessionSandboxInvariants(corrupted);
    expect(violations.some((v) => v.id === "INV-S9" && v.message.includes("retiredHandles"))).toBe(true);
  });

  it("test_neg_acquire_overwrites_snapshot: refuses fresh acquire when latestSnapshot is taken without preparedFallback [INV-S9]", () => {
    const base: SessionSandboxFsmState = {
      phase: "lost",
      latestSnapshot: { status: "taken", ref: s1 },
      version: 3,
      lifecycleRevision: 3,
    };

    const rejected = stepSessionSandbox(base, { type: "acquire", handle: h2, at: 10 });
    expect(rejected).toMatchObject({ ok: false, reason: "snapshot_requires_restore", state: base });

    // Fault-inject an acquire mutant that silently drops latestSnapshot without queueing discard.
    const corruptedNext: SessionSandboxFsmState = {
      phase: "running",
      handle: h2,
      runStartedAt: 10,
      latestSnapshot: { status: "none" },
      version: 4,
      lifecycleRevision: 4,
    };
    const transViolations = checkSessionSandboxTransitionInvariants(
      base,
      { type: "acquire", handle: h2, at: 10 },
      { ok: true, state: corruptedNext, effects: [] },
    );
    expect(transViolations.some((v) => v.id === "INV-L6" && v.message.includes("pendingDiscards"))).toBe(true);
  });

  it("test_neg_discard_live_snapshot: forbids overlapping pendingDiscards and resurrection of condemned snapshots [INV-S9]", () => {
    const runningWithS2AndQueuedS1: SessionSandboxFsmState = {
      phase: "running",
      handle: h1,
      runStartedAt: 10,
      latestSnapshot: { status: "taken", ref: s2 },
      pendingDiscards: [s1],
      version: 4,
      lifecycleRevision: 4,
    };

    // Trying to publish, restore, or snapshot-pause back onto s1 while s1 is pending discard fails closed.
    expect(stepSessionSandbox(runningWithS2AndQueuedS1, { type: "publishSnapshot", ref: s1 })).toMatchObject({
      ok: false,
      reason: "snapshot_pending_discard",
    });
    expect(
      stepSessionSandbox(runningWithS2AndQueuedS1, { type: "restoreFromSnapshot", handle: h2, at: 11, ref: s1 }),
    ).toMatchObject({
      ok: false,
      reason: "snapshot_pending_discard",
    });
    expect(stepSessionSandbox(runningWithS2AndQueuedS1, { type: "idlePause", pauseRef: s1 })).toMatchObject({
      ok: false,
      reason: "snapshot_pending_discard",
    });

    // Fault-injecting a live latestSnapshot or pauseRef into pendingDiscards trips INV-S9.
    const corruptedLatest: SessionSandboxFsmState = {
      ...runningWithS2AndQueuedS1,
      pendingDiscards: [s2],
    };
    expect(checkSessionSandboxInvariants(corruptedLatest).some((v) => v.id === "INV-S9")).toBe(true);

    const corruptedLostPause: SessionSandboxFsmState = {
      phase: "lost",
      pauseRef: s1,
      latestSnapshot: { status: "none" },
      pendingDiscards: [s1],
      version: 5,
      lifecycleRevision: 5,
    };
    expect(checkSessionSandboxInvariants(corruptedLostPause).some((v) => v.id === "INV-S9")).toBe(true);
  });

  it("test_neg_released_reopen: detects corrupted released state carrying snapshot and forged reopen transition [INV-S9]", () => {
    const released: SessionSandboxFsmState = {
      phase: "released",
      latestSnapshot: { status: "none" },
      version: 5,
      lifecycleRevision: 5,
    };

    for (const input of [
      { type: "acquire", handle: h1, at: 6 },
      { type: "attach", handle: h1, at: 6 },
      { type: "renew", handle: h1, at: 6 },
      { type: "resume", handle: h1, at: 6 },
      { type: "restoreFromSnapshot", handle: h1, at: 6, ref: s1 },
      { type: "idlePause", pauseRef: selfRef },
      { type: "publishSnapshot", ref: s1 },
      { type: "lose" },
      { type: "release" },
    ] satisfies SessionSandboxInput[]) {
      expect(stepSessionSandbox(released, input).ok).toBe(false);
    }

    const corruptedSnapshotInReleased: SessionSandboxFsmState = {
      phase: "released",
      latestSnapshot: { status: "taken", ref: s1 },
      version: 5,
      lifecycleRevision: 5,
    };
    expect(checkSessionSandboxInvariants(corruptedSnapshotInReleased).some((v) => v.id === "INV-S9")).toBe(true);

    const forgedReopen = checkSessionSandboxTransitionInvariants(
      released,
      { type: "acquire", handle: h1, at: 6 },
      {
        ok: true,
        state: {
          phase: "running",
          handle: h1,
          runStartedAt: 6,
          latestSnapshot: { status: "none" },
          version: 6,
          lifecycleRevision: 6,
        },
        effects: [],
      },
    );
    expect(forgedReopen.some((v) => v.id === "INV-S9")).toBe(true);
  });

  it("test_neg_sandbox_cleanup_deadlock: detects missing release retirement, dropped lost pauseRef, and cleanup deadlock [INV-L6]", () => {
    // 1. Mutant: `lost` with snapshot pauseRef released without queuing pauseRef in pendingDiscards.
    const lostWithSnapPause: SessionSandboxFsmState = {
      phase: "lost",
      pauseRef: s1,
      latestSnapshot: { status: "none" },
      version: 3,
      lifecycleRevision: 3,
    };
    const releasedClean = stepSessionSandbox(lostWithSnapPause, { type: "release" });
    expect(releasedClean.ok).toBe(true);
    if (!releasedClean.ok) return;
    expect(droppedSandboxSnapshots(lostWithSnapPause, releasedClean.state)).toEqual([s1]);
    expect(releasedClean.state.pendingDiscards).toEqual([s1]);

    const corruptedRelease: SessionSandboxFsmState = {
      phase: "released",
      latestSnapshot: { status: "none" },
      version: 4,
      lifecycleRevision: 4,
    };
    const releaseViolations = checkSessionSandboxTransitionInvariants(
      lostWithSnapPause,
      { type: "release" },
      { ok: true, state: corruptedRelease, effects: [] },
    );
    expect(releaseViolations.some((v) => v.id === "INV-L6")).toBe(true);

    // 2. Mutant: BFS graph with `discarded` disabled fails backward-reachability liveness.
    const buggyStep: typeof stepSessionSandbox = (state, input) => {
      if (input.type === "discarded") {
        return { ok: false, reason: "illegal_phase_transition", state };
      }
      return stepSessionSandbox(state, input);
    };
    const buggyReport = exploreSessionSandboxBfs({
      initial: initialSessionSandboxFsmState(),
      maxStates: 20_000,
      stepFn: buggyStep,
    });
    const cleanGoals = new Set<string>();
    for (const [key, node] of buggyReport.states.entries()) {
      if (node.state.phase === "released" && isSessionSandboxCleanupComplete(node.state)) {
        cleanGoals.add(key);
      }
    }
    const reachesClean = backwardReachable(buggyReport.adjacency, cleanGoals);
    expect(reachesClean.size).toBeLessThan(buggyReport.visitedCount);
  });
});
