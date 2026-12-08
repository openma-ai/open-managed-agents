/**
 * Pure Sans-I/O explicit FSM for `SessionRegistry` lifecycle and per-session slot state.
 * Zero I/O, zero async/await, zero clocks, zero RNG, zero runtime globals.
 *
 * Models:
 *   - Registry phases: `open | shutting_down | closed` (monotonic; `closed` is absorbing).
 *   - Per-session slot phases: `building { buildId, sandboxAllocated } | rolling_back { buildId } | ready { buildId } | tearing_down { buildId }`.
 *   - Monotonic `nextBuildId` fencing so stale async completions can never clobber a newer slot.
 */

export type SessionRegistryPhase = "open" | "shutting_down" | "closed";

export type SessionRegistrySlotState =
  | {
      readonly phase: "building";
      readonly buildId: number;
      readonly sandboxAllocated: boolean;
    }
  | {
      readonly phase: "rolling_back";
      readonly buildId: number;
    }
  | {
      readonly phase: "ready";
      readonly buildId: number;
    }
  | {
      readonly phase: "tearing_down";
      readonly buildId: number;
    };

export interface SessionRegistryFsmState {
  readonly phase: SessionRegistryPhase;
  /** Strictly monotonic build attempt counter; fences stale async completions. */
  readonly nextBuildId: number;
  /** Active session slots keyed by sessionId. */
  readonly slots: Readonly<Record<string, SessionRegistrySlotState>>;
}

export type SessionRegistryInput =
  | { readonly type: "get_or_create"; readonly sessionId: string }
  | { readonly type: "sandbox_acquired"; readonly sessionId: string; readonly buildId: number }
  | { readonly type: "build_succeeded"; readonly sessionId: string; readonly buildId: number }
  | { readonly type: "build_failed"; readonly sessionId: string; readonly buildId: number }
  | { readonly type: "rollback_completed"; readonly sessionId: string; readonly buildId: number }
  | { readonly type: "begin_shutdown" }
  | { readonly type: "teardown_completed"; readonly sessionId: string; readonly buildId: number };

export type SessionRegistryEffect =
  | { readonly type: "start_build"; readonly sessionId: string; readonly buildId: number }
  | { readonly type: "join_building"; readonly sessionId: string; readonly buildId: number }
  | { readonly type: "reuse_ready"; readonly sessionId: string; readonly buildId: number }
  | { readonly type: "continue_provision"; readonly sessionId: string; readonly buildId: number }
  | { readonly type: "commit_ready"; readonly sessionId: string; readonly buildId: number }
  | {
      readonly type: "destroy_sandbox";
      readonly sessionId: string;
      readonly buildId: number;
      readonly reason: "build_failed" | "shutdown";
    }
  | { readonly type: "evict_slot"; readonly sessionId: string; readonly buildId: number }
  | { readonly type: "teardown_ready"; readonly sessionId: string; readonly buildId: number };

export type SessionRegistryRejectionReason =
  | "registry_not_open"
  | "stale_build"
  | "invalid_slot_phase";

export type SessionRegistryStepResult =
  | {
      readonly ok: true;
      readonly state: SessionRegistryFsmState;
      readonly effects: readonly SessionRegistryEffect[];
    }
  | {
      readonly ok: false;
      readonly reason: SessionRegistryRejectionReason;
      readonly state: SessionRegistryFsmState;
      readonly effects: readonly SessionRegistryEffect[];
    };

export interface SessionRegistryInvariantViolation {
  readonly code: string;
  readonly message: string;
}

const PHASE_ORDER: Readonly<Record<SessionRegistryPhase, number>> = {
  open: 0,
  shutting_down: 1,
  closed: 2,
};

export function initialSessionRegistryFsmState(): SessionRegistryFsmState {
  return {
    phase: "open",
    nextBuildId: 1,
    slots: {},
  };
}

function withSlot(
  state: SessionRegistryFsmState,
  sessionId: string,
  slot: SessionRegistrySlotState,
  nextBuildId: number = state.nextBuildId,
): SessionRegistryFsmState {
  return {
    phase: state.phase,
    nextBuildId,
    slots: {
      ...state.slots,
      [sessionId]: slot,
    },
  };
}

function withoutSlot(
  state: SessionRegistryFsmState,
  sessionId: string,
): SessionRegistryFsmState {
  const nextSlots: Record<string, SessionRegistrySlotState> = {};
  let remaining = 0;
  for (const key of Object.keys(state.slots)) {
    if (key === sessionId) continue;
    nextSlots[key] = state.slots[key]!;
    remaining += 1;
  }
  const nextPhase: SessionRegistryPhase =
    state.phase === "shutting_down" && remaining === 0 ? "closed" : state.phase;
  return {
    phase: nextPhase,
    nextBuildId: state.nextBuildId,
    slots: nextSlots,
  };
}

function reject(
  state: SessionRegistryFsmState,
  reason: SessionRegistryRejectionReason,
): SessionRegistryStepResult {
  return { ok: false, reason, state, effects: [] };
}

/**
 * Pure deterministic transition function for `SessionRegistry`.
 * Handles every `(state, input)` pair without I/O or side effects.
 */
export function stepSessionRegistry(
  state: SessionRegistryFsmState,
  input: SessionRegistryInput,
): SessionRegistryStepResult {
  switch (input.type) {
    case "get_or_create": {
      if (state.phase !== "open") {
        return reject(state, "registry_not_open");
      }
      const existing = state.slots[input.sessionId];
      if (existing === undefined) {
        const buildId = state.nextBuildId;
        const nextState = withSlot(
          state,
          input.sessionId,
          { phase: "building", buildId, sandboxAllocated: false },
          buildId + 1,
        );
        return {
          ok: true,
          state: nextState,
          effects: [{ type: "start_build", sessionId: input.sessionId, buildId }],
        };
      }
      switch (existing.phase) {
        case "building":
        case "rolling_back":
          return {
            ok: true,
            state,
            effects: [{ type: "join_building", sessionId: input.sessionId, buildId: existing.buildId }],
          };
        case "ready":
          return {
            ok: true,
            state,
            effects: [{ type: "reuse_ready", sessionId: input.sessionId, buildId: existing.buildId }],
          };
        case "tearing_down":
          return reject(state, "invalid_slot_phase");
      }
    }

    case "sandbox_acquired": {
      const slot = state.slots[input.sessionId];
      if (!slot || slot.buildId !== input.buildId) {
        return reject(state, "stale_build");
      }
      if (slot.phase !== "building" || slot.sandboxAllocated) {
        return reject(state, "invalid_slot_phase");
      }
      if (state.phase === "open") {
        return {
          ok: true,
          state: withSlot(state, input.sessionId, {
            phase: "building",
            buildId: input.buildId,
            sandboxAllocated: true,
          }),
          effects: [{ type: "continue_provision", sessionId: input.sessionId, buildId: input.buildId }],
        };
      }
      if (state.phase === "shutting_down") {
        return {
          ok: true,
          state: withSlot(state, input.sessionId, {
            phase: "rolling_back",
            buildId: input.buildId,
          }),
          effects: [
            {
              type: "destroy_sandbox",
              sessionId: input.sessionId,
              buildId: input.buildId,
              reason: "shutdown",
            },
          ],
        };
      }
      return reject(state, "registry_not_open");
    }

    case "build_succeeded": {
      const slot = state.slots[input.sessionId];
      if (!slot || slot.buildId !== input.buildId) {
        return reject(state, "stale_build");
      }
      if (slot.phase !== "building" || !slot.sandboxAllocated) {
        return reject(state, "invalid_slot_phase");
      }
      if (state.phase === "open") {
        return {
          ok: true,
          state: withSlot(state, input.sessionId, {
            phase: "ready",
            buildId: input.buildId,
          }),
          effects: [{ type: "commit_ready", sessionId: input.sessionId, buildId: input.buildId }],
        };
      }
      if (state.phase === "shutting_down") {
        return {
          ok: true,
          state: withSlot(state, input.sessionId, {
            phase: "rolling_back",
            buildId: input.buildId,
          }),
          effects: [
            {
              type: "destroy_sandbox",
              sessionId: input.sessionId,
              buildId: input.buildId,
              reason: "shutdown",
            },
          ],
        };
      }
      return reject(state, "registry_not_open");
    }

    case "build_failed": {
      const slot = state.slots[input.sessionId];
      if (!slot || slot.buildId !== input.buildId) {
        return reject(state, "stale_build");
      }
      if (slot.phase !== "building") {
        return reject(state, "invalid_slot_phase");
      }
      if (slot.sandboxAllocated) {
        return {
          ok: true,
          state: withSlot(state, input.sessionId, {
            phase: "rolling_back",
            buildId: input.buildId,
          }),
          effects: [
            {
              type: "destroy_sandbox",
              sessionId: input.sessionId,
              buildId: input.buildId,
              reason: "build_failed",
            },
          ],
        };
      }
      return {
        ok: true,
        state: withoutSlot(state, input.sessionId),
        effects: [{ type: "evict_slot", sessionId: input.sessionId, buildId: input.buildId }],
      };
    }

    case "rollback_completed": {
      const slot = state.slots[input.sessionId];
      if (!slot || slot.buildId !== input.buildId) {
        return reject(state, "stale_build");
      }
      if (slot.phase !== "rolling_back") {
        return reject(state, "invalid_slot_phase");
      }
      return {
        ok: true,
        state: withoutSlot(state, input.sessionId),
        effects: [{ type: "evict_slot", sessionId: input.sessionId, buildId: input.buildId }],
      };
    }

    case "begin_shutdown": {
      if (state.phase === "shutting_down" || state.phase === "closed") {
        return { ok: true, state, effects: [] };
      }
      const sessionIds = Object.keys(state.slots).sort();
      if (sessionIds.length === 0) {
        return {
          ok: true,
          state: {
            phase: "closed",
            nextBuildId: state.nextBuildId,
            slots: {},
          },
          effects: [],
        };
      }
      const nextSlots: Record<string, SessionRegistrySlotState> = {};
      const effects: SessionRegistryEffect[] = [];
      for (const sessionId of sessionIds) {
        const slot = state.slots[sessionId]!;
        if (slot.phase === "ready") {
          nextSlots[sessionId] = { phase: "tearing_down", buildId: slot.buildId };
          effects.push({ type: "teardown_ready", sessionId, buildId: slot.buildId });
        } else {
          nextSlots[sessionId] = slot;
        }
      }
      return {
        ok: true,
        state: {
          phase: "shutting_down",
          nextBuildId: state.nextBuildId,
          slots: nextSlots,
        },
        effects,
      };
    }

    case "teardown_completed": {
      const slot = state.slots[input.sessionId];
      if (!slot || slot.buildId !== input.buildId) {
        return reject(state, "stale_build");
      }
      if (slot.phase !== "tearing_down") {
        return reject(state, "invalid_slot_phase");
      }
      return {
        ok: true,
        state: withoutSlot(state, input.sessionId),
        effects: [{ type: "evict_slot", sessionId: input.sessionId, buildId: input.buildId }],
      };
    }
  }
}

/** Executable state invariant checker for `SessionRegistryFsmState`. */
export function checkSessionRegistryInvariants(
  state: SessionRegistryFsmState,
): SessionRegistryInvariantViolation[] {
  const violations: SessionRegistryInvariantViolation[] = [];

  if (!Number.isSafeInteger(state.nextBuildId) || state.nextBuildId < 1) {
    violations.push({
      code: "REG-INV-BUILD-ID",
      message: `nextBuildId=${state.nextBuildId} must be a positive safe integer`,
    });
  }

  const slotEntries = Object.entries(state.slots);
  const seenBuildIds = new Set<number>();

  if (state.phase === "closed" && slotEntries.length > 0) {
    violations.push({
      code: "REG-INV-CLOSED-EMPTY",
      message: `phase="closed" must have zero slots, found ${slotEntries.length}`,
    });
  }

  if (state.phase === "shutting_down" && slotEntries.length === 0) {
    violations.push({
      code: "REG-INV-SHUTTING-DOWN-NONEMPTY",
      message: `phase="shutting_down" must transition to "closed" once all slots are drained`,
    });
  }

  for (const [sessionId, slot] of slotEntries) {
    if (!Number.isSafeInteger(slot.buildId) || slot.buildId < 1 || slot.buildId >= state.nextBuildId) {
      violations.push({
        code: "REG-INV-SLOT-BUILD-ID",
        message: `slot "${sessionId}" buildId=${slot.buildId} must satisfy 1 <= buildId < nextBuildId (${state.nextBuildId})`,
      });
    }
    if (seenBuildIds.has(slot.buildId)) {
      violations.push({
        code: "REG-INV-UNIQUE-BUILD-ID",
        message: `duplicate buildId=${slot.buildId} across slots`,
      });
    }
    seenBuildIds.add(slot.buildId);

    const raw = slot as unknown as Record<string, unknown>;
    if (slot.phase === "building") {
      if (typeof slot.sandboxAllocated !== "boolean") {
        violations.push({
          code: "REG-INV-SLOT-SHAPE",
          message: `building slot "${sessionId}" must declare boolean sandboxAllocated`,
        });
      }
    } else if (raw.sandboxAllocated !== undefined) {
      violations.push({
        code: "REG-INV-SLOT-SHAPE",
        message: `${slot.phase} slot "${sessionId}" must not carry sandboxAllocated`,
      });
    }

    if (state.phase === "open" && slot.phase === "tearing_down") {
      violations.push({
        code: "REG-INV-OPEN-NO-TEARDOWN",
        message: `open registry must not hold tearing_down slot "${sessionId}"`,
      });
    }

    if (state.phase === "shutting_down" && slot.phase === "ready") {
      violations.push({
        code: "REG-INV-SHUTDOWN-NO-READY",
        message: `shutting_down registry must not hold ready slot "${sessionId}"`,
      });
    }
  }

  return violations;
}

/** Executable transition invariant checker for `(before, input, result)`. */
export function checkSessionRegistryTransitionInvariants(
  before: SessionRegistryFsmState,
  input: SessionRegistryInput,
  result: SessionRegistryStepResult,
): SessionRegistryInvariantViolation[] {
  const violations = checkSessionRegistryInvariants(result.state);

  if (PHASE_ORDER[result.state.phase] < PHASE_ORDER[before.phase]) {
    violations.push({
      code: "REG-INV-PHASE-MONOTONIC",
      message: `registry phase regressed from ${before.phase} to ${result.state.phase}`,
    });
  }

  const startedBuild = result.effects.some((effect) => effect.type === "start_build");
  const expectedNextBuildId = startedBuild ? before.nextBuildId + 1 : before.nextBuildId;
  if (result.state.nextBuildId !== expectedNextBuildId) {
    violations.push({
      code: "REG-INV-BUILD-ID-STEP",
      message: `nextBuildId transitioned ${before.nextBuildId} -> ${result.state.nextBuildId}, expected ${expectedNextBuildId}`,
    });
  }

  if (before.phase !== "open" && input.type === "get_or_create") {
    if (result.ok || result.reason !== "registry_not_open" || result.effects.length !== 0) {
      violations.push({
        code: "REG-INV-ADMISSION-CLOSED",
        message: `get_or_create must reject with registry_not_open when phase=${before.phase}`,
      });
    }
  }

  if (input.type === "build_failed" && result.ok) {
    const prevSlot = before.slots[input.sessionId];
    if (prevSlot?.phase === "building" && prevSlot.sandboxAllocated) {
      const destroys = result.effects.some(
        (effect) =>
          effect.type === "destroy_sandbox"
          && effect.sessionId === input.sessionId
          && effect.buildId === input.buildId
          && effect.reason === "build_failed",
      );
      if (!destroys || result.state.slots[input.sessionId]?.phase !== "rolling_back") {
        violations.push({
          code: "REG-INV-NO-SANDBOX-LEAK",
          message: `build_failed with allocated sandbox must enter rolling_back and emit destroy_sandbox`,
        });
      }
    }
    if (prevSlot?.phase === "building" && !prevSlot.sandboxAllocated) {
      if (result.state.slots[input.sessionId] !== undefined) {
        violations.push({
          code: "REG-INV-NO-POISON",
          message: `build_failed before sandbox allocation must evict failed slot immediately`,
        });
      }
    }
  }

  if (
    before.phase === "shutting_down"
    && (input.type === "sandbox_acquired" || input.type === "build_succeeded")
    && result.ok
  ) {
    const destroys = result.effects.some(
      (effect) =>
        effect.type === "destroy_sandbox"
        && effect.sessionId === input.sessionId
        && effect.buildId === input.buildId
        && effect.reason === "shutdown",
    );
    if (!destroys || result.state.slots[input.sessionId]?.phase !== "rolling_back") {
      violations.push({
        code: "REG-INV-SHUTDOWN-ABORT-BUILD",
        message: `${input.type} during shutting_down must enter rolling_back and destroy sandbox`,
      });
    }
  }

  return violations;
}

/** Canonical discrete state key for bounded BFS exploration (normalizes buildIds while preserving slot phases). */
export function hashSessionRegistryDiscreteState(state: SessionRegistryFsmState): string {
  const parts = Object.keys(state.slots)
    .sort()
    .map((sessionId) => {
      const slot = state.slots[sessionId]!;
      return slot.phase === "building"
        ? `${sessionId}:building(${slot.sandboxAllocated ? "1" : "0"})`
        : `${sessionId}:${slot.phase}`;
    });
  return `${state.phase}|[${parts.join(",")}]`;
}
