import { describe, expect, it } from "vitest";

import {
  SUPERVISOR_PHASES,
  checkSupervisorInvariants,
  initialSupervisorState,
  isSupervisorStopped,
  isSupervisorTerminal,
  shouldStopSupervisorOnClose,
  transitionSupervisor,
  type SupervisorFsmEvent,
  type SupervisorFsmState,
  type SupervisorPhase,
} from "../src/fsm";

const REPRESENTATIVE_STATES: Record<SupervisorPhase, SupervisorFsmState> = {
  idle: { phase: "idle", checkpointSequence: 0 },
  starting: { phase: "starting", checkpointSequence: 0 },
  running: {
    phase: "running",
    checkpointSequence: 0,
    pendingRequestId: null,
    pendingCheckpoint: null,
  },
  completed: { phase: "completed", checkpointSequence: 1, exitCode: 0 },
  draining: { phase: "draining", checkpointSequence: 1, exitCode: 0 },
  stopping: {
    phase: "stopping",
    checkpointSequence: 1,
    reason: "aborted",
    hasRun: true,
  },
  drained: { phase: "drained", checkpointSequence: 1, exitCode: 0 },
  stopped: {
    phase: "stopped",
    checkpointSequence: 1,
    reason: "aborted",
  },
  failed: {
    phase: "failed",
    checkpointSequence: 1,
    errorMessage: "boom",
  },
};

const ALL_REPRESENTATIVE_EVENTS: readonly SupervisorFsmEvent[] = [
  { type: "start_begin" },
  { type: "start_succeeded" },
  { type: "start_failed", errorMessage: "boot failed" },
  { type: "heartbeat_tick", sequence: 1 },
  { type: "run_completed", exitCode: 0 },
  { type: "run_completed", exitCode: Number.NaN },
  { type: "run_failed", errorMessage: "crashed" },
  { type: "checkpoint_request", requestId: "" },
  { type: "checkpoint_request", requestId: "req_1" },
  { type: "checkpoint_begin", sessionId: "s1" },
  { type: "checkpoint_begin", sessionId: "s1", turnId: "t1" },
  { type: "checkpoint_emit_failed", checkpointId: "checkpoint_1" },
  { type: "checkpoint_commit", checkpointId: "checkpoint_1" },
  {
    type: "checkpoint_reject",
    checkpointId: "checkpoint_1",
    message: "fence lost",
  },
  { type: "drain_begin" },
  { type: "drain_succeeded" },
  { type: "drain_failed", errorMessage: "flush failed" },
  { type: "stop_begin", reason: "aborted" },
  { type: "stop_begin", reason: "failed" },
  { type: "stop_settled" },
  { type: "stop_settled", errorMessage: "SIGTERM EPERM" },
];

describe("harness supervisor pure FSM", () => {
  it("classifies stopped, terminal, and close-requires-stop predicates across all phases", () => {
    for (const phase of SUPERVISOR_PHASES) {
      const state = REPRESENTATIVE_STATES[phase];
      expect(checkSupervisorInvariants(state)).toEqual([]);
      expect(isSupervisorStopped(state)).toBe(
        phase === "stopping" || phase === "stopped",
      );
      expect(isSupervisorTerminal(state)).toBe(
        phase === "drained" || phase === "stopped" || phase === "failed",
      );
      expect(shouldStopSupervisorOnClose(state)).toBe(
        phase === "starting" ||
          phase === "running" ||
          phase === "draining" ||
          phase === "stopping",
      );
    }
  });

  it("verifies exhaustive phase x event transition matrix and core safety invariants", () => {
    const expectedOk: Record<SupervisorPhase, Record<string, boolean>> = {
      idle: {
        start_begin: true,
        start_succeeded: false,
        start_failed: false,
        heartbeat_tick: true,
        run_completed_valid: true,
        run_completed_invalid: true,
        run_failed: true,
        checkpoint_request_empty: false,
        checkpoint_request_valid: false,
        checkpoint_begin: false,
        checkpoint_emit_failed: true,
        checkpoint_commit: false,
        checkpoint_reject: false,
        drain_begin: false,
        drain_succeeded: false,
        drain_failed: false,
        stop_begin: false,
        stop_settled: false,
      },
      starting: {
        start_begin: false,
        start_succeeded: true,
        start_failed: true,
        heartbeat_tick: true,
        run_completed_valid: true,
        run_completed_invalid: true,
        run_failed: true,
        checkpoint_request_empty: false,
        checkpoint_request_valid: false,
        checkpoint_begin: false,
        checkpoint_emit_failed: true,
        checkpoint_commit: false,
        checkpoint_reject: false,
        drain_begin: false,
        drain_succeeded: false,
        drain_failed: false,
        stop_begin: true,
        stop_settled: false,
      },
      running: {
        start_begin: false,
        start_succeeded: false,
        start_failed: false,
        heartbeat_tick: true,
        run_completed_valid: true,
        run_completed_invalid: true,
        run_failed: true,
        checkpoint_request_empty: false,
        checkpoint_request_valid: true,
        checkpoint_begin: true,
        checkpoint_emit_failed: true,
        checkpoint_commit: false,
        checkpoint_reject: false,
        drain_begin: true,
        drain_succeeded: false,
        drain_failed: false,
        stop_begin: true,
        stop_settled: false,
      },
      completed: {
        start_begin: false,
        start_succeeded: false,
        start_failed: false,
        heartbeat_tick: true,
        run_completed_valid: true,
        run_completed_invalid: true,
        run_failed: true,
        checkpoint_request_empty: false,
        checkpoint_request_valid: true,
        checkpoint_begin: false,
        checkpoint_emit_failed: true,
        checkpoint_commit: false,
        checkpoint_reject: false,
        drain_begin: true,
        drain_succeeded: false,
        drain_failed: false,
        stop_begin: true,
        stop_settled: false,
      },
      draining: {
        start_begin: false,
        start_succeeded: false,
        start_failed: false,
        heartbeat_tick: true,
        run_completed_valid: true,
        run_completed_invalid: true,
        run_failed: true,
        checkpoint_request_empty: false,
        checkpoint_request_valid: true,
        checkpoint_begin: false,
        checkpoint_emit_failed: true,
        checkpoint_commit: false,
        checkpoint_reject: false,
        drain_begin: true,
        drain_succeeded: true,
        drain_failed: true,
        stop_begin: true,
        stop_settled: false,
      },
      stopping: {
        start_begin: false,
        start_succeeded: true,
        start_failed: true,
        heartbeat_tick: true,
        run_completed_valid: true,
        run_completed_invalid: true,
        run_failed: true,
        checkpoint_request_empty: false,
        checkpoint_request_valid: false,
        checkpoint_begin: false,
        checkpoint_emit_failed: true,
        checkpoint_commit: false,
        checkpoint_reject: false,
        drain_begin: false,
        drain_succeeded: false,
        drain_failed: false,
        stop_begin: true,
        stop_settled: true,
      },
      drained: {
        start_begin: false,
        start_succeeded: false,
        start_failed: false,
        heartbeat_tick: true,
        run_completed_valid: true,
        run_completed_invalid: true,
        run_failed: true,
        checkpoint_request_empty: false,
        checkpoint_request_valid: true,
        checkpoint_begin: false,
        checkpoint_emit_failed: true,
        checkpoint_commit: false,
        checkpoint_reject: false,
        drain_begin: true,
        drain_succeeded: false,
        drain_failed: false,
        stop_begin: true,
        stop_settled: false,
      },
      stopped: {
        start_begin: false,
        start_succeeded: true,
        start_failed: true,
        heartbeat_tick: true,
        run_completed_valid: true,
        run_completed_invalid: true,
        run_failed: true,
        checkpoint_request_empty: false,
        checkpoint_request_valid: false,
        checkpoint_begin: false,
        checkpoint_emit_failed: true,
        checkpoint_commit: false,
        checkpoint_reject: false,
        drain_begin: false,
        drain_succeeded: false,
        drain_failed: false,
        stop_begin: true,
        stop_settled: false,
      },
      failed: {
        start_begin: false,
        start_succeeded: false,
        start_failed: false,
        heartbeat_tick: true,
        run_completed_valid: true,
        run_completed_invalid: true,
        run_failed: true,
        checkpoint_request_empty: false,
        checkpoint_request_valid: false,
        checkpoint_begin: false,
        checkpoint_emit_failed: true,
        checkpoint_commit: false,
        checkpoint_reject: false,
        drain_begin: false,
        drain_succeeded: false,
        drain_failed: false,
        stop_begin: true,
        stop_settled: false,
      },
    };

    const eventKey = (event: SupervisorFsmEvent): string => {
      if (event.type === "run_completed") {
        return Number.isSafeInteger(event.exitCode)
          ? "run_completed_valid"
          : "run_completed_invalid";
      }
      if (event.type === "checkpoint_request") {
        return event.requestId.length === 0
          ? "checkpoint_request_empty"
          : "checkpoint_request_valid";
      }
      return event.type;
    };

    for (const phase of SUPERVISOR_PHASES) {
      const state = REPRESENTATIVE_STATES[phase];
      for (const event of ALL_REPRESENTATIVE_EVENTS) {
        const result = transitionSupervisor(state, event);
        expect(result.ok, `${phase} x ${eventKey(event)}`).toBe(
          expectedOk[phase][eventKey(event)],
        );
        expect(checkSupervisorInvariants(result.state)).toEqual([]);
        expect(result.state.checkpointSequence).toBeGreaterThanOrEqual(
          state.checkpointSequence,
        );

        if (!result.ok) {
          expect(result.state).toBe(state);
          expect(result.effects).toEqual([]);
          expect(result.error.length).toBeGreaterThan(0);
          continue;
        }

        // Terminal states are strictly absorbing.
        if (isSupervisorTerminal(state)) {
          expect(result.state.phase).toBe(state.phase);
        }

        // Stopping/stopped can never resurrect to drained/draining/running/completed/failed
        // and can never emit drained, checkpoint, completed, ready, heartbeat, or error events.
        if (isSupervisorStopped(state)) {
          expect(
            result.state.phase === "stopping" ||
              result.state.phase === "stopped",
          ).toBe(true);
          for (const effect of result.effects) {
            expect(effect.type).not.toBe("emit");
            expect(effect.type).not.toBe("drain_run");
          }
        }
      }
    }
  });

  it("handles running sub-states for checkpoint request, commit, reject, emit failure, and interruption", () => {
    const runningWithPendingReq: SupervisorFsmState = {
      phase: "running",
      checkpointSequence: 0,
      pendingRequestId: "req_1",
      pendingCheckpoint: null,
    };

    // Duplicate request rejected while pendingRequestId is set.
    const dupReq = transitionSupervisor(runningWithPendingReq, {
      type: "checkpoint_request",
      requestId: "req_2",
    });
    expect(dupReq.ok).toBe(false);

    // checkpoint_begin captures pendingRequestId and increments sequence.
    const startedCp = transitionSupervisor(runningWithPendingReq, {
      type: "checkpoint_begin",
      sessionId: "s1",
      turnId: "t1",
    });
    expect(startedCp.ok).toBe(true);
    if (!startedCp.ok) throw new Error("unreachable");
    expect(startedCp.state).toEqual({
      phase: "running",
      checkpointSequence: 1,
      pendingRequestId: "req_1",
      pendingCheckpoint: { id: "checkpoint_1", requestId: "req_1" },
    });
    expect(startedCp.effects).toEqual([
      {
        type: "emit",
        event: {
          type: "checkpoint",
          checkpointId: "checkpoint_1",
          sessionId: "s1",
          turnId: "t1",
          requestId: "req_1",
        },
      },
    ]);

    // Overlapping checkpoint_begin rejected.
    expect(
      transitionSupervisor(startedCp.state, {
        type: "checkpoint_begin",
        sessionId: "s1",
      }).ok,
    ).toBe(false);

    // Mismatched checkpoint_commit and checkpoint_reject are rejected.
    expect(
      transitionSupervisor(startedCp.state, {
        type: "checkpoint_commit",
        checkpointId: "checkpoint_99",
      }).ok,
    ).toBe(false);
    expect(
      transitionSupervisor(startedCp.state, {
        type: "checkpoint_reject",
        checkpointId: "checkpoint_99",
        message: "wrong id",
      }).ok,
    ).toBe(false);

    // checkpoint_emit_failed with wrong id is a no-op; matching id clears pendingCheckpoint
    // while preserving pendingRequestId.
    const wrongEmitFail = transitionSupervisor(startedCp.state, {
      type: "checkpoint_emit_failed",
      checkpointId: "checkpoint_99",
    });
    expect(wrongEmitFail.ok && wrongEmitFail.state).toEqual(startedCp.state);
    const matchedEmitFail = transitionSupervisor(startedCp.state, {
      type: "checkpoint_emit_failed",
      checkpointId: "checkpoint_1",
    });
    expect(matchedEmitFail.ok && matchedEmitFail.state).toEqual({
      phase: "running",
      checkpointSequence: 1,
      pendingRequestId: "req_1",
      pendingCheckpoint: null,
    });

    // Committing a requested checkpoint clears pendingRequestId and emits checkpoint.committed.
    const committed = transitionSupervisor(startedCp.state, {
      type: "checkpoint_commit",
      checkpointId: "checkpoint_1",
    });
    expect(committed.ok).toBe(true);
    if (!committed.ok) throw new Error("unreachable");
    expect(committed.state).toEqual({
      phase: "running",
      checkpointSequence: 1,
      pendingRequestId: null,
      pendingCheckpoint: null,
    });
    expect(committed.effects).toEqual([
      { type: "resolve_checkpoint", checkpointId: "checkpoint_1" },
      {
        type: "emit",
        event: { type: "checkpoint.committed", requestId: "req_1" },
      },
    ]);

    // Rejecting a requested checkpoint clears both pendingCheckpoint and pendingRequestId.
    const rejected = transitionSupervisor(startedCp.state, {
      type: "checkpoint_reject",
      checkpointId: "checkpoint_1",
      message: "fence lost",
    });
    expect(rejected.ok).toBe(true);
    if (!rejected.ok) throw new Error("unreachable");
    expect(rejected.state).toEqual({
      phase: "running",
      checkpointSequence: 1,
      pendingRequestId: null,
      pendingCheckpoint: null,
    });
    expect(rejected.effects).toEqual([
      {
        type: "reject_checkpoint",
        checkpointId: "checkpoint_1",
        message: "fence lost",
      },
    ]);

    // Unrequested checkpoint with a later-arriving pendingRequestId keeps pendingRequestId
    // on both commit and reject.
    const unrequestedWithLaterReq: SupervisorFsmState = {
      phase: "running",
      checkpointSequence: 1,
      pendingRequestId: "req_later",
      pendingCheckpoint: { id: "checkpoint_1" },
    };
    const commitUnrequested = transitionSupervisor(unrequestedWithLaterReq, {
      type: "checkpoint_commit",
      checkpointId: "checkpoint_1",
    });
    expect(commitUnrequested.ok).toBe(true);
    if (!commitUnrequested.ok) throw new Error("unreachable");
    expect(commitUnrequested.state).toEqual({
      phase: "running",
      checkpointSequence: 1,
      pendingRequestId: "req_later",
      pendingCheckpoint: null,
    });
    expect(commitUnrequested.effects).toEqual([
      { type: "resolve_checkpoint", checkpointId: "checkpoint_1" },
    ]);

    const rejectUnrequested = transitionSupervisor(unrequestedWithLaterReq, {
      type: "checkpoint_reject",
      checkpointId: "checkpoint_1",
      message: "denied",
    });
    expect(rejectUnrequested.ok).toBe(true);
    if (!rejectUnrequested.ok) throw new Error("unreachable");
    expect(rejectUnrequested.state).toEqual({
      phase: "running",
      checkpointSequence: 1,
      pendingRequestId: "req_later",
      pendingCheckpoint: null,
    });

    // Leaving running via run_completed (valid / invalid), run_failed, or stop_begin
    // ALWAYS rejects an in-flight pendingCheckpoint.
    for (const exitEvent of [
      { type: "run_completed", exitCode: 0 } as const,
      { type: "run_completed", exitCode: Number.NaN } as const,
      { type: "run_failed", errorMessage: "crashed" } as const,
      { type: "stop_begin", reason: "aborted" } as const,
    ]) {
      const exited = transitionSupervisor(startedCp.state, exitEvent);
      expect(exited.ok).toBe(true);
      if (!exited.ok) throw new Error("unreachable");
      expect(exited.effects).toContainEqual(
        expect.objectContaining({
          type: "reject_checkpoint",
          checkpointId: "checkpoint_1",
        }),
      );
    }
  });

  it("explores reachable state graph via bounded BFS and verifies safety and liveness", () => {
    const MAX_CHECKPOINT_SEQ = 2;
    const serialize = (state: SupervisorFsmState): string =>
      JSON.stringify(state);

    const startState = initialSupervisorState();
    const visited = new Map<string, SupervisorFsmState>();
    const edges = new Map<string, Set<string>>();
    const queue: SupervisorFsmState[] = [startState];
    visited.set(serialize(startState), startState);

    while (queue.length > 0) {
      const state = queue.shift()!;
      const key = serialize(state);
      expect(checkSupervisorInvariants(state)).toEqual([]);

      const neighbors = new Set<string>();
      edges.set(key, neighbors);

      const candidateEvents: SupervisorFsmEvent[] = [
        ...ALL_REPRESENTATIVE_EVENTS,
        ...(state.phase === "running" && state.pendingCheckpoint !== null
          ? [
              {
                type: "checkpoint_commit" as const,
                checkpointId: state.pendingCheckpoint.id,
              },
              {
                type: "checkpoint_reject" as const,
                checkpointId: state.pendingCheckpoint.id,
                message: "denied",
              },
              {
                type: "checkpoint_emit_failed" as const,
                checkpointId: state.pendingCheckpoint.id,
              },
            ]
          : []),
      ];

      for (const event of candidateEvents) {
        if (
          event.type === "checkpoint_begin" &&
          state.checkpointSequence >= MAX_CHECKPOINT_SEQ
        ) {
          continue;
        }
        const step = transitionSupervisor(state, event);
        expect(checkSupervisorInvariants(step.state)).toEqual([]);
        if (!step.ok) continue;

        // Leaving running with a pending checkpoint must always reject it.
        if (
          state.phase === "running" &&
          state.pendingCheckpoint !== null &&
          step.state.phase !== "running"
        ) {
          expect(step.effects).toContainEqual(
            expect.objectContaining({
              type: "reject_checkpoint",
              checkpointId: state.pendingCheckpoint.id,
            }),
          );
        }

        // Stopped/stopping can never emit drained or checkpoint events.
        if (isSupervisorStopped(state)) {
          expect(isSupervisorStopped(step.state)).toBe(true);
          expect(
            step.effects.some((effect) => effect.type === "emit"),
          ).toBe(false);
        }

        // Terminal states can never leave their phase.
        if (isSupervisorTerminal(state)) {
          expect(step.state.phase).toBe(state.phase);
        }

        const nextKey = serialize(step.state);
        neighbors.add(nextKey);
        if (!visited.has(nextKey)) {
          visited.set(nextKey, step.state);
          queue.push(step.state);
        }
      }
    }

    // All 9 phases must be reachable from initialSupervisorState().
    const reachedPhases = new Set(
      [...visited.values()].map((state) => state.phase),
    );
    expect([...reachedPhases].sort()).toEqual([...SUPERVISOR_PHASES].sort());

    // Liveness: every reachable state can converge to a terminal state.
    const reverseEdges = new Map<string, Set<string>>();
    for (const key of visited.keys()) reverseEdges.set(key, new Set());
    for (const [from, targets] of edges) {
      for (const to of targets) {
        reverseEdges.get(to)!.add(from);
      }
    }
    const canReachTerminal = new Set<string>();
    const backQueue: string[] = [];
    for (const [key, state] of visited) {
      if (isSupervisorTerminal(state)) {
        canReachTerminal.add(key);
        backQueue.push(key);
      }
    }
    while (backQueue.length > 0) {
      const current = backQueue.shift()!;
      for (const predecessor of reverseEdges.get(current)!) {
        if (!canReachTerminal.has(predecessor)) {
          canReachTerminal.add(predecessor);
          backQueue.push(predecessor);
        }
      }
    }
    expect(canReachTerminal.size).toBe(visited.size);
  });

  it("anti-vacuity: checkSupervisorInvariants rejects corrupted states", () => {
    expect(
      checkSupervisorInvariants({
        phase: "idle",
        checkpointSequence: -1,
      }),
    ).toContain("checkpointSequence must be a non-negative safe integer");

    expect(
      checkSupervisorInvariants({
        phase: "starting",
        checkpointSequence: 1,
      }),
    ).toContain("starting state must have checkpointSequence 0");

    expect(
      checkSupervisorInvariants({
        phase: "running",
        checkpointSequence: 0,
        pendingRequestId: "",
        pendingCheckpoint: { id: "", requestId: "req_1" },
      }),
    ).toEqual([
      "running pendingRequestId must be non-empty when set",
      "pendingCheckpoint.id must be non-empty",
      "running state with pendingCheckpoint requires checkpointSequence >= 1",
      "pendingCheckpoint.requestId must match running pendingRequestId",
    ]);

    expect(
      checkSupervisorInvariants({
        phase: "completed",
        checkpointSequence: 0,
        exitCode: Number.NaN,
      }),
    ).toContain("completed state requires a safe integer exitCode");
  });
});
