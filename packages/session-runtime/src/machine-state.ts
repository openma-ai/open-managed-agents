/**
 * Pure Sans-I/O explicit FSM for `SessionStateMachine` lifecycle.
 *
 * Zero I/O, zero async/await, zero wall-clock or RNG reads, zero external
 * runtime dependencies. Every transition returns a clean discriminated-union
 * variant (never spreading stale fields across phases) with a monotonic epoch
 * fence and absorbing `destroying` -> `destroyed` teardown semantics.
 */

import type { TurnId } from "./ports";

export const SESSION_MACHINE_PHASES = [
  "idle",
  "loading_agent",
  "starting_turn",
  "running",
  "destroying",
  "destroyed",
] as const;

export type SessionMachinePhaseName = (typeof SESSION_MACHINE_PHASES)[number];

export type SessionMachineState =
  | { readonly phase: "idle"; readonly epoch: number }
  | { readonly phase: "loading_agent"; readonly epoch: number }
  | { readonly phase: "starting_turn"; readonly epoch: number; readonly turnId: TurnId }
  | { readonly phase: "running"; readonly epoch: number; readonly turnId: TurnId }
  | {
      readonly phase: "destroying";
      readonly epoch: number;
      readonly interruptedTurnId: TurnId | null;
    }
  | { readonly phase: "destroyed"; readonly epoch: number };

export const SESSION_MACHINE_EVENT_TYPES = [
  "begin_load_agent",
  "load_agent_failed",
  "begin_turn",
  "begin_turn_failed",
  "turn_started",
  "attach_harness",
  "turn_finished",
  "request_destroy",
  "destroy_completed",
] as const;

export type SessionMachineEvent =
  | { readonly type: "begin_load_agent" }
  | { readonly type: "load_agent_failed"; readonly epoch: number }
  | { readonly type: "begin_turn"; readonly epoch: number; readonly turnId: TurnId }
  | { readonly type: "begin_turn_failed"; readonly epoch: number; readonly turnId: TurnId }
  | { readonly type: "turn_started"; readonly epoch: number; readonly turnId: TurnId }
  | { readonly type: "attach_harness"; readonly epoch: number; readonly turnId: TurnId }
  | { readonly type: "turn_finished"; readonly epoch: number; readonly turnId: TurnId }
  | { readonly type: "request_destroy" }
  | { readonly type: "destroy_completed"; readonly epoch: number };

export type SessionMachineEventType = SessionMachineEvent["type"];

export type SessionMachineEffect =
  | { readonly type: "end_turn_idle"; readonly turnId: TurnId }
  | {
      readonly type: "release_and_destroy";
      readonly epoch: number;
      readonly interruptedTurnId: TurnId | null;
    }
  | { readonly type: "await_destroy" };

export type SessionMachineRejectionReason =
  | "session_destroyed"
  | "turn_already_in_flight"
  | "stale_epoch"
  | "turn_id_mismatch"
  | "invalid_turn_id"
  | "illegal_phase_transition";

export type SessionMachineStepResult =
  | {
      readonly ok: true;
      readonly state: SessionMachineState;
      readonly effects: readonly SessionMachineEffect[];
    }
  | {
      readonly ok: false;
      readonly reason: SessionMachineRejectionReason;
      readonly state: SessionMachineState;
    };

export class SessionMachineTransitionError extends Error {
  override readonly name = "SessionMachineTransitionError";

  constructor(
    readonly from: SessionMachinePhaseName,
    readonly event: SessionMachineEventType,
    readonly reason: SessionMachineRejectionReason,
  ) {
    super(`SessionStateMachine cannot apply ${event} from ${from} (${reason})`);
  }
}

/** Initial state for a newly constructed `SessionStateMachine`. */
export function initialSessionMachineState(): SessionMachineState {
  return { phase: "idle", epoch: 0 };
}

/** True while a turn is actively loading, starting, or running. */
export function hasInflightSessionTurn(state: SessionMachineState): boolean {
  return (
    state.phase === "loading_agent" ||
    state.phase === "starting_turn" ||
    state.phase === "running"
  );
}

/** The turnId currently owned by this machine incarnation, or null. */
export function activeSessionTurnId(state: SessionMachineState): TurnId | null {
  return state.phase === "starting_turn" || state.phase === "running"
    ? state.turnId
    : null;
}

/** True once teardown has begun (`destroying`) or completed (`destroyed`). */
export function isSessionMachineTerminal(state: SessionMachineState): boolean {
  return state.phase === "destroying" || state.phase === "destroyed";
}

function reject(
  state: SessionMachineState,
  reason: SessionMachineRejectionReason,
): SessionMachineStepResult {
  return { ok: false, reason, state };
}

function accept(
  state: SessionMachineState,
  effects: readonly SessionMachineEffect[] = [],
): SessionMachineStepResult {
  return { ok: true, state, effects };
}

/**
 * Pure transition function for `SessionStateMachine`.
 *
 * Monotonic invariants:
 * - Every phase change advances `epoch` by `+1`.
 * - `destroying` may only stay `destroying` (idempotent `request_destroy`) or
 *   advance to `destroyed` (matching `destroy_completed`).
 * - `destroyed` is an absorbing terminal state: no event may leave `destroyed`,
 *   mutate `epoch`, or emit side effects.
 */
export function transitionSessionMachine(
  state: SessionMachineState,
  event: SessionMachineEvent,
): SessionMachineStepResult {
  switch (event.type) {
    case "begin_load_agent": {
      if (isSessionMachineTerminal(state)) {
        return reject(state, "session_destroyed");
      }
      if (state.phase !== "idle") {
        return reject(state, "turn_already_in_flight");
      }
      return accept({ phase: "loading_agent", epoch: state.epoch + 1 });
    }

    case "load_agent_failed": {
      if (isSessionMachineTerminal(state)) {
        return reject(state, "session_destroyed");
      }
      if (state.phase !== "loading_agent") {
        return reject(state, "illegal_phase_transition");
      }
      if (event.epoch !== state.epoch) {
        return reject(state, "stale_epoch");
      }
      return accept({ phase: "idle", epoch: state.epoch + 1 });
    }

    case "begin_turn": {
      if (isSessionMachineTerminal(state)) {
        return reject(state, "session_destroyed");
      }
      if (state.phase !== "loading_agent") {
        return reject(state, "illegal_phase_transition");
      }
      if (event.epoch !== state.epoch) {
        return reject(state, "stale_epoch");
      }
      if (typeof event.turnId !== "string" || event.turnId.length === 0) {
        return reject(state, "invalid_turn_id");
      }
      return accept({
        phase: "starting_turn",
        epoch: state.epoch + 1,
        turnId: event.turnId,
      });
    }

    case "begin_turn_failed": {
      if (isSessionMachineTerminal(state)) {
        return reject(state, "session_destroyed");
      }
      if (state.phase !== "starting_turn") {
        return reject(state, "illegal_phase_transition");
      }
      if (event.epoch !== state.epoch) {
        return reject(state, "stale_epoch");
      }
      if (event.turnId !== state.turnId) {
        return reject(state, "turn_id_mismatch");
      }
      return accept({ phase: "idle", epoch: state.epoch + 1 });
    }

    case "turn_started": {
      if (isSessionMachineTerminal(state)) {
        return reject(state, "session_destroyed");
      }
      if (state.phase !== "starting_turn") {
        return reject(state, "illegal_phase_transition");
      }
      if (event.epoch !== state.epoch) {
        return reject(state, "stale_epoch");
      }
      if (event.turnId !== state.turnId) {
        return reject(state, "turn_id_mismatch");
      }
      return accept({
        phase: "running",
        epoch: state.epoch + 1,
        turnId: state.turnId,
      });
    }

    case "attach_harness": {
      if (isSessionMachineTerminal(state)) {
        return reject(state, "session_destroyed");
      }
      if (state.phase !== "running") {
        return reject(state, "illegal_phase_transition");
      }
      if (event.epoch !== state.epoch) {
        return reject(state, "stale_epoch");
      }
      if (event.turnId !== state.turnId) {
        return reject(state, "turn_id_mismatch");
      }
      return accept(state);
    }

    case "turn_finished": {
      if (isSessionMachineTerminal(state)) {
        return reject(state, "session_destroyed");
      }
      if (state.phase !== "running") {
        return reject(state, "illegal_phase_transition");
      }
      if (event.epoch !== state.epoch) {
        return reject(state, "stale_epoch");
      }
      if (event.turnId !== state.turnId) {
        return reject(state, "turn_id_mismatch");
      }
      return accept({ phase: "idle", epoch: state.epoch + 1 }, [
        { type: "end_turn_idle", turnId: state.turnId },
      ]);
    }

    case "request_destroy": {
      if (state.phase === "destroyed") {
        return accept(state);
      }
      if (state.phase === "destroying") {
        return accept(state, [{ type: "await_destroy" }]);
      }
      const nextEpoch = state.epoch + 1;
      const interruptedTurnId = activeSessionTurnId(state);
      return accept(
        { phase: "destroying", epoch: nextEpoch, interruptedTurnId },
        [{ type: "release_and_destroy", epoch: nextEpoch, interruptedTurnId }],
      );
    }

    case "destroy_completed": {
      if (state.phase === "destroyed") {
        return reject(state, "session_destroyed");
      }
      if (state.phase !== "destroying") {
        return reject(state, "illegal_phase_transition");
      }
      if (event.epoch !== state.epoch) {
        return reject(state, "stale_epoch");
      }
      return accept({ phase: "destroyed", epoch: state.epoch + 1 });
    }
  }
}

function hasExactKeys(value: object, expected: readonly string[]): boolean {
  const actual = Object.keys(value);
  return (
    actual.length === expected.length &&
    expected.every((key) => Object.prototype.hasOwnProperty.call(value, key))
  );
}

/** Executable state invariant checker for `SessionMachineState`. */
export function checkSessionMachineInvariants(
  state: SessionMachineState,
): readonly string[] {
  const violations: string[] = [];

  if (!Number.isSafeInteger(state.epoch) || state.epoch < 0) {
    violations.push(`epoch=${String(state.epoch)} must be a non-negative safe integer`);
  }

  switch (state.phase) {
    case "idle":
    case "loading_agent":
    case "destroyed":
      if (!hasExactKeys(state, ["phase", "epoch"])) {
        violations.push(`phase="${state.phase}" carries unexpected fields: ${Object.keys(state).join(",")}`);
      }
      break;
    case "starting_turn":
    case "running":
      if (!hasExactKeys(state, ["phase", "epoch", "turnId"])) {
        violations.push(`phase="${state.phase}" carries unexpected fields: ${Object.keys(state).join(",")}`);
      }
      if (typeof state.turnId !== "string" || state.turnId.length === 0) {
        violations.push(`phase="${state.phase}" requires a non-empty turnId`);
      }
      break;
    case "destroying":
      if (!hasExactKeys(state, ["phase", "epoch", "interruptedTurnId"])) {
        violations.push(`phase="destroying" carries unexpected fields: ${Object.keys(state).join(",")}`);
      }
      if (
        state.interruptedTurnId !== null &&
        (typeof state.interruptedTurnId !== "string" || state.interruptedTurnId.length === 0)
      ) {
        violations.push(`phase="destroying" interruptedTurnId must be null or a non-empty string`);
      }
      break;
  }

  return violations;
}

/** Executable transition invariant checker across `(before, event, result)`. */
export function checkSessionMachineTransitionInvariants(
  before: SessionMachineState,
  event: SessionMachineEvent,
  result: SessionMachineStepResult,
): readonly string[] {
  const violations: string[] = [];

  if (!result.ok) {
    if (result.state !== before) {
      violations.push(`rejected ${event.type} must return unchanged state reference`);
    }
    return violations;
  }

  const after = result.state;
  violations.push(...checkSessionMachineInvariants(after));

  if (after.phase !== before.phase) {
    if (after.epoch !== before.epoch + 1) {
      violations.push(
        `phase change ${before.phase} -> ${after.phase} must increment epoch by 1 (${before.epoch} -> ${after.epoch})`,
      );
    }
  } else if (after.epoch !== before.epoch) {
    violations.push(
      `same-phase ${event.type} in ${before.phase} must preserve epoch (${before.epoch} -> ${after.epoch})`,
    );
  }

  if (before.phase === "destroyed") {
    if (after.phase !== "destroyed" || after.epoch !== before.epoch || result.effects.length > 0) {
      violations.push(
        `destroyed is absorbing: ${event.type} produced phase=${after.phase}, epoch=${after.epoch}, effects=${result.effects.length}`,
      );
    }
  }

  if (before.phase === "destroying" && after.phase !== "destroying" && after.phase !== "destroyed") {
    violations.push(`destroying cannot regress to ${after.phase}`);
  }

  for (const effect of result.effects) {
    switch (effect.type) {
      case "end_turn_idle":
        if (before.phase !== "running" || after.phase !== "idle" || effect.turnId !== before.turnId) {
          violations.push(
            `end_turn_idle effect is only valid on running -> idle with matching turnId`,
          );
        }
        break;
      case "release_and_destroy":
        if (
          isSessionMachineTerminal(before) ||
          after.phase !== "destroying" ||
          effect.epoch !== after.epoch ||
          effect.interruptedTurnId !== after.interruptedTurnId
        ) {
          violations.push(
            `release_and_destroy effect is only valid on non-terminal -> destroying`,
          );
        }
        break;
      case "await_destroy":
        if (before.phase !== "destroying" || after.phase !== "destroying") {
          violations.push(`await_destroy effect is only valid on destroying -> destroying`);
        }
        break;
    }
  }

  return violations;
}

/** Fail-fast runtime invariant assertion. */
export function assertSessionMachineInvariants(
  state: SessionMachineState,
  context?: string,
): void {
  const violations = checkSessionMachineInvariants(state);
  if (violations.length > 0) {
    const detail = violations.join("; ");
    throw new Error(context ? `${context}: ${detail}` : detail);
  }
}
