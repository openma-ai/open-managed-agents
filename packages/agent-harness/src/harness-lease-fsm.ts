/**
 * Pure Sans-I/O explicit monotonic-generation FSM for `HarnessLease`.
 * Zero I/O, zero async/await, zero clocks, zero RNG, zero runtime globals.
 *
 * Models:
 *   - Phases: `empty | active | replacing(stage: "disposing_old" | "creating") | disposed`
 *   - Monotonic `generation` fence: every new replacement or non-idempotent disposal
 *     strictly increments `generation`, preventing stale async `resolve()` completions
 *     from installing zombie harnesses or clobbering newer bindings.
 *   - `disposed` (entered via `begin_dispose("destroy")`) is absorbing: once entered,
 *     no subsequent `resolve()` can install or create a harness, and any late
 *     `commit_resolve` emits `dispose_obsolete("destroy")`.
 */

import type { HarnessDisposeReason } from "./interface";

export type HarnessLeaseReplacingStage = "disposing_old" | "creating";

export type HarnessLeaseFsmState =
  | { readonly phase: "empty"; readonly generation: number }
  | { readonly phase: "active"; readonly generation: number; readonly key: string }
  | {
      readonly phase: "replacing";
      readonly generation: number;
      readonly targetKey: string;
      readonly stage: HarnessLeaseReplacingStage;
    }
  | { readonly phase: "disposed"; readonly generation: number };

export type HarnessLeaseInput =
  | { readonly type: "begin_resolve"; readonly key: string }
  | { readonly type: "old_disposed"; readonly generation: number }
  | { readonly type: "commit_resolve"; readonly generation: number; readonly key: string }
  | { readonly type: "resolve_failed"; readonly generation: number }
  | { readonly type: "begin_dispose"; readonly reason: HarnessDisposeReason };

export type HarnessLeaseEffect =
  | { readonly type: "reuse_active"; readonly generation: number; readonly key: string }
  | { readonly type: "join_replacing"; readonly generation: number; readonly key: string }
  | {
      readonly type: "start_replace";
      readonly generation: number;
      readonly key: string;
      readonly disposeActive: boolean;
      readonly disposeReason?: "replace";
    }
  | { readonly type: "create_harness"; readonly generation: number; readonly key: string }
  | { readonly type: "install_active"; readonly generation: number; readonly key: string }
  | {
      readonly type: "dispose_active";
      readonly generation: number;
      readonly reason: HarnessDisposeReason;
    }
  | {
      readonly type: "dispose_obsolete";
      readonly generation: number;
      readonly reason: "replace" | "destroy";
    };

export type HarnessLeaseRejectionReason =
  | "disposed"
  | "stale_generation"
  | "invalid_stage";

export type HarnessLeaseStepResult =
  | {
      readonly ok: true;
      readonly state: HarnessLeaseFsmState;
      readonly effects: readonly HarnessLeaseEffect[];
    }
  | {
      readonly ok: false;
      readonly reason: HarnessLeaseRejectionReason;
      readonly state: HarnessLeaseFsmState;
      readonly effects: readonly HarnessLeaseEffect[];
    };

export interface HarnessLeaseInvariantViolation {
  readonly code: string;
  readonly message: string;
}

export function initialHarnessLeaseFsmState(): HarnessLeaseFsmState {
  return { phase: "empty", generation: 0 };
}

/**
 * Pure deterministic transition function for `HarnessLease`.
 * Handles every `(state, input)` pair without I/O or side effects.
 */
export function stepHarnessLease(
  state: HarnessLeaseFsmState,
  input: HarnessLeaseInput,
): HarnessLeaseStepResult {
  switch (input.type) {
    case "begin_resolve": {
      switch (state.phase) {
        case "disposed":
          return { ok: false, reason: "disposed", state, effects: [] };
        case "empty": {
          const generation = state.generation + 1;
          return {
            ok: true,
            state: {
              phase: "replacing",
              generation,
              targetKey: input.key,
              stage: "disposing_old",
            },
            effects: [
              {
                type: "start_replace",
                generation,
                key: input.key,
                disposeActive: false,
              },
            ],
          };
        }
        case "active": {
          if (state.key === input.key) {
            return {
              ok: true,
              state,
              effects: [{ type: "reuse_active", generation: state.generation, key: state.key }],
            };
          }
          const generation = state.generation + 1;
          return {
            ok: true,
            state: {
              phase: "replacing",
              generation,
              targetKey: input.key,
              stage: "disposing_old",
            },
            effects: [
              {
                type: "start_replace",
                generation,
                key: input.key,
                disposeActive: true,
                disposeReason: "replace",
              },
            ],
          };
        }
        case "replacing": {
          if (state.targetKey === input.key) {
            return {
              ok: true,
              state,
              effects: [
                { type: "join_replacing", generation: state.generation, key: state.targetKey },
              ],
            };
          }
          const generation = state.generation + 1;
          return {
            ok: true,
            state: {
              phase: "replacing",
              generation,
              targetKey: input.key,
              stage: "disposing_old",
            },
            effects: [
              {
                type: "start_replace",
                generation,
                key: input.key,
                disposeActive: false,
              },
            ],
          };
        }
      }
    }

    case "old_disposed": {
      if (state.phase === "disposed") {
        return { ok: false, reason: "disposed", state, effects: [] };
      }
      if (state.phase !== "replacing" || state.generation !== input.generation) {
        return { ok: false, reason: "stale_generation", state, effects: [] };
      }
      if (state.stage !== "disposing_old") {
        return { ok: false, reason: "invalid_stage", state, effects: [] };
      }
      return {
        ok: true,
        state: {
          phase: "replacing",
          generation: state.generation,
          targetKey: state.targetKey,
          stage: "creating",
        },
        effects: [
          {
            type: "create_harness",
            generation: state.generation,
            key: state.targetKey,
          },
        ],
      };
    }

    case "commit_resolve": {
      if (state.phase === "disposed") {
        return {
          ok: false,
          reason: "disposed",
          state,
          effects: [{ type: "dispose_obsolete", generation: input.generation, reason: "destroy" }],
        };
      }
      if (
        state.phase !== "replacing"
        || state.generation !== input.generation
        || state.targetKey !== input.key
      ) {
        return {
          ok: false,
          reason: "stale_generation",
          state,
          effects: [{ type: "dispose_obsolete", generation: input.generation, reason: "replace" }],
        };
      }
      if (state.stage !== "creating") {
        return {
          ok: false,
          reason: "invalid_stage",
          state,
          effects: [{ type: "dispose_obsolete", generation: input.generation, reason: "replace" }],
        };
      }
      return {
        ok: true,
        state: {
          phase: "active",
          generation: state.generation,
          key: state.targetKey,
        },
        effects: [
          {
            type: "install_active",
            generation: state.generation,
            key: state.targetKey,
          },
        ],
      };
    }

    case "resolve_failed": {
      if (state.phase === "disposed") {
        return { ok: false, reason: "disposed", state, effects: [] };
      }
      if (state.phase !== "replacing" || state.generation !== input.generation) {
        return { ok: false, reason: "stale_generation", state, effects: [] };
      }
      return {
        ok: true,
        state: { phase: "empty", generation: state.generation },
        effects: [],
      };
    }

    case "begin_dispose": {
      if (state.phase === "disposed") {
        return { ok: true, state, effects: [] };
      }
      const nextGeneration = state.generation + 1;
      const nextState: HarnessLeaseFsmState =
        input.reason === "destroy"
          ? { phase: "disposed", generation: nextGeneration }
          : { phase: "empty", generation: nextGeneration };
      const effects: HarnessLeaseEffect[] =
        state.phase === "active"
          ? [{ type: "dispose_active", generation: state.generation, reason: input.reason }]
          : [];
      return { ok: true, state: nextState, effects };
    }
  }
}

/** Executable state invariant checker for `HarnessLeaseFsmState`. */
export function checkHarnessLeaseInvariants(
  state: HarnessLeaseFsmState,
): HarnessLeaseInvariantViolation[] {
  const violations: HarnessLeaseInvariantViolation[] = [];
  const raw = state as unknown as Record<string, unknown>;

  if (!Number.isSafeInteger(state.generation) || state.generation < 0) {
    violations.push({
      code: "LEASE-INV-GEN",
      message: `generation=${state.generation} must be a non-negative safe integer`,
    });
  }

  switch (state.phase) {
    case "empty": {
      if (raw.key !== undefined || raw.targetKey !== undefined || raw.stage !== undefined) {
        violations.push({
          code: "LEASE-INV-EMPTY-SHAPE",
          message: `empty state must not carry key, targetKey, or stage`,
        });
      }
      break;
    }
    case "active": {
      if (state.generation < 1) {
        violations.push({
          code: "LEASE-INV-ACTIVE-GEN",
          message: `active state requires generation >= 1, got ${state.generation}`,
        });
      }
      if (typeof state.key !== "string") {
        violations.push({
          code: "LEASE-INV-ACTIVE-KEY",
          message: `active state requires string key`,
        });
      }
      if (raw.targetKey !== undefined || raw.stage !== undefined) {
        violations.push({
          code: "LEASE-INV-ACTIVE-SHAPE",
          message: `active state must not carry targetKey or stage`,
        });
      }
      break;
    }
    case "replacing": {
      if (state.generation < 1) {
        violations.push({
          code: "LEASE-INV-REPLACING-GEN",
          message: `replacing state requires generation >= 1, got ${state.generation}`,
        });
      }
      if (typeof state.targetKey !== "string") {
        violations.push({
          code: "LEASE-INV-REPLACING-KEY",
          message: `replacing state requires string targetKey`,
        });
      }
      if (state.stage !== "disposing_old" && state.stage !== "creating") {
        violations.push({
          code: "LEASE-INV-REPLACING-STAGE",
          message: `replacing state has invalid stage "${String(state.stage)}"`,
        });
      }
      if (raw.key !== undefined) {
        violations.push({
          code: "LEASE-INV-REPLACING-SHAPE",
          message: `replacing state must not carry active key`,
        });
      }
      break;
    }
    case "disposed": {
      if (state.generation < 1) {
        violations.push({
          code: "LEASE-INV-DISPOSED-GEN",
          message: `disposed state requires generation >= 1, got ${state.generation}`,
        });
      }
      if (raw.key !== undefined || raw.targetKey !== undefined || raw.stage !== undefined) {
        violations.push({
          code: "LEASE-INV-DISPOSED-SHAPE",
          message: `disposed state must not carry key, targetKey, or stage`,
        });
      }
      break;
    }
  }

  return violations;
}

/** Executable transition invariant checker for `(before, input, result)`. */
export function checkHarnessLeaseTransitionInvariants(
  before: HarnessLeaseFsmState,
  input: HarnessLeaseInput,
  result: HarnessLeaseStepResult,
): HarnessLeaseInvariantViolation[] {
  const violations = checkHarnessLeaseInvariants(result.state);

  if (result.state.generation < before.generation) {
    violations.push({
      code: "LEASE-INV-GEN-MONOTONIC",
      message: `generation regressed from ${before.generation} to ${result.state.generation}`,
    });
  }

  if (before.phase === "disposed") {
    if (result.state.phase !== "disposed" || result.state.generation !== before.generation) {
      violations.push({
        code: "LEASE-INV-DISPOSED-ABSORBING",
        message: `disposed state must be absorbing; transitioned to ${result.state.phase}(${result.state.generation})`,
      });
    }
    if (input.type === "begin_resolve" && (result.ok || result.reason !== "disposed")) {
      violations.push({
        code: "LEASE-INV-NO-RESOLVE-AFTER-DISPOSE",
        message: `begin_resolve after dispose("destroy") must fail with reason="disposed"`,
      });
    }
    if (input.type === "old_disposed" && (result.ok || result.effects.length > 0)) {
      violations.push({
        code: "LEASE-INV-NO-CREATE-AFTER-DISPOSE",
        message: `old_disposed after dispose("destroy") must not create a harness`,
      });
    }
  }

  if (input.type === "commit_resolve" && !result.ok) {
    const expectedReason = before.phase === "disposed" ? "destroy" : "replace";
    const disposesObsolete = result.effects.some(
      (effect) =>
        effect.type === "dispose_obsolete"
        && effect.generation === input.generation
        && effect.reason === expectedReason,
    );
    if (!disposesObsolete) {
      violations.push({
        code: "LEASE-INV-NO-ZOMBIE-LEAK",
        message: `rejected commit_resolve must emit dispose_obsolete(reason="${expectedReason}")`,
      });
    }
  }

  const installsActive = result.effects.some((effect) => effect.type === "install_active");
  if (installsActive) {
    const allowed =
      before.phase === "replacing"
      && before.stage === "creating"
      && input.type === "commit_resolve"
      && input.generation === before.generation
      && input.key === before.targetKey;
    if (!allowed) {
      violations.push({
        code: "LEASE-INV-INSTALL-GUARD",
        message: `install_active emitted from illegal precondition ${before.phase} on ${input.type}`,
      });
    }
  }

  const disposesActive = result.effects.some(
    (effect) =>
      effect.type === "dispose_active"
      || (effect.type === "start_replace" && effect.disposeActive),
  );
  if (disposesActive && before.phase !== "active") {
    violations.push({
      code: "LEASE-INV-SINGLE-DISPOSE",
      message: `active harness disposal emitted when phase=${before.phase}`,
    });
  }

  return violations;
}

/** Canonical discrete state key for bounded BFS exploration (omits unbounded generation counter). */
export function hashHarnessLeaseDiscreteState(state: HarnessLeaseFsmState): string {
  switch (state.phase) {
    case "empty":
      return "empty";
    case "active":
      return `active:${state.key}`;
    case "replacing":
      return `replacing:${state.targetKey}:${state.stage}`;
    case "disposed":
      return "disposed";
  }
}
