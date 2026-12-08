import { describe, expect, it } from "vitest";
import {
  activeSessionTurnId,
  assertSessionMachineInvariants,
  checkSessionMachineInvariants,
  checkSessionMachineTransitionInvariants,
  hasInflightSessionTurn,
  initialSessionMachineState,
  isSessionMachineTerminal,
  SESSION_MACHINE_EVENT_TYPES,
  SESSION_MACHINE_PHASES,
  transitionSessionMachine,
  type SessionMachineEffect,
  type SessionMachineEvent,
  type SessionMachineEventType,
  type SessionMachinePhaseName,
  type SessionMachineRejectionReason,
  type SessionMachineState,
} from "../src/machine-state";

const EPOCH = 7;
const TURN_ID = "turn_active";

const stateForPhase: Record<SessionMachinePhaseName, SessionMachineState> = {
  idle: { phase: "idle", epoch: EPOCH },
  loading_agent: { phase: "loading_agent", epoch: EPOCH },
  starting_turn: { phase: "starting_turn", epoch: EPOCH, turnId: TURN_ID },
  running: { phase: "running", epoch: EPOCH, turnId: TURN_ID },
  destroying: { phase: "destroying", epoch: EPOCH, interruptedTurnId: TURN_ID },
  destroyed: { phase: "destroyed", epoch: EPOCH },
};

const matchingEvent: Record<SessionMachineEventType, SessionMachineEvent> = {
  begin_load_agent: { type: "begin_load_agent" },
  load_agent_failed: { type: "load_agent_failed", epoch: EPOCH },
  begin_turn: { type: "begin_turn", epoch: EPOCH, turnId: "turn_next" },
  begin_turn_failed: { type: "begin_turn_failed", epoch: EPOCH, turnId: TURN_ID },
  turn_started: { type: "turn_started", epoch: EPOCH, turnId: TURN_ID },
  attach_harness: { type: "attach_harness", epoch: EPOCH, turnId: TURN_ID },
  turn_finished: { type: "turn_finished", epoch: EPOCH, turnId: TURN_ID },
  request_destroy: { type: "request_destroy" },
  destroy_completed: { type: "destroy_completed", epoch: EPOCH },
};

interface ExpectedLegalTransition {
  readonly from: SessionMachinePhaseName;
  readonly event: SessionMachineEventType;
  readonly next: SessionMachineState;
  readonly effects: readonly SessionMachineEffect[];
}

const LEGAL_TRANSITIONS: readonly ExpectedLegalTransition[] = [
  {
    from: "idle",
    event: "begin_load_agent",
    next: { phase: "loading_agent", epoch: EPOCH + 1 },
    effects: [],
  },
  {
    from: "idle",
    event: "request_destroy",
    next: { phase: "destroying", epoch: EPOCH + 1, interruptedTurnId: null },
    effects: [{ type: "release_and_destroy", epoch: EPOCH + 1, interruptedTurnId: null }],
  },
  {
    from: "loading_agent",
    event: "load_agent_failed",
    next: { phase: "idle", epoch: EPOCH + 1 },
    effects: [],
  },
  {
    from: "loading_agent",
    event: "begin_turn",
    next: { phase: "starting_turn", epoch: EPOCH + 1, turnId: "turn_next" },
    effects: [],
  },
  {
    from: "loading_agent",
    event: "request_destroy",
    next: { phase: "destroying", epoch: EPOCH + 1, interruptedTurnId: null },
    effects: [{ type: "release_and_destroy", epoch: EPOCH + 1, interruptedTurnId: null }],
  },
  {
    from: "starting_turn",
    event: "begin_turn_failed",
    next: { phase: "idle", epoch: EPOCH + 1 },
    effects: [],
  },
  {
    from: "starting_turn",
    event: "turn_started",
    next: { phase: "running", epoch: EPOCH + 1, turnId: TURN_ID },
    effects: [],
  },
  {
    from: "starting_turn",
    event: "request_destroy",
    next: { phase: "destroying", epoch: EPOCH + 1, interruptedTurnId: TURN_ID },
    effects: [{ type: "release_and_destroy", epoch: EPOCH + 1, interruptedTurnId: TURN_ID }],
  },
  {
    from: "running",
    event: "attach_harness",
    next: { phase: "running", epoch: EPOCH, turnId: TURN_ID },
    effects: [],
  },
  {
    from: "running",
    event: "turn_finished",
    next: { phase: "idle", epoch: EPOCH + 1 },
    effects: [{ type: "end_turn_idle", turnId: TURN_ID }],
  },
  {
    from: "running",
    event: "request_destroy",
    next: { phase: "destroying", epoch: EPOCH + 1, interruptedTurnId: TURN_ID },
    effects: [{ type: "release_and_destroy", epoch: EPOCH + 1, interruptedTurnId: TURN_ID }],
  },
  {
    from: "destroying",
    event: "request_destroy",
    next: { phase: "destroying", epoch: EPOCH, interruptedTurnId: TURN_ID },
    effects: [{ type: "await_destroy" }],
  },
  {
    from: "destroying",
    event: "destroy_completed",
    next: { phase: "destroyed", epoch: EPOCH + 1 },
    effects: [],
  },
  {
    from: "destroyed",
    event: "request_destroy",
    next: { phase: "destroyed", epoch: EPOCH },
    effects: [],
  },
];

function expectedRejectionReason(
  from: SessionMachinePhaseName,
  event: SessionMachineEventType,
): SessionMachineRejectionReason {
  if (from === "destroyed" || (from === "destroying" && event !== "destroy_completed")) {
    return "session_destroyed";
  }
  if (event === "begin_load_agent") {
    return "turn_already_in_flight";
  }
  return "illegal_phase_transition";
}

describe("SessionMachine pure FSM — exhaustive phase × event matrix", () => {
  for (const from of SESSION_MACHINE_PHASES) {
    for (const eventType of SESSION_MACHINE_EVENT_TYPES) {
      const legal = LEGAL_TRANSITIONS.find(
        (entry) => entry.from === from && entry.event === eventType,
      );

      if (legal) {
        it(`accepts ${from} × ${eventType} -> ${legal.next.phase}`, () => {
          const before = stateForPhase[from];
          const beforeSnapshot = structuredClone(before);
          const event = matchingEvent[eventType];
          const result = transitionSessionMachine(before, event);

          expect(result.ok).toBe(true);
          if (!result.ok) return;
          expect(result.state).toEqual(legal.next);
          expect(Object.keys(result.state).sort()).toEqual(
            Object.keys(legal.next).sort(),
          );
          expect(result.effects).toEqual(legal.effects);
          expect(before).toEqual(beforeSnapshot);
          expect(
            checkSessionMachineTransitionInvariants(before, event, result),
          ).toEqual([]);
        });
      } else {
        it(`rejects ${from} × ${eventType}`, () => {
          const before = stateForPhase[from];
          const event = matchingEvent[eventType];
          const result = transitionSessionMachine(before, event);

          expect(result.ok).toBe(false);
          if (result.ok) return;
          expect(result.reason).toBe(expectedRejectionReason(from, eventType));
          expect(result.state).toBe(before);
          expect(
            checkSessionMachineTransitionInvariants(before, event, result),
          ).toEqual([]);
        });
      }
    }
  }
});

describe("SessionMachine pure FSM — epoch, turnId, and terminal guards", () => {
  it("initial state starts at idle epoch 0 and satisfies invariants", () => {
    const initial = initialSessionMachineState();
    expect(initial).toEqual({ phase: "idle", epoch: 0 });
    expect(checkSessionMachineInvariants(initial)).toEqual([]);
    expect(() => assertSessionMachineInvariants(initial)).not.toThrow();
  });

  it("helper predicates agree on all phases", () => {
    expect(
      SESSION_MACHINE_PHASES.map((phase) => hasInflightSessionTurn(stateForPhase[phase])),
    ).toEqual([false, true, true, true, false, false]);
    expect(
      SESSION_MACHINE_PHASES.map((phase) => activeSessionTurnId(stateForPhase[phase])),
    ).toEqual([null, null, TURN_ID, TURN_ID, null, null]);
    expect(
      SESSION_MACHINE_PHASES.map((phase) => isSessionMachineTerminal(stateForPhase[phase])),
    ).toEqual([false, false, false, false, true, true]);
  });

  it("rejects stale epochs on every epoch-fenced event", () => {
    const cases: Array<{ from: SessionMachinePhaseName; event: SessionMachineEvent }> = [
      { from: "loading_agent", event: { type: "load_agent_failed", epoch: EPOCH - 1 } },
      { from: "loading_agent", event: { type: "load_agent_failed", epoch: EPOCH + 1 } },
      { from: "loading_agent", event: { type: "begin_turn", epoch: EPOCH - 1, turnId: "t" } },
      { from: "starting_turn", event: { type: "begin_turn_failed", epoch: EPOCH - 1, turnId: TURN_ID } },
      { from: "starting_turn", event: { type: "turn_started", epoch: EPOCH + 1, turnId: TURN_ID } },
      { from: "running", event: { type: "attach_harness", epoch: EPOCH - 1, turnId: TURN_ID } },
      { from: "running", event: { type: "turn_finished", epoch: EPOCH - 1, turnId: TURN_ID } },
      { from: "destroying", event: { type: "destroy_completed", epoch: EPOCH - 1 } },
    ];

    for (const { from, event } of cases) {
      const before = stateForPhase[from];
      const result = transitionSessionMachine(before, event);
      expect(result).toEqual({ ok: false, reason: "stale_epoch", state: before });
      expect(checkSessionMachineTransitionInvariants(before, event, result)).toEqual([]);
    }
  });

  it("rejects mismatched or empty turnId on turn-fenced events", () => {
    const emptyTurn = transitionSessionMachine(stateForPhase.loading_agent, {
      type: "begin_turn",
      epoch: EPOCH,
      turnId: "",
    });
    expect(emptyTurn).toEqual({
      ok: false,
      reason: "invalid_turn_id",
      state: stateForPhase.loading_agent,
    });

    const mismatchCases: Array<{ from: SessionMachinePhaseName; event: SessionMachineEvent }> = [
      { from: "starting_turn", event: { type: "begin_turn_failed", epoch: EPOCH, turnId: "wrong" } },
      { from: "starting_turn", event: { type: "turn_started", epoch: EPOCH, turnId: "wrong" } },
      { from: "running", event: { type: "attach_harness", epoch: EPOCH, turnId: "wrong" } },
      { from: "running", event: { type: "turn_finished", epoch: EPOCH, turnId: "wrong" } },
    ];

    for (const { from, event } of mismatchCases) {
      const before = stateForPhase[from];
      const result = transitionSessionMachine(before, event);
      expect(result).toEqual({ ok: false, reason: "turn_id_mismatch", state: before });
      expect(checkSessionMachineTransitionInvariants(before, event, result)).toEqual([]);
    }
  });

  it("bounded BFS verifies safety, monotonic epoch, and terminal convergence across all reachable states", () => {
    const initial = initialSessionMachineState();
    const visited = new Map<string, SessionMachineState>();
    const queue: SessionMachineState[] = [initial];
    const adjacency = new Map<string, Set<string>>();

    const discreteKey = (state: SessionMachineState): string => {
      switch (state.phase) {
        case "idle":
        case "loading_agent":
        case "destroyed":
          return state.phase;
        case "starting_turn":
        case "running":
          return `${state.phase}:${state.turnId}`;
        case "destroying":
          return `${state.phase}:${state.interruptedTurnId ?? "none"}`;
      }
    };

    visited.set(discreteKey(initial), initial);

    while (queue.length > 0) {
      const current = queue.shift()!;
      const fromKey = discreteKey(current);
      if (!adjacency.has(fromKey)) adjacency.set(fromKey, new Set());
      expect(checkSessionMachineInvariants(current)).toEqual([]);

      const candidateEvents: SessionMachineEvent[] = [
        { type: "begin_load_agent" },
        { type: "load_agent_failed", epoch: current.epoch },
        { type: "load_agent_failed", epoch: current.epoch + 99 },
        { type: "begin_turn", epoch: current.epoch, turnId: "t1" },
        { type: "begin_turn", epoch: current.epoch, turnId: "" },
        { type: "begin_turn_failed", epoch: current.epoch, turnId: "t1" },
        { type: "begin_turn_failed", epoch: current.epoch, turnId: "wrong" },
        { type: "turn_started", epoch: current.epoch, turnId: "t1" },
        { type: "attach_harness", epoch: current.epoch, turnId: "t1" },
        { type: "turn_finished", epoch: current.epoch, turnId: "t1" },
        { type: "request_destroy" },
        { type: "destroy_completed", epoch: current.epoch },
      ];

      for (const event of candidateEvents) {
        const result = transitionSessionMachine(current, event);
        expect(checkSessionMachineTransitionInvariants(current, event, result)).toEqual([]);
        if (!result.ok) continue;
        const nextKey = discreteKey(result.state);
        adjacency.get(fromKey)!.add(nextKey);
        if (!visited.has(nextKey)) {
          visited.set(nextKey, result.state);
          queue.push(result.state);
        }
      }
    }

    // All 6 phases are reachable from initial idle state.
    const reachedPhases = new Set([...visited.values()].map((s) => s.phase));
    expect(reachedPhases).toEqual(new Set(SESSION_MACHINE_PHASES));

    // Liveness: every reachable state can converge to absorbing `destroyed`.
    const canReachDestroyed = new Set<string>(["destroyed"]);
    let changed = true;
    while (changed) {
      changed = false;
      for (const [node, neighbors] of adjacency.entries()) {
        if (canReachDestroyed.has(node)) continue;
        if ([...neighbors].some((n) => canReachDestroyed.has(n))) {
          canReachDestroyed.add(node);
          changed = true;
        }
      }
    }
    expect(canReachDestroyed).toEqual(new Set(visited.keys()));

    // Absorbing terminal property: `destroyed` has no outbound edges to any other state.
    expect([...(adjacency.get("destroyed") ?? [])]).toEqual(["destroyed"]);
  });

  it("anti-vacuity: invariant checkers reject corrupted states and illegal transitions", () => {
    const leakedIdle = {
      phase: "idle",
      epoch: 1,
      turnId: "stale_turn",
    } as unknown as SessionMachineState;
    expect(checkSessionMachineInvariants(leakedIdle).length).toBeGreaterThan(0);
    expect(() => assertSessionMachineInvariants(leakedIdle)).toThrow();

    const negativeEpoch = { phase: "idle", epoch: -1 } as SessionMachineState;
    expect(checkSessionMachineInvariants(negativeEpoch).length).toBeGreaterThan(0);

    const emptyTurnRunning = {
      phase: "running",
      epoch: 2,
      turnId: "",
    } as SessionMachineState;
    expect(checkSessionMachineInvariants(emptyTurnRunning).length).toBeGreaterThan(0);

    const bogusResurrection = checkSessionMachineTransitionInvariants(
      { phase: "destroyed", epoch: 5 },
      { type: "turn_finished", epoch: 5, turnId: "t1" },
      {
        ok: true,
        state: { phase: "idle", epoch: 6 },
        effects: [{ type: "end_turn_idle", turnId: "t1" }],
      },
    );
    expect(bogusResurrection.length).toBeGreaterThan(0);
  });
});
