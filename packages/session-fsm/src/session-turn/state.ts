export type SessionTurnPhase =
  | "idle"
  | "preflight"
  | "calling_model"
  | "dispatching_tools"
  | "awaiting_tools"
  | "awaiting_client"
  | "evaluating_outcome"
  | "settling"
  | "terminated";

export type PendingTurnOpKind =
  | "persist"
  | "preflight"
  | "model"
  | "dispatch_tools"
  | "evaluate_outcome"
  | "settle";

export type PersistFollowupPhase =
  | "preflight"
  | "calling_model"
  | "dispatching_tools"
  | "awaiting_tools"
  | "awaiting_client"
  | "evaluating_outcome"
  | "settling"
  | "idle"
  | "terminated";

export interface PendingTurnOp {
  readonly opId: number;
  readonly kind: PendingTurnOpKind;
  readonly fenceGeneration: number;
  readonly nextPhaseAfterPersist?: PersistFollowupPhase;
  readonly nextReadyKindAfterSettle?: "none" | "model";
  readonly dispatchWorkerCount?: number;
  readonly dispatchClientCount?: number;
}

export interface SessionTurnState {
  readonly phase: SessionTurnPhase;
  readonly fenceGeneration: number;
  readonly opSeq: number;
  readonly pendingOp: PendingTurnOp | null;
  readonly pendingPersist: boolean;
  readonly openWorkerCalls: number;
  readonly openClientCalls: number;
  readonly budgetExhausted: boolean;
  readonly interruptPending: boolean;
  readonly outcomeActive: boolean;
  readonly outcomeIteration: number;
  readonly maxOutcomeIterations: number;
}

export function initialSessionTurnState(options: {
  outcomeActive?: boolean;
  outcomeIteration?: number;
  maxOutcomeIterations?: number;
} = {}): SessionTurnState {
  const maxIter = Math.max(1, Math.floor(options.maxOutcomeIterations ?? 3));
  const initialIter = Math.min(maxIter, Math.max(0, Math.floor(options.outcomeIteration ?? 0)));
  return {
    phase: "idle",
    fenceGeneration: 0,
    opSeq: 0,
    pendingOp: null,
    pendingPersist: false,
    openWorkerCalls: 0,
    openClientCalls: 0,
    budgetExhausted: false,
    interruptPending: false,
    outcomeActive: options.outcomeActive === true,
    outcomeIteration: initialIter,
    maxOutcomeIterations: maxIter,
  };
}

/** Canonical discrete hash for BFS state exploration (ignores unbounded monotonic opSeq/fenceGeneration counters). */
export function hashSessionTurnState(state: SessionTurnState): string {
  const op = state.pendingOp;
  return JSON.stringify([
    state.phase,
    state.fenceGeneration > 0 ? 1 : 0,
    op ? [op.kind, op.nextPhaseAfterPersist ?? null, op.nextReadyKindAfterSettle ?? null, op.dispatchWorkerCount ?? 0, op.dispatchClientCount ?? 0] : null,
    state.pendingPersist ? 1 : 0,
    state.openWorkerCalls,
    state.openClientCalls,
    state.budgetExhausted ? 1 : 0,
    state.interruptPending ? 1 : 0,
    state.outcomeActive ? 1 : 0,
    state.outcomeIteration,
    state.maxOutcomeIterations,
  ]);
}
