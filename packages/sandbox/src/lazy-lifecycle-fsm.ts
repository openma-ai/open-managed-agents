/**
 * Pure Sans-I/O explicit lifecycle FSM for lazily initialized sandboxes.
 *
 * Zero external dependencies, zero I/O, zero promises, zero clocks, zero RNG.
 * Models the five explicit phases (`idle | creating | ready | destroying | destroyed`)
 * with monotonic creation generation fencing so:
 * - Creation failures roll back cleanly to `idle` (no permanent rejected-promise poisoning).
 * - `destroy()` is a one-way transition through `destroying` to absorbing `destroyed`
 *   (no post-destroy silent resurrection).
 * - `destroy()` racing an in-flight `creating` waits for creation to settle
 *   (`awaitingCreate: true`) and transitions to `destroy_instance` or `finalize_destroy`
 *   before entering `destroyed` (no leaked sandbox resource).
 * - `destroy()` is idempotent across every phase.
 */

export type LazySandboxPhase =
  | "idle"
  | "creating"
  | "ready"
  | "destroying"
  | "destroyed";

export type LazySandboxFsmState =
  | { readonly phase: "idle"; readonly generation: number }
  | { readonly phase: "creating"; readonly generation: number }
  | { readonly phase: "ready"; readonly generation: number }
  | {
      readonly phase: "destroying";
      readonly generation: number;
      readonly awaitingCreate: boolean;
    }
  | { readonly phase: "destroyed"; readonly generation: number };

export type LazySandboxFsmInput =
  | { readonly type: "ensure_requested" }
  | { readonly type: "create_succeeded"; readonly generation: number }
  | { readonly type: "create_failed"; readonly generation: number }
  | { readonly type: "destroy_requested" }
  | { readonly type: "destroy_finished" };

export type LazySandboxFsmInputType = LazySandboxFsmInput["type"];

export type LazySandboxFsmEffect =
  | { readonly type: "start_create"; readonly generation: number }
  | { readonly type: "join_create"; readonly generation: number }
  | { readonly type: "use_ready"; readonly generation: number }
  | { readonly type: "enter_ready"; readonly generation: number }
  | { readonly type: "rollback_create"; readonly generation: number }
  | { readonly type: "wait_create_then_destroy"; readonly generation: number }
  | { readonly type: "destroy_instance"; readonly generation: number }
  | { readonly type: "finalize_destroy" }
  | { readonly type: "join_destroy" }
  | { readonly type: "mark_destroyed" }
  | { readonly type: "noop_already_destroyed" };

export type LazySandboxFsmRejectionReason =
  | "sandbox_destroyed"
  | "stale_generation"
  | "create_still_in_flight"
  | "illegal_phase_transition";

export type LazySandboxFsmEffectFor<I extends LazySandboxFsmInputType> =
  I extends "ensure_requested"
    ? Extract<LazySandboxFsmEffect, { readonly type: "start_create" | "join_create" | "use_ready" }>
    : I extends "create_succeeded"
      ? Extract<LazySandboxFsmEffect, { readonly type: "enter_ready" | "destroy_instance" }>
      : I extends "create_failed"
        ? Extract<LazySandboxFsmEffect, { readonly type: "rollback_create" | "finalize_destroy" }>
        : I extends "destroy_requested"
          ? Extract<
              LazySandboxFsmEffect,
              {
                readonly type:
                  | "wait_create_then_destroy"
                  | "destroy_instance"
                  | "finalize_destroy"
                  | "join_destroy"
                  | "noop_already_destroyed";
              }
            >
          : I extends "destroy_finished"
            ? Extract<LazySandboxFsmEffect, { readonly type: "mark_destroyed" }>
            : never;

export type LazySandboxFsmStepResult<E extends LazySandboxFsmEffect = LazySandboxFsmEffect> =
  | {
      readonly ok: true;
      readonly state: LazySandboxFsmState;
      readonly effect: E;
    }
  | {
      readonly ok: false;
      readonly reason: LazySandboxFsmRejectionReason;
      readonly state: LazySandboxFsmState;
    };

export interface LazySandboxInvariantViolation {
  readonly code: string;
  readonly message: string;
}

/** Initial state before any sandbox creation or destruction has been requested. */
export function initialLazySandboxFsmState(): LazySandboxFsmState {
  return { phase: "idle", generation: 0 };
}

/** True once teardown has been requested (destroying or permanently destroyed). */
export function isLazySandboxDestroyedOrDestroying(state: LazySandboxFsmState): boolean {
  return state.phase === "destroying" || state.phase === "destroyed";
}

/** True while a sandbox instance is being created or ready for use. */
export function isLazySandboxActive(state: LazySandboxFsmState): boolean {
  return state.phase === "creating" || state.phase === "ready";
}

/** Canonical discrete state key (omits unbounded generation count) for BFS state exploration. */
export function hashLazySandboxDiscreteState(state: LazySandboxFsmState): string {
  if (state.phase === "destroying") {
    return `destroying|awaitingCreate=${state.awaitingCreate ? "1" : "0"}`;
  }
  return state.phase;
}

/** Pure deterministic transition function `(state, input) -> next state + effect | rejection`. */
export function stepLazySandboxLifecycle(
  state: LazySandboxFsmState,
  input: { readonly type: "destroy_requested" },
): {
  readonly ok: true;
  readonly state: LazySandboxFsmState;
  readonly effect: LazySandboxFsmEffectFor<"destroy_requested">;
};
export function stepLazySandboxLifecycle<I extends LazySandboxFsmInput>(
  state: LazySandboxFsmState,
  input: I,
): LazySandboxFsmStepResult<LazySandboxFsmEffectFor<I["type"]>>;
export function stepLazySandboxLifecycle(
  state: LazySandboxFsmState,
  input: LazySandboxFsmInput,
): LazySandboxFsmStepResult {
  switch (state.phase) {
    case "idle":
      switch (input.type) {
        case "ensure_requested": {
          const nextGeneration = state.generation + 1;
          return {
            ok: true,
            state: { phase: "creating", generation: nextGeneration },
            effect: { type: "start_create", generation: nextGeneration },
          };
        }
        case "destroy_requested":
          return {
            ok: true,
            state: { phase: "destroying", generation: state.generation, awaitingCreate: false },
            effect: { type: "finalize_destroy" },
          };
        case "create_succeeded":
        case "create_failed":
        case "destroy_finished":
          return { ok: false, reason: "illegal_phase_transition", state };
      }

    case "creating":
      switch (input.type) {
        case "ensure_requested":
          return {
            ok: true,
            state,
            effect: { type: "join_create", generation: state.generation },
          };
        case "create_succeeded":
          if (input.generation !== state.generation) {
            return { ok: false, reason: "stale_generation", state };
          }
          return {
            ok: true,
            state: { phase: "ready", generation: state.generation },
            effect: { type: "enter_ready", generation: state.generation },
          };
        case "create_failed":
          if (input.generation !== state.generation) {
            return { ok: false, reason: "stale_generation", state };
          }
          return {
            ok: true,
            state: { phase: "idle", generation: state.generation },
            effect: { type: "rollback_create", generation: state.generation },
          };
        case "destroy_requested":
          return {
            ok: true,
            state: { phase: "destroying", generation: state.generation, awaitingCreate: true },
            effect: { type: "wait_create_then_destroy", generation: state.generation },
          };
        case "destroy_finished":
          return { ok: false, reason: "illegal_phase_transition", state };
      }

    case "ready":
      switch (input.type) {
        case "ensure_requested":
          return {
            ok: true,
            state,
            effect: { type: "use_ready", generation: state.generation },
          };
        case "destroy_requested":
          return {
            ok: true,
            state: { phase: "destroying", generation: state.generation, awaitingCreate: false },
            effect: { type: "destroy_instance", generation: state.generation },
          };
        case "create_succeeded":
        case "create_failed":
        case "destroy_finished":
          return { ok: false, reason: "illegal_phase_transition", state };
      }

    case "destroying":
      switch (input.type) {
        case "ensure_requested":
          return { ok: false, reason: "sandbox_destroyed", state };
        case "destroy_requested":
          return {
            ok: true,
            state,
            effect: { type: "join_destroy" },
          };
        case "create_succeeded":
          if (!state.awaitingCreate) {
            return { ok: false, reason: "illegal_phase_transition", state };
          }
          if (input.generation !== state.generation) {
            return { ok: false, reason: "stale_generation", state };
          }
          return {
            ok: true,
            state: { phase: "destroying", generation: state.generation, awaitingCreate: false },
            effect: { type: "destroy_instance", generation: state.generation },
          };
        case "create_failed":
          if (!state.awaitingCreate) {
            return { ok: false, reason: "illegal_phase_transition", state };
          }
          if (input.generation !== state.generation) {
            return { ok: false, reason: "stale_generation", state };
          }
          return {
            ok: true,
            state: { phase: "destroying", generation: state.generation, awaitingCreate: false },
            effect: { type: "finalize_destroy" },
          };
        case "destroy_finished":
          if (state.awaitingCreate) {
            return { ok: false, reason: "create_still_in_flight", state };
          }
          return {
            ok: true,
            state: { phase: "destroyed", generation: state.generation },
            effect: { type: "mark_destroyed" },
          };
      }

    case "destroyed":
      switch (input.type) {
        case "destroy_requested":
          return {
            ok: true,
            state,
            effect: { type: "noop_already_destroyed" },
          };
        case "ensure_requested":
        case "create_succeeded":
        case "create_failed":
        case "destroy_finished":
          return { ok: false, reason: "sandbox_destroyed", state };
      }
  }
}

/** Executable state invariant checker for `LazySandboxFsmState`. */
export function checkLazySandboxLifecycleInvariants(
  state: LazySandboxFsmState,
): LazySandboxInvariantViolation[] {
  const violations: LazySandboxInvariantViolation[] = [];
  const raw = state as unknown as Record<string, unknown>;

  if (!Number.isSafeInteger(state.generation) || state.generation < 0) {
    violations.push({
      code: "INVALID_GENERATION",
      message: `generation=${String(state.generation)} must be a non-negative safe integer`,
    });
  }

  switch (state.phase) {
    case "idle":
    case "destroyed":
      if (raw.awaitingCreate !== undefined) {
        violations.push({
          code: "UNEXPECTED_AWAITING_CREATE",
          message: `phase="${state.phase}" must not carry awaitingCreate`,
        });
      }
      break;
    case "creating":
    case "ready":
      if (raw.awaitingCreate !== undefined) {
        violations.push({
          code: "UNEXPECTED_AWAITING_CREATE",
          message: `phase="${state.phase}" must not carry awaitingCreate`,
        });
      }
      if (state.generation < 1) {
        violations.push({
          code: "ACTIVE_REQUIRES_GENERATION",
          message: `phase="${state.phase}" requires generation >= 1 (got ${state.generation})`,
        });
      }
      break;
    case "destroying":
      if (typeof state.awaitingCreate !== "boolean") {
        violations.push({
          code: "MISSING_AWAITING_CREATE",
          message: `phase="destroying" requires boolean awaitingCreate`,
        });
      }
      if (state.awaitingCreate && state.generation < 1) {
        violations.push({
          code: "AWAITING_CREATE_REQUIRES_GENERATION",
          message: `destroying(awaitingCreate=true) requires generation >= 1 (got ${state.generation})`,
        });
      }
      break;
  }

  return violations;
}

/** Executable transition invariant checker across `(before, input, result)`. */
export function checkLazySandboxLifecycleTransitionInvariants(
  before: LazySandboxFsmState,
  input: LazySandboxFsmInput,
  result: LazySandboxFsmStepResult,
): LazySandboxInvariantViolation[] {
  const violations: LazySandboxInvariantViolation[] = [];

  if (!result.ok) {
    if (result.state !== before) {
      violations.push({
        code: "REJECTED_MUTATED_STATE",
        message: `rejected ${input.type} must return the exact unchanged state reference`,
      });
    }
    if (input.type === "destroy_requested") {
      violations.push({
        code: "DESTROY_MUST_BE_IDEMPOTENT",
        message: `destroy_requested must never be rejected from phase="${before.phase}"`,
      });
    }
    return violations;
  }

  const after = result.state;
  violations.push(...checkLazySandboxLifecycleInvariants(after));

  if (after.generation < before.generation) {
    violations.push({
      code: "GENERATION_REGRESSION",
      message: `generation regressed (${before.generation} -> ${after.generation})`,
    });
  }

  const expectedGenIncrease = before.phase === "idle" && input.type === "ensure_requested" ? 1 : 0;
  if (after.generation !== before.generation + expectedGenIncrease) {
    violations.push({
      code: "GENERATION_DRIFT",
      message: `${before.phase} + ${input.type} changed generation ${before.generation} -> ${after.generation}`,
    });
  }

  if (before.phase === "destroyed" && after.phase !== "destroyed") {
    violations.push({
      code: "TERMINAL_RESURRECTION",
      message: `destroyed phase cannot transition to "${after.phase}"`,
    });
  }

  if (before.phase === "destroying" && after.phase !== "destroying" && after.phase !== "destroyed") {
    violations.push({
      code: "DESTROYING_RESURRECTION",
      message: `destroying phase cannot transition to "${after.phase}"`,
    });
  }

  if (
    before.phase === "destroying"
    && before.awaitingCreate
    && after.phase === "destroyed"
  ) {
    violations.push({
      code: "DESTROYED_BEFORE_CREATE_SETTLED",
      message: `cannot enter destroyed while awaitingCreate is still true`,
    });
  }

  if (
    before.phase === "destroying"
    && before.awaitingCreate
    && input.type === "create_succeeded"
    && result.effect.type !== "destroy_instance"
  ) {
    violations.push({
      code: "LEAKED_RACED_INSTANCE",
      message: `create_succeeded during destroying must emit destroy_instance (got ${result.effect.type})`,
    });
  }

  if (
    before.phase === "creating"
    && input.type === "create_failed"
    && after.phase !== "idle"
  ) {
    violations.push({
      code: "POISONED_AFTER_CREATE_FAILURE",
      message: `create_failed from creating must roll back to idle (got ${after.phase})`,
    });
  }

  return violations;
}
