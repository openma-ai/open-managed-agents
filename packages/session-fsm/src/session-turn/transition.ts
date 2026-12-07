import type { StepResult } from "../types";
import type { SessionTurnEffect } from "./effect";
import type { SessionTurnInput } from "./input";
import type { PendingTurnOp, PersistFollowupPhase, SessionTurnState } from "./state";

export type SessionTurnRejectionReason =
  | "terminated"
  | "invalid_phase"
  | "stale_fence"
  | "stale_op"
  | "already_idle"
  | "already_terminated"
  | "invalid_counts";

function ok(
  state: SessionTurnState,
  effects: readonly SessionTurnEffect[],
): StepResult<SessionTurnState, SessionTurnEffect, SessionTurnRejectionReason> {
  return { ok: true, state, effects };
}

function reject(
  state: SessionTurnState,
  reason: SessionTurnRejectionReason,
): StepResult<SessionTurnState, SessionTurnEffect, SessionTurnRejectionReason> {
  return { ok: false, reason, state };
}

function beginPersist(
  state: SessionTurnState,
  reason: Extract<SessionTurnEffect, { type: "persist_events" }>["reason"],
  nextPhaseAfterPersist: PersistFollowupPhase,
  patch: Partial<Omit<SessionTurnState, "pendingOp" | "pendingPersist" | "opSeq">> = {},
): StepResult<SessionTurnState, SessionTurnEffect, SessionTurnRejectionReason> {
  const nextOpSeq = state.opSeq + 1;
  const fenceGeneration = patch.fenceGeneration ?? state.fenceGeneration;
  const pendingOp: PendingTurnOp = {
    opId: nextOpSeq,
    kind: "persist",
    fenceGeneration,
    nextPhaseAfterPersist,
    nextReadyKindAfterSettle: nextPhaseAfterPersist === "calling_model" ? "model" : "none",
  };
  return ok(
    {
      ...state,
      ...patch,
      opSeq: nextOpSeq,
      pendingPersist: true,
      pendingOp,
    },
    [{ type: "persist_events", opId: nextOpSeq, fenceGeneration, reason }],
  );
}

/**
 * Pure Persist-Before-Effect step function for single-turn session orchestration.
 * Guarantees INV-S4 (Persist-Before-Effect & fence exclusivity), INV-S6 (bounded
 * outcome iterations), and INV-L3 (deadlock-free convergence to idle/terminated).
 */
export function stepSessionTurn(
  state: SessionTurnState,
  input: SessionTurnInput,
): StepResult<SessionTurnState, SessionTurnEffect, SessionTurnRejectionReason> {
  if (state.phase === "terminated") {
    return reject(state, input.type === "terminate_requested" ? "already_terminated" : "terminated");
  }

  switch (input.type) {
    case "turn_begin": {
      if (state.phase !== "idle" || state.pendingPersist || state.pendingOp !== null) {
        return reject(state, "invalid_phase");
      }
      if (!Number.isInteger(input.fenceGeneration) || input.fenceGeneration <= state.fenceGeneration) {
        return reject(state, "stale_fence");
      }
      return beginPersist(state, "turn_start", "preflight", {
        phase: "preflight",
        fenceGeneration: input.fenceGeneration,
        openWorkerCalls: 0,
        openClientCalls: 0,
        budgetExhausted: false,
        interruptPending: false,
        outcomeActive: input.outcomeActive ?? state.outcomeActive,
      });
    }

    case "lease_lost": {
      if (input.fenceGeneration !== state.fenceGeneration) {
        return reject(state, "stale_fence");
      }
      if (state.phase === "idle") {
        return reject(state, "already_idle");
      }
      return ok(
        {
          ...state,
          phase: "idle",
          pendingOp: null,
          pendingPersist: false,
          openWorkerCalls: 0,
          openClientCalls: 0,
          interruptPending: false,
        },
        [],
      );
    }

    case "terminate_requested": {
      return ok(
        {
          ...state,
          phase: "terminated",
          pendingOp: null,
          pendingPersist: false,
          openWorkerCalls: 0,
          openClientCalls: 0,
          interruptPending: false,
          outcomeActive: false,
        },
        [],
      );
    }

    case "interrupt_requested": {
      if (state.phase === "idle") {
        return reject(state, "already_idle");
      }
      if (state.phase === "settling") {
        if (state.interruptPending) {
          return reject(state, "invalid_phase");
        }
        return ok({ ...state, interruptPending: true }, []);
      }
      // Transition any active/awaiting phase into Persist-Before-Effect settle.
      return beginPersist(state, "turn_idle", "settling", {
        phase: "settling",
        openWorkerCalls: 0,
        openClientCalls: 0,
        interruptPending: true,
        outcomeActive: false,
      });
    }

    case "budget_exhausted": {
      if (state.phase === "idle" || state.phase === "settling" || state.budgetExhausted) {
        return reject(state, state.phase === "idle" ? "already_idle" : "invalid_phase");
      }
      return beginPersist(state, "turn_idle", "settling", {
        phase: "settling",
        openWorkerCalls: 0,
        openClientCalls: 0,
        budgetExhausted: true,
        outcomeActive: false,
      });
    }

    case "persist_committed": {
      if (!state.pendingPersist || state.pendingOp === null || state.pendingOp.kind !== "persist") {
        return reject(state, "invalid_phase");
      }
      if (input.fenceGeneration !== state.fenceGeneration) {
        return reject(state, "stale_fence");
      }
      if (input.opId !== state.pendingOp.opId) {
        return reject(state, "stale_op");
      }

      const target = state.pendingOp.nextPhaseAfterPersist ?? "idle";
      const opSeq = state.opSeq + 1;
      const fg = state.fenceGeneration;

      switch (target) {
        case "preflight":
          return ok(
            {
              ...state,
              phase: "preflight",
              opSeq,
              pendingPersist: false,
              pendingOp: { opId: opSeq, kind: "preflight", fenceGeneration: fg },
            },
            [{ type: "run_preflight", opId: opSeq, fenceGeneration: fg }],
          );

        case "calling_model":
          return ok(
            {
              ...state,
              phase: "calling_model",
              opSeq,
              pendingPersist: false,
              pendingOp: { opId: opSeq, kind: "model", fenceGeneration: fg },
            },
            [{ type: "call_model", opId: opSeq, fenceGeneration: fg }],
          );

        case "dispatching_tools": {
          const workerCallCount = state.openWorkerCalls;
          const clientCallCount = state.openClientCalls;
          return ok(
            {
              ...state,
              phase: "dispatching_tools",
              opSeq,
              pendingPersist: false,
              pendingOp: {
                opId: opSeq,
                kind: "dispatch_tools",
                fenceGeneration: fg,
                dispatchWorkerCount: workerCallCount,
                dispatchClientCount: clientCallCount,
              },
            },
            [{ type: "dispatch_tools", opId: opSeq, fenceGeneration: fg, workerCallCount, clientCallCount }],
          );
        }

        case "awaiting_tools":
          if (state.openWorkerCalls <= 0) {
            return reject(state, "invalid_counts");
          }
          return ok(
            {
              ...state,
              phase: "awaiting_tools",
              pendingPersist: false,
              pendingOp: null,
            },
            [],
          );

        case "awaiting_client":
          if (state.openWorkerCalls > 0 || state.openClientCalls <= 0) {
            return reject(state, "invalid_counts");
          }
          return ok(
            {
              ...state,
              phase: "awaiting_client",
              pendingPersist: false,
              pendingOp: null,
            },
            [],
          );

        case "evaluating_outcome":
          if (!state.outcomeActive || state.outcomeIteration >= state.maxOutcomeIterations) {
            return ok(
              {
                ...state,
                phase: "settling",
                opSeq,
                pendingPersist: false,
                outcomeActive: false,
                pendingOp: { opId: opSeq, kind: "settle", fenceGeneration: fg, nextReadyKindAfterSettle: "none" },
              },
              [{ type: "settle_claim", opId: opSeq, fenceGeneration: fg, nextReadyKind: "none" }],
            );
          }
          return ok(
            {
              ...state,
              phase: "evaluating_outcome",
              opSeq,
              pendingPersist: false,
              pendingOp: { opId: opSeq, kind: "evaluate_outcome", fenceGeneration: fg },
            },
            [{ type: "evaluate_outcome", opId: opSeq, fenceGeneration: fg, iteration: state.outcomeIteration }],
          );

        case "settling":
          return ok(
            {
              ...state,
              phase: "settling",
              opSeq,
              pendingPersist: false,
              pendingOp: { opId: opSeq, kind: "settle", fenceGeneration: fg, nextReadyKindAfterSettle: "none" },
            },
            [{ type: "settle_claim", opId: opSeq, fenceGeneration: fg, nextReadyKind: "none" }],
          );

        case "terminated":
          return ok(
            {
              ...state,
              phase: "terminated",
              pendingPersist: false,
              pendingOp: null,
              openWorkerCalls: 0,
              openClientCalls: 0,
              interruptPending: false,
              outcomeActive: false,
            },
            [],
          );

        case "idle":
        default:
          return ok(
            {
              ...state,
              phase: "idle",
              pendingPersist: false,
              pendingOp: null,
              openWorkerCalls: 0,
              openClientCalls: 0,
              interruptPending: false,
            },
            [],
          );
      }
    }

    case "preflight_outcome": {
      if (state.pendingPersist || state.phase !== "preflight" || state.pendingOp?.kind !== "preflight") {
        return reject(state, "invalid_phase");
      }
      if (input.fenceGeneration !== state.fenceGeneration) {
        return reject(state, "stale_fence");
      }
      if (input.opId !== state.pendingOp.opId) {
        return reject(state, "stale_op");
      }
      if (input.outcome === "ready" && !state.budgetExhausted && !state.interruptPending) {
        const nextOpSeq = state.opSeq + 1;
        return ok(
          {
            ...state,
            phase: "calling_model",
            opSeq: nextOpSeq,
            pendingOp: { opId: nextOpSeq, kind: "model", fenceGeneration: state.fenceGeneration },
          },
          [{ type: "call_model", opId: nextOpSeq, fenceGeneration: state.fenceGeneration }],
        );
      }
      if (input.outcome === "parked_worker" && !state.budgetExhausted && !state.interruptPending) {
        return beginPersist(state, "tool_dispatch", "awaiting_tools", {
          phase: "awaiting_tools",
          openWorkerCalls: Math.max(1, Math.floor(input.workerCallCount ?? 1)),
          openClientCalls: Math.max(0, Math.floor(input.clientCallCount ?? 0)),
        });
      }
      if (input.outcome === "client_action" && !state.budgetExhausted && !state.interruptPending) {
        return beginPersist(state, "turn_idle", "awaiting_client", {
          phase: "awaiting_client",
          openWorkerCalls: 0,
          openClientCalls: Math.max(1, Math.floor(input.clientCallCount ?? 1)),
        });
      }
      return beginPersist(state, "turn_idle", "settling", {
        phase: "settling",
        budgetExhausted: input.outcome === "budget_exhausted" ? true : state.budgetExhausted,
        outcomeActive: false,
      });
    }

    case "model_outcome": {
      if (state.pendingPersist || state.phase !== "calling_model" || state.pendingOp?.kind !== "model") {
        return reject(state, "invalid_phase");
      }
      if (input.fenceGeneration !== state.fenceGeneration) {
        return reject(state, "stale_fence");
      }
      if (input.opId !== state.pendingOp.opId) {
        return reject(state, "stale_op");
      }
      if (input.outcome === "retryable_error" && !state.interruptPending && !state.budgetExhausted) {
        const nextOpSeq = state.opSeq + 1;
        return ok(
          {
            ...state,
            phase: "calling_model",
            opSeq: nextOpSeq,
            pendingOp: { opId: nextOpSeq, kind: "model", fenceGeneration: state.fenceGeneration },
          },
          [{ type: "call_model", opId: nextOpSeq, fenceGeneration: state.fenceGeneration }],
        );
      }
      if (input.outcome === "session_terminal") {
        // Persist turn_terminated in settling phase BEFORE entering absorbing terminated phase (INV-S4).
        return beginPersist(state, "turn_terminated", "terminated", {
          phase: "settling",
          openWorkerCalls: 0,
          openClientCalls: 0,
          outcomeActive: false,
        });
      }
      if (input.outcome === "fatal_error" || state.interruptPending || state.budgetExhausted) {
        return beginPersist(state, "turn_idle", "settling", {
          phase: "settling",
          openWorkerCalls: 0,
          openClientCalls: 0,
          outcomeActive: false,
        });
      }
      if (input.outcome === "tool_calls") {
        const workers = Math.max(0, Math.floor(input.workerCallCount ?? 1));
        const clients = Math.max(0, Math.floor(input.clientCallCount ?? 0));
        if (workers + clients <= 0) {
          return reject(state, "invalid_counts");
        }
        return beginPersist(state, "model_output", "dispatching_tools", {
          phase: "dispatching_tools",
          openWorkerCalls: workers,
          openClientCalls: clients,
        });
      }
      if (input.outcome === "client_action") {
        const clients = Math.max(1, Math.floor(input.clientCallCount ?? 1));
        return beginPersist(state, "model_output", "awaiting_client", {
          phase: "awaiting_client",
          openWorkerCalls: 0,
          openClientCalls: clients,
        });
      }
      // end_turn
      if (state.outcomeActive && state.outcomeIteration < state.maxOutcomeIterations) {
        return beginPersist(state, "model_output", "evaluating_outcome", {
          phase: "evaluating_outcome",
          openWorkerCalls: 0,
          openClientCalls: 0,
        });
      }
      return beginPersist(state, "turn_idle", "settling", {
        phase: "settling",
        openWorkerCalls: 0,
        openClientCalls: 0,
        outcomeActive: false,
      });
    }

    case "tools_dispatched": {
      if (state.pendingPersist || state.phase !== "dispatching_tools" || state.pendingOp?.kind !== "dispatch_tools") {
        return reject(state, "invalid_phase");
      }
      if (input.fenceGeneration !== state.fenceGeneration) {
        return reject(state, "stale_fence");
      }
      if (input.opId !== state.pendingOp.opId) {
        return reject(state, "stale_op");
      }
      const workers = Math.max(0, Math.floor(input.parkedWorkerCount));
      const clients = Math.max(0, Math.floor(input.clientActionCount));
      if (workers > 0) {
        return beginPersist(state, "tool_dispatch", "awaiting_tools", {
          phase: "awaiting_tools",
          openWorkerCalls: workers,
          openClientCalls: clients,
        });
      }
      if (clients > 0) {
        return beginPersist(state, "tool_dispatch", "awaiting_client", {
          phase: "awaiting_client",
          openWorkerCalls: 0,
          openClientCalls: clients,
        });
      }
      return beginPersist(state, "tool_dispatch", "calling_model", {
        phase: "calling_model",
        openWorkerCalls: 0,
        openClientCalls: 0,
      });
    }

    case "tools_resolved": {
      if (state.pendingPersist || state.phase !== "awaiting_tools") {
        return reject(state, "invalid_phase");
      }
      if (input.fenceGeneration !== state.fenceGeneration) {
        return reject(state, "stale_fence");
      }
      const workers = Math.max(0, Math.floor(input.remainingWorkerCalls));
      const clients = Math.max(0, Math.floor(input.remainingClientCalls));
      if (workers > 0) {
        return ok({ ...state, openWorkerCalls: workers, openClientCalls: clients }, []);
      }
      if (clients > 0) {
        return ok(
          {
            ...state,
            phase: "awaiting_client",
            openWorkerCalls: 0,
            openClientCalls: clients,
            pendingOp: null,
          },
          [],
        );
      }
      return beginPersist(state, "tool_dispatch", "calling_model", {
        phase: "calling_model",
        openWorkerCalls: 0,
        openClientCalls: 0,
      });
    }

    case "client_resolved": {
      if (state.pendingPersist || state.phase !== "awaiting_client") {
        return reject(state, "invalid_phase");
      }
      if (input.fenceGeneration !== state.fenceGeneration) {
        return reject(state, "stale_fence");
      }
      const workers = Math.max(0, Math.floor(input.remainingWorkerCalls));
      const clients = Math.max(0, Math.floor(input.remainingClientCalls));
      if (workers > 0) {
        return ok(
          {
            ...state,
            phase: "awaiting_tools",
            openWorkerCalls: workers,
            openClientCalls: clients,
            pendingOp: null,
          },
          [],
        );
      }
      if (clients > 0) {
        return ok({ ...state, openWorkerCalls: 0, openClientCalls: clients }, []);
      }
      return beginPersist(state, "tool_dispatch", "calling_model", {
        phase: "calling_model",
        openWorkerCalls: 0,
        openClientCalls: 0,
      });
    }

    case "outcome_evaluated": {
      if (state.pendingPersist || state.phase !== "evaluating_outcome" || state.pendingOp?.kind !== "evaluate_outcome") {
        return reject(state, "invalid_phase");
      }
      if (input.fenceGeneration !== state.fenceGeneration) {
        return reject(state, "stale_fence");
      }
      if (input.opId !== state.pendingOp.opId) {
        return reject(state, "stale_op");
      }
      if (input.result === "parked_worker" && !state.interruptPending && !state.budgetExhausted) {
        return beginPersist(state, "tool_dispatch", "awaiting_tools", {
          phase: "awaiting_tools",
          openWorkerCalls: Math.max(1, Math.floor(input.parkedWorkerCount ?? 1)),
          openClientCalls: Math.max(0, Math.floor(input.clientActionCount ?? 0)),
        });
      }
      if (input.result === "needs_revision" && !state.interruptPending && !state.budgetExhausted) {
        const nextIter = state.outcomeIteration + 1;
        if (nextIter < state.maxOutcomeIterations) {
          return beginPersist(state, "outcome_eval", "calling_model", {
            phase: "calling_model",
            outcomeIteration: nextIter,
          });
        }
        return beginPersist(state, "outcome_eval", "settling", {
          phase: "settling",
          outcomeIteration: nextIter,
          outcomeActive: false,
        });
      }
      return beginPersist(state, "outcome_eval", "settling", {
        phase: "settling",
        outcomeActive: false,
      });
    }

    case "claim_settled": {
      if (state.pendingPersist || state.phase !== "settling" || state.pendingOp?.kind !== "settle") {
        return reject(state, "invalid_phase");
      }
      if (input.fenceGeneration !== state.fenceGeneration) {
        return reject(state, "stale_fence");
      }
      if (input.opId !== state.pendingOp.opId) {
        return reject(state, "stale_op");
      }
      return ok(
        {
          ...state,
          phase: "idle",
          pendingOp: null,
          pendingPersist: false,
          openWorkerCalls: 0,
          openClientCalls: 0,
          interruptPending: false,
        },
        [],
      );
    }
  }
}
