/**
 * Ring 3: Unified Persist-Before-Effect Turn Orchestration Driver.
 *
 * Drives `@open-managed-agents/session-fsm/session-turn` (`stepSessionTurn`)
 * across all three Session turn hosts (`cf-host-brain-queue`, `session-do`,
 * and `node-managed-session-runner`).
 *
 * Guarantees:
 * - Every phase advance goes through `stepSessionTurn` + `assertSessionTurnInvariants`.
 * - Persist-Before-Effect (`INV-S4`): downstream effects NEVER fire while
 *   `pendingPersist === true` or if `persistEvents` fails.
 * - Fence exclusivity (`INV-S4`): `isLeaseLost` is checked before and after every
 *   `await`; on lease loss, transitions via `lease_lost` and stops immediately
 *   with zero settle/idle/post-fence calls.
 * - Deadlock-free convergence (`INV-L3`) and bounded outcome supervision (`INV-S6`).
 */

import { abortableDelay } from "@open-managed-agents/session-runtime-contract";
import {
  assertSessionTurnInvariants,
  initialSessionTurnState,
  stepSessionTurn,
  type PersistFollowupPhase,
  type SessionTurnEffect,
  type SessionTurnInput,
  type SessionTurnRejectionReason,
  type SessionTurnState,
} from "@open-managed-agents/session-runtime-contract/session-turn";

export class SessionTurnProtocolError extends Error {
  constructor(
    message: string,
    public readonly reason?: SessionTurnRejectionReason,
  ) {
    super(message);
    this.name = "SessionTurnProtocolError";
  }
}

export type SessionTurnDisposition =
  | "end_turn"
  | "requires_action"
  | "budget_reached"
  | "parked_worker"
  | "retries_exhausted"
  | "terminated"
  | "cancelled"
  | "lease_lost";

export type TurnPreflightResult =
  | { readonly outcome: "ready" }
  | { readonly outcome: "parked_worker"; readonly workerCallCount?: number; readonly clientCallCount?: number }
  | { readonly outcome: "client_action"; readonly clientCallCount?: number }
  | { readonly outcome: "budget_exhausted" }
  | { readonly outcome: "interrupted"; readonly error?: Error }
  | { readonly outcome: "fatal_error"; readonly error: Error; readonly alreadyReported?: boolean };

export type TurnModelResult =
  | { readonly outcome: "end_turn"; readonly budgetExhausted?: boolean }
  | { readonly outcome: "tool_calls"; readonly workerCallCount: number; readonly clientCallCount?: number }
  | { readonly outcome: "client_action"; readonly clientCallCount: number }
  | { readonly outcome: "retryable_error"; readonly error: Error; readonly delayMs?: number }
  | { readonly outcome: "fatal_error"; readonly error: Error; readonly alreadyReported?: boolean }
  | { readonly outcome: "session_terminal"; readonly error: Error; readonly terminalReason: string }
  | { readonly outcome: "cancelled"; readonly error?: Error };

export interface TurnDispatchResult {
  readonly parkedWorkerCount: number;
  readonly clientActionCount: number;
}

export type TurnOutcomeEvaluationResult =
  | { readonly result: "satisfied" | "failed" | "interrupted" }
  | { readonly result: "needs_revision"; readonly prepareRevision?: () => Promise<void> | void }
  | { readonly result: "parked_worker"; readonly parkedWorkerCount?: number; readonly clientActionCount?: number };

export interface SessionTurnEffectContext {
  readonly opId: number;
  readonly fenceGeneration: number;
  readonly signal: AbortSignal;
  readonly state: SessionTurnState;
}

export interface SessionTurnPersistContext extends SessionTurnEffectContext {
  readonly nextPhase: PersistFollowupPhase;
  readonly isTurnEndingPersist: boolean;
  readonly disposition: SessionTurnDisposition | null;
  readonly error?: Error;
  readonly errorAlreadyReported?: boolean;
  readonly terminalReason?: string;
}

export interface SessionTurnSettleContext extends SessionTurnEffectContext {
  readonly disposition: Exclude<SessionTurnDisposition, "lease_lost">;
  readonly error?: Error;
  readonly errorAlreadyReported?: boolean;
  readonly terminalReason?: string;
}

export interface SessionTurnDriverPorts {
  readonly fenceGeneration: number;
  readonly signal: AbortSignal;
  isLeaseLost(error?: unknown): boolean;
  readonly outcome?: {
    readonly active: boolean;
    readonly initialIteration?: number;
    readonly maxIterations?: number;
  };
  persistEvents(
    effect: Extract<SessionTurnEffect, { type: "persist_events" }>,
    ctx: SessionTurnPersistContext,
  ): Promise<void>;
  runPreflight(
    effect: Extract<SessionTurnEffect, { type: "run_preflight" }>,
    ctx: SessionTurnEffectContext,
  ): Promise<TurnPreflightResult>;
  callModel(
    effect: Extract<SessionTurnEffect, { type: "call_model" }>,
    ctx: SessionTurnEffectContext,
  ): Promise<TurnModelResult>;
  dispatchTools?(
    effect: Extract<SessionTurnEffect, { type: "dispatch_tools" }>,
    ctx: SessionTurnEffectContext,
  ): Promise<TurnDispatchResult>;
  evaluateOutcome?(
    effect: Extract<SessionTurnEffect, { type: "evaluate_outcome" }>,
    ctx: SessionTurnEffectContext,
  ): Promise<TurnOutcomeEvaluationResult>;
  settleClaim(
    effect: Extract<SessionTurnEffect, { type: "settle_claim" }>,
    ctx: SessionTurnSettleContext,
  ): Promise<void>;
  onAwaitingClient?(ctx: SessionTurnEffectContext & { readonly clientCallCount: number }): Promise<void>;
  onAwaitingTools?(
    ctx: SessionTurnEffectContext & { readonly workerCallCount: number; readonly clientCallCount: number },
  ): Promise<void>;
  onTerminated?(
    ctx: SessionTurnEffectContext & { readonly terminalReason: string; readonly error?: Error },
  ): Promise<void>;
  onTransition?(transition: {
    readonly input: SessionTurnInput;
    readonly state: SessionTurnState;
    readonly effects: readonly SessionTurnEffect[];
  }): void;
}

export interface SessionTurnDriverResult {
  readonly disposition: SessionTurnDisposition;
  readonly state: SessionTurnState;
  readonly error?: Error;
  readonly errorAlreadyReported?: boolean;
  readonly terminalReason?: string;
  readonly persisted: boolean;
}

function toError(err: unknown): Error {
  return err instanceof Error ? err : new Error(String(err));
}

function toOptionalError(err: unknown): Error | undefined {
  if (err === undefined || err === null) return undefined;
  return toError(err);
}

function isTurnEndingPhase(phase: PersistFollowupPhase): boolean {
  return (
    phase === "awaiting_tools"
    || phase === "awaiting_client"
    || phase === "settling"
    || phase === "terminated"
    || phase === "idle"
  );
}

function persistDispositionFor(
  nextPhase: PersistFollowupPhase,
  state: SessionTurnState,
  currentDisposition: SessionTurnDisposition | null,
): SessionTurnDisposition | null {
  if (nextPhase === "awaiting_tools") return "parked_worker";
  if (nextPhase === "awaiting_client") return "requires_action";
  if (nextPhase === "terminated") return "terminated";
  if (state.interruptPending) return "cancelled";
  if (state.budgetExhausted) return "budget_reached";
  if (currentDisposition !== null) return currentDisposition;
  return nextPhase === "settling" ? "end_turn" : null;
}

/** Execute one complete single-turn lifecycle under the Ring-1 `SessionTurn` FSM. */
export async function runSessionTurn(ports: SessionTurnDriverPorts): Promise<SessionTurnDriverResult> {
  if (!Number.isInteger(ports.fenceGeneration) || ports.fenceGeneration < 1) {
    throw new SessionTurnProtocolError(`fenceGeneration must be a positive integer (got ${ports.fenceGeneration})`);
  }

  let state = initialSessionTurnState({
    outcomeActive: ports.outcome?.active === true,
    outcomeIteration: ports.outcome?.initialIteration ?? 0,
    maxOutcomeIterations: ports.outcome?.maxIterations,
  });
  assertSessionTurnInvariants(state);

  let currentDisposition: SessionTurnDisposition | null = null;
  let turnError: Error | undefined;
  let errorAlreadyReported = false;
  let terminalReason: string | undefined;
  let pendingRevisionPrep: (() => Promise<void> | void) | null = null;
  let pendingRetryDelayMs = 0;

  const advance = (input: SessionTurnInput): readonly SessionTurnEffect[] => {
    const res = stepSessionTurn(state, input);
    if (!res.ok) {
      throw new SessionTurnProtocolError(
        `SessionTurn rejected input "${input.type}" in phase "${state.phase}": ${res.reason}`,
        res.reason,
      );
    }
    assertSessionTurnInvariants(res.state);
    state = res.state;
    ports.onTransition?.({ input, state, effects: res.effects });
    return res.effects;
  };

  const failLeaseLost = (err?: unknown): SessionTurnDriverResult => {
    if (state.phase !== "idle" && state.phase !== "terminated") {
      advance({ type: "lease_lost", fenceGeneration: ports.fenceGeneration });
    }
    const resolved = toOptionalError(err);
    return {
      disposition: "lease_lost",
      state,
      ...(resolved !== undefined ? { error: resolved } : {}),
      persisted: false,
    };
  };

  const triggerInterrupt = (err?: unknown): readonly SessionTurnEffect[] => {
    currentDisposition = "cancelled";
    if (err !== undefined && turnError === undefined) {
      turnError = toError(err);
    }
    if (state.phase === "idle" || state.phase === "terminated" || state.interruptPending) {
      return [];
    }
    return advance({ type: "interrupt_requested" });
  };

  if (ports.isLeaseLost()) {
    return failLeaseLost();
  }

  const queue: SessionTurnEffect[] = [
    ...advance({
      type: "turn_begin",
      fenceGeneration: ports.fenceGeneration,
      outcomeActive: ports.outcome?.active === true,
    }),
  ];

  while (queue.length > 0) {
    const effect = queue.shift()!;
    if (ports.isLeaseLost()) {
      return failLeaseLost();
    }

    if (effect.type === "persist_events") {
      const nextPhase = state.pendingOp?.nextPhaseAfterPersist ?? "idle";
      const isTurnEndingPersist = isTurnEndingPhase(nextPhase);
      const persistDisp = persistDispositionFor(nextPhase, state, currentDisposition);
      try {
        await ports.persistEvents(effect, {
          opId: effect.opId,
          fenceGeneration: effect.fenceGeneration,
          signal: ports.signal,
          state,
          nextPhase,
          isTurnEndingPersist,
          disposition: persistDisp,
          ...(turnError !== undefined ? { error: turnError } : {}),
          ...(errorAlreadyReported ? { errorAlreadyReported: true } : {}),
          ...(terminalReason !== undefined ? { terminalReason } : {}),
        });
      } catch (err) {
        if (err instanceof SessionTurnProtocolError) throw err;
        if (ports.isLeaseLost(err)) {
          return failLeaseLost(err);
        }
        const errObj = turnError ?? toError(err);
        return {
          disposition: state.interruptPending || ports.signal.aborted ? "cancelled" : "retries_exhausted",
          state,
          error: errObj,
          ...(errorAlreadyReported ? { errorAlreadyReported: true } : {}),
          ...(terminalReason !== undefined ? { terminalReason } : {}),
          persisted: false,
        };
      }

      if (ports.isLeaseLost()) {
        return failLeaseLost();
      }

      const nextEffects = advance({
        type: "persist_committed",
        opId: effect.opId,
        fenceGeneration: effect.fenceGeneration,
      });

      if (state.phase !== "calling_model") {
        pendingRevisionPrep = null;
      }

      if (state.phase === "awaiting_tools") {
        try {
          await ports.onAwaitingTools?.({
            opId: effect.opId,
            fenceGeneration: effect.fenceGeneration,
            signal: ports.signal,
            state,
            workerCallCount: state.openWorkerCalls,
            clientCallCount: state.openClientCalls,
          });
        } catch (err) {
          if (ports.isLeaseLost(err)) return failLeaseLost(err);
          throw err;
        }
        if (ports.isLeaseLost()) return failLeaseLost();
        return { disposition: "parked_worker", state, persisted: true };
      }

      if (state.phase === "awaiting_client") {
        try {
          await ports.onAwaitingClient?.({
            opId: effect.opId,
            fenceGeneration: effect.fenceGeneration,
            signal: ports.signal,
            state,
            clientCallCount: state.openClientCalls,
          });
        } catch (err) {
          if (ports.isLeaseLost(err)) return failLeaseLost(err);
          throw err;
        }
        if (ports.isLeaseLost()) return failLeaseLost();
        return { disposition: "requires_action", state, persisted: true };
      }

      if (state.phase === "terminated") {
        const resolvedReason = terminalReason ?? "fatal_error";
        try {
          await ports.onTerminated?.({
            opId: effect.opId,
            fenceGeneration: effect.fenceGeneration,
            signal: ports.signal,
            state,
            terminalReason: resolvedReason,
            ...(turnError !== undefined ? { error: turnError } : {}),
          });
        } catch (err) {
          if (ports.isLeaseLost(err)) return failLeaseLost(err);
          throw err;
        }
        if (ports.isLeaseLost()) return failLeaseLost();
        return {
          disposition: "terminated",
          state,
          ...(turnError !== undefined ? { error: turnError } : {}),
          terminalReason: resolvedReason,
          persisted: true,
        };
      }

      if (state.phase === "idle") {
        return {
          disposition: state.interruptPending ? "cancelled" : currentDisposition ?? "end_turn",
          state,
          ...(turnError !== undefined ? { error: turnError } : {}),
          ...(errorAlreadyReported ? { errorAlreadyReported: true } : {}),
          ...(terminalReason !== undefined ? { terminalReason } : {}),
          persisted: true,
        };
      }

      if (state.phase === "calling_model" && pendingRevisionPrep !== null) {
        const prep = pendingRevisionPrep;
        pendingRevisionPrep = null;
        if (ports.isLeaseLost()) {
          return failLeaseLost();
        }
        if (ports.signal.aborted) {
          queue.push(...triggerInterrupt());
          continue;
        }
        try {
          await prep();
        } catch (err) {
          if (err instanceof SessionTurnProtocolError) throw err;
          if (ports.isLeaseLost(err)) return failLeaseLost(err);
          if (ports.signal.aborted) {
            queue.push(...triggerInterrupt(err));
            continue;
          }
          currentDisposition = "retries_exhausted";
          turnError = toError(err);
          const callingOp = state.pendingOp;
          if (callingOp && callingOp.kind === "model") {
            queue.push(
              ...advance({
                type: "model_outcome",
                opId: callingOp.opId,
                fenceGeneration: ports.fenceGeneration,
                outcome: "fatal_error",
              }),
            );
            continue;
          }
          throw err;
        }
        if (ports.isLeaseLost()) {
          return failLeaseLost();
        }
      }

      queue.push(...nextEffects);
      continue;
    }

    // Non-persist effect: check for pending interrupt BEFORE executing side effect.
    if (ports.signal.aborted && !state.interruptPending) {
      const interruptEffects = triggerInterrupt();
      if (interruptEffects.length > 0) {
        queue.push(...interruptEffects);
        continue;
      }
    }

    const ctx: SessionTurnEffectContext = {
      opId: effect.opId,
      fenceGeneration: effect.fenceGeneration,
      signal: ports.signal,
      state,
    };

    if (effect.type === "run_preflight") {
      try {
        const res = await ports.runPreflight(effect, ctx);
        if (ports.isLeaseLost()) return failLeaseLost();
        switch (res.outcome) {
          case "ready":
            if (ports.signal.aborted) {
              queue.push(...triggerInterrupt());
            } else {
              queue.push(
                ...advance({
                  type: "preflight_outcome",
                  opId: effect.opId,
                  fenceGeneration: effect.fenceGeneration,
                  outcome: "ready",
                }),
              );
            }
            break;
          case "parked_worker":
            currentDisposition = "parked_worker";
            queue.push(
              ...advance({
                type: "preflight_outcome",
                opId: effect.opId,
                fenceGeneration: effect.fenceGeneration,
                outcome: "parked_worker",
                workerCallCount: res.workerCallCount,
                clientCallCount: res.clientCallCount,
              }),
            );
            break;
          case "client_action":
            currentDisposition = "requires_action";
            queue.push(
              ...advance({
                type: "preflight_outcome",
                opId: effect.opId,
                fenceGeneration: effect.fenceGeneration,
                outcome: "client_action",
                clientCallCount: res.clientCallCount,
              }),
            );
            break;
          case "budget_exhausted":
            currentDisposition = "budget_reached";
            queue.push(
              ...advance({
                type: "preflight_outcome",
                opId: effect.opId,
                fenceGeneration: effect.fenceGeneration,
                outcome: "budget_exhausted",
              }),
            );
            break;
          case "interrupted":
            if (ports.isLeaseLost(res.error)) return failLeaseLost(res.error);
            queue.push(...triggerInterrupt(res.error));
            break;
          case "fatal_error":
            currentDisposition = "retries_exhausted";
            turnError = res.error;
            errorAlreadyReported = res.alreadyReported === true;
            queue.push(
              ...advance({
                type: "preflight_outcome",
                opId: effect.opId,
                fenceGeneration: effect.fenceGeneration,
                outcome: "fatal_error",
              }),
            );
            break;
        }
      } catch (err) {
        if (err instanceof SessionTurnProtocolError) throw err;
        if (ports.isLeaseLost(err)) return failLeaseLost(err);
        if (ports.signal.aborted) {
          queue.push(...triggerInterrupt(err));
        } else {
          currentDisposition = "retries_exhausted";
          turnError = toError(err);
          queue.push(
            ...advance({
              type: "preflight_outcome",
              opId: effect.opId,
              fenceGeneration: effect.fenceGeneration,
              outcome: "fatal_error",
            }),
          );
        }
      }
      continue;
    }

    if (effect.type === "call_model") {
      if (pendingRetryDelayMs > 0) {
        const delay = pendingRetryDelayMs;
        pendingRetryDelayMs = 0;
        try {
          await abortableDelay(delay, ports.signal);
        } catch (err) {
          if (ports.isLeaseLost(err)) return failLeaseLost(err);
          queue.push(...triggerInterrupt(err));
          continue;
        }
        if (ports.isLeaseLost()) return failLeaseLost();
        if (ports.signal.aborted) {
          queue.push(...triggerInterrupt());
          continue;
        }
      }

      try {
        const res = await ports.callModel(effect, ctx);
        if (ports.isLeaseLost()) return failLeaseLost();
        if (res.outcome === "cancelled") {
          if (ports.isLeaseLost(res.error)) return failLeaseLost(res.error);
          queue.push(...triggerInterrupt(res.error));
          continue;
        }
        if (res.outcome === "retryable_error") {
          if (ports.signal.aborted) {
            queue.push(...triggerInterrupt(res.error));
            continue;
          }
          pendingRetryDelayMs = Math.max(0, res.delayMs ?? 0);
          queue.push(
            ...advance({
              type: "model_outcome",
              opId: effect.opId,
              fenceGeneration: effect.fenceGeneration,
              outcome: "retryable_error",
            }),
          );
          continue;
        }
        if (res.outcome === "session_terminal") {
          currentDisposition = "terminated";
          turnError = res.error;
          terminalReason = res.terminalReason;
          queue.push(
            ...advance({
              type: "model_outcome",
              opId: effect.opId,
              fenceGeneration: effect.fenceGeneration,
              outcome: "session_terminal",
            }),
          );
          continue;
        }
        if (res.outcome === "fatal_error") {
          if (ports.signal.aborted) {
            queue.push(...triggerInterrupt(res.error));
            continue;
          }
          currentDisposition = "retries_exhausted";
          turnError = res.error;
          errorAlreadyReported = res.alreadyReported === true;
          queue.push(
            ...advance({
              type: "model_outcome",
              opId: effect.opId,
              fenceGeneration: effect.fenceGeneration,
              outcome: "fatal_error",
            }),
          );
          continue;
        }
        if (ports.signal.aborted) {
          queue.push(...triggerInterrupt());
          continue;
        }
        if (res.outcome === "tool_calls") {
          queue.push(
            ...advance({
              type: "model_outcome",
              opId: effect.opId,
              fenceGeneration: effect.fenceGeneration,
              outcome: "tool_calls",
              workerCallCount: res.workerCallCount,
              clientCallCount: res.clientCallCount ?? 0,
            }),
          );
        } else if (res.outcome === "client_action") {
          currentDisposition = "requires_action";
          queue.push(
            ...advance({
              type: "model_outcome",
              opId: effect.opId,
              fenceGeneration: effect.fenceGeneration,
              outcome: "client_action",
              clientCallCount: res.clientCallCount,
            }),
          );
        } else if (res.budgetExhausted) {
          currentDisposition = "budget_reached";
          queue.push(...advance({ type: "budget_exhausted" }));
        } else {
          currentDisposition = "end_turn";
          queue.push(
            ...advance({
              type: "model_outcome",
              opId: effect.opId,
              fenceGeneration: effect.fenceGeneration,
              outcome: "end_turn",
            }),
          );
        }
      } catch (err) {
        if (err instanceof SessionTurnProtocolError) throw err;
        if (ports.isLeaseLost(err)) return failLeaseLost(err);
        if (ports.signal.aborted) {
          queue.push(...triggerInterrupt(err));
        } else {
          currentDisposition = "retries_exhausted";
          turnError = toError(err);
          queue.push(
            ...advance({
              type: "model_outcome",
              opId: effect.opId,
              fenceGeneration: effect.fenceGeneration,
              outcome: "fatal_error",
            }),
          );
        }
      }
      continue;
    }

    if (effect.type === "dispatch_tools") {
      try {
        const res = ports.dispatchTools
          ? await ports.dispatchTools(effect, ctx)
          : { parkedWorkerCount: effect.workerCallCount, clientActionCount: effect.clientCallCount };
        if (ports.isLeaseLost()) return failLeaseLost();
        if (ports.signal.aborted) {
          queue.push(...triggerInterrupt());
        } else {
          if (res.parkedWorkerCount > 0) currentDisposition = "parked_worker";
          else if (res.clientActionCount > 0) currentDisposition = "requires_action";
          queue.push(
            ...advance({
              type: "tools_dispatched",
              opId: effect.opId,
              fenceGeneration: effect.fenceGeneration,
              parkedWorkerCount: res.parkedWorkerCount,
              clientActionCount: res.clientActionCount,
            }),
          );
        }
      } catch (err) {
        if (err instanceof SessionTurnProtocolError) throw err;
        if (ports.isLeaseLost(err)) return failLeaseLost(err);
        if (ports.signal.aborted) {
          queue.push(...triggerInterrupt(err));
        } else {
          throw err;
        }
      }
      continue;
    }

    if (effect.type === "evaluate_outcome") {
      try {
        const res = ports.evaluateOutcome
          ? await ports.evaluateOutcome(effect, ctx)
          : ({ result: "satisfied" } as const);
        if (ports.isLeaseLost()) return failLeaseLost();
        if (res.result === "interrupted" || ports.signal.aborted) {
          if (ports.signal.aborted) {
            queue.push(...triggerInterrupt());
          } else {
            currentDisposition = currentDisposition ?? "end_turn";
            queue.push(
              ...advance({
                type: "outcome_evaluated",
                opId: effect.opId,
                fenceGeneration: effect.fenceGeneration,
                result: "interrupted",
              }),
            );
          }
          continue;
        }
        if (res.result === "parked_worker") {
          currentDisposition = "parked_worker";
          queue.push(
            ...advance({
              type: "outcome_evaluated",
              opId: effect.opId,
              fenceGeneration: effect.fenceGeneration,
              result: "parked_worker",
              parkedWorkerCount: res.parkedWorkerCount,
              clientActionCount: res.clientActionCount,
            }),
          );
          continue;
        }
        if (res.result === "needs_revision") {
          pendingRevisionPrep = res.prepareRevision ?? null;
          queue.push(
            ...advance({
              type: "outcome_evaluated",
              opId: effect.opId,
              fenceGeneration: effect.fenceGeneration,
              result: "needs_revision",
            }),
          );
          continue;
        }
        currentDisposition = currentDisposition ?? "end_turn";
        queue.push(
          ...advance({
            type: "outcome_evaluated",
            opId: effect.opId,
            fenceGeneration: effect.fenceGeneration,
            result: res.result,
          }),
        );
      } catch (err) {
        if (err instanceof SessionTurnProtocolError) throw err;
        if (ports.isLeaseLost(err)) return failLeaseLost(err);
        if (ports.signal.aborted) {
          queue.push(...triggerInterrupt(err));
        } else {
          currentDisposition = "retries_exhausted";
          turnError = toError(err);
          queue.push(
            ...advance({
              type: "outcome_evaluated",
              opId: effect.opId,
              fenceGeneration: effect.fenceGeneration,
              result: "failed",
            }),
          );
        }
      }
      continue;
    }

    if (effect.type === "settle_claim") {
      const disposition: Exclude<SessionTurnDisposition, "lease_lost"> = state.interruptPending
        ? "cancelled"
        : currentDisposition ?? (state.budgetExhausted ? "budget_reached" : "end_turn");
      try {
        await ports.settleClaim(effect, {
          ...ctx,
          disposition,
          ...(turnError !== undefined ? { error: turnError } : {}),
          ...(errorAlreadyReported ? { errorAlreadyReported: true } : {}),
          ...(terminalReason !== undefined ? { terminalReason } : {}),
        });
      } catch (err) {
        if (ports.isLeaseLost(err)) return failLeaseLost(err);
        const errObj = turnError ?? toError(err);
        return {
          disposition: state.interruptPending || ports.signal.aborted ? "cancelled" : "retries_exhausted",
          state,
          error: errObj,
          ...(errorAlreadyReported ? { errorAlreadyReported: true } : {}),
          ...(terminalReason !== undefined ? { terminalReason } : {}),
          persisted: true,
        };
      }
      if (ports.isLeaseLost()) return failLeaseLost();
      advance({
        type: "claim_settled",
        opId: effect.opId,
        fenceGeneration: effect.fenceGeneration,
      });
      return {
        disposition,
        state,
        ...(turnError !== undefined ? { error: turnError } : {}),
        ...(errorAlreadyReported ? { errorAlreadyReported: true } : {}),
        ...(terminalReason !== undefined ? { terminalReason } : {}),
        persisted: true,
      };
    }
  }

  return {
    disposition: state.interruptPending ? "cancelled" : currentDisposition ?? "end_turn",
    state,
    ...(turnError !== undefined ? { error: turnError } : {}),
    ...(errorAlreadyReported ? { errorAlreadyReported: true } : {}),
    ...(terminalReason !== undefined ? { terminalReason } : {}),
    persisted: true,
  };
}
