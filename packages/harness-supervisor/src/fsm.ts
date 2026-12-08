import type { HarnessSupervisorEvent } from "@open-managed-agents/runtime-resource-contract";

export type SupervisorStopReason = "aborted" | "failed";

export const SUPERVISOR_PHASES = [
  "idle",
  "starting",
  "running",
  "completed",
  "draining",
  "stopping",
  "drained",
  "stopped",
  "failed",
] as const;

export type SupervisorPhase = (typeof SUPERVISOR_PHASES)[number];

export interface SupervisorPendingCheckpoint {
  readonly id: string;
  readonly requestId?: string;
}

export type SupervisorFsmState =
  | {
      readonly phase: "idle";
      readonly checkpointSequence: number;
    }
  | {
      readonly phase: "starting";
      readonly checkpointSequence: number;
    }
  | {
      readonly phase: "running";
      readonly checkpointSequence: number;
      readonly pendingRequestId: string | null;
      readonly pendingCheckpoint: SupervisorPendingCheckpoint | null;
    }
  | {
      readonly phase: "completed";
      readonly checkpointSequence: number;
      readonly exitCode: number;
    }
  | {
      readonly phase: "draining";
      readonly checkpointSequence: number;
      readonly exitCode: number;
    }
  | {
      readonly phase: "stopping";
      readonly checkpointSequence: number;
      readonly reason: SupervisorStopReason;
      readonly hasRun: boolean;
    }
  | {
      readonly phase: "drained";
      readonly checkpointSequence: number;
      readonly exitCode: number;
    }
  | {
      readonly phase: "stopped";
      readonly checkpointSequence: number;
      readonly reason: SupervisorStopReason;
      readonly stopErrorMessage?: string;
    }
  | {
      readonly phase: "failed";
      readonly checkpointSequence: number;
      readonly errorMessage: string;
    };

export type SupervisorFsmEvent =
  | { readonly type: "start_begin" }
  | { readonly type: "start_succeeded" }
  | { readonly type: "start_failed"; readonly errorMessage: string }
  | { readonly type: "heartbeat_tick"; readonly sequence: number }
  | { readonly type: "run_completed"; readonly exitCode: number }
  | { readonly type: "run_failed"; readonly errorMessage: string }
  | { readonly type: "checkpoint_request"; readonly requestId: string }
  | {
      readonly type: "checkpoint_begin";
      readonly sessionId: string;
      readonly turnId?: string;
    }
  | { readonly type: "checkpoint_emit_failed"; readonly checkpointId: string }
  | { readonly type: "checkpoint_commit"; readonly checkpointId: string }
  | {
      readonly type: "checkpoint_reject";
      readonly checkpointId: string;
      readonly message: string;
    }
  | { readonly type: "drain_begin" }
  | { readonly type: "drain_succeeded" }
  | { readonly type: "drain_failed"; readonly errorMessage: string }
  | { readonly type: "stop_begin"; readonly reason: SupervisorStopReason }
  | { readonly type: "stop_settled"; readonly errorMessage?: string };

export type SupervisorFsmEffect =
  | { readonly type: "emit"; readonly event: HarnessSupervisorEvent }
  | { readonly type: "abort"; readonly message: string }
  | { readonly type: "resolve_checkpoint"; readonly checkpointId: string }
  | {
      readonly type: "reject_checkpoint";
      readonly checkpointId: string;
      readonly message: string;
    }
  | { readonly type: "resolve_completion" }
  | { readonly type: "reject_completion"; readonly message: string }
  | { readonly type: "await_completion" }
  | { readonly type: "drain_run" }
  | { readonly type: "await_active_drain" }
  | { readonly type: "stop_run"; readonly reason: SupervisorStopReason }
  | { readonly type: "await_active_stop" }
  | { readonly type: "stop_late_run"; readonly reason: SupervisorStopReason };

export type SupervisorTransitionResult =
  | {
      readonly ok: true;
      readonly state: SupervisorFsmState;
      readonly effects: readonly SupervisorFsmEffect[];
    }
  | {
      readonly ok: false;
      readonly error: string;
      readonly state: SupervisorFsmState;
      readonly effects: readonly [];
    };

function ok(
  state: SupervisorFsmState,
  effects: readonly SupervisorFsmEffect[],
): SupervisorTransitionResult {
  return { ok: true, state, effects };
}

function reject(
  state: SupervisorFsmState,
  error: string,
): SupervisorTransitionResult {
  return { ok: false, error, state, effects: [] };
}

export function initialSupervisorState(): SupervisorFsmState {
  return { phase: "idle", checkpointSequence: 0 };
}

export function isSupervisorStopped(state: SupervisorFsmState): boolean {
  return state.phase === "stopping" || state.phase === "stopped";
}

export function isSupervisorTerminal(state: SupervisorFsmState): boolean {
  return (
    state.phase === "drained" ||
    state.phase === "stopped" ||
    state.phase === "failed"
  );
}

export function shouldStopSupervisorOnClose(state: SupervisorFsmState): boolean {
  return (
    state.phase === "starting" ||
    state.phase === "running" ||
    state.phase === "draining" ||
    state.phase === "stopping"
  );
}

export function checkSupervisorInvariants(
  state: SupervisorFsmState,
): readonly string[] {
  const violations: string[] = [];

  if (
    !Number.isSafeInteger(state.checkpointSequence) ||
    state.checkpointSequence < 0
  ) {
    violations.push("checkpointSequence must be a non-negative safe integer");
  }

  switch (state.phase) {
    case "idle":
    case "starting":
      if (state.checkpointSequence !== 0) {
        violations.push(`${state.phase} state must have checkpointSequence 0`);
      }
      break;
    case "running":
      if (
        state.pendingRequestId !== null &&
        state.pendingRequestId.length === 0
      ) {
        violations.push("running pendingRequestId must be non-empty when set");
      }
      if (state.pendingCheckpoint !== null) {
        if (state.pendingCheckpoint.id.length === 0) {
          violations.push("pendingCheckpoint.id must be non-empty");
        }
        if (state.checkpointSequence < 1) {
          violations.push(
            "running state with pendingCheckpoint requires checkpointSequence >= 1",
          );
        }
        if (
          state.pendingCheckpoint.requestId !== undefined &&
          state.pendingRequestId !== state.pendingCheckpoint.requestId
        ) {
          violations.push(
            "pendingCheckpoint.requestId must match running pendingRequestId",
          );
        }
      }
      break;
    case "completed":
    case "draining":
    case "drained":
      if (!Number.isSafeInteger(state.exitCode)) {
        violations.push(`${state.phase} state requires a safe integer exitCode`);
      }
      break;
    case "stopping":
    case "stopped":
    case "failed":
      break;
  }

  return violations;
}

export function transitionSupervisor(
  state: SupervisorFsmState,
  event: SupervisorFsmEvent,
): SupervisorTransitionResult {
  switch (event.type) {
    case "start_begin":
      if (state.phase !== "idle") {
        return reject(state, "Harness supervisor has already started");
      }
      return ok({ phase: "starting", checkpointSequence: 0 }, []);

    case "start_succeeded":
      if (state.phase === "starting") {
        return ok(
          {
            phase: "running",
            checkpointSequence: 0,
            pendingRequestId: null,
            pendingCheckpoint: null,
          },
          [
            {
              type: "emit",
              event: {
                type: "ready",
                protocol: "openma-harness-supervisor-v1",
              },
            },
          ],
        );
      }
      if (state.phase === "stopping" || state.phase === "stopped") {
        return ok(state, [{ type: "stop_late_run", reason: state.reason }]);
      }
      return reject(state, `Cannot complete start in ${state.phase} state`);

    case "start_failed":
      if (state.phase === "starting") {
        return ok(
          {
            phase: "failed",
            checkpointSequence: state.checkpointSequence,
            errorMessage: event.errorMessage,
          },
          [
            { type: "abort", message: event.errorMessage },
            {
              type: "emit",
              event: { type: "error", message: event.errorMessage },
            },
          ],
        );
      }
      if (state.phase === "stopping" || state.phase === "stopped") {
        return ok(state, []);
      }
      return reject(state, `Cannot fail start in ${state.phase} state`);

    case "heartbeat_tick":
      if (state.phase !== "running") {
        return ok(state, []);
      }
      return ok(state, [
        {
          type: "emit",
          event: { type: "heartbeat", sequence: event.sequence },
        },
      ]);

    case "run_completed": {
      if (state.phase !== "running") {
        return ok(state, []);
      }
      if (!Number.isSafeInteger(event.exitCode)) {
        const message = "Harness returned an invalid exit code";
        return ok(
          {
            phase: "failed",
            checkpointSequence: state.checkpointSequence,
            errorMessage: message,
          },
          [
            { type: "abort", message },
            ...(state.pendingCheckpoint === null
              ? []
              : [
                  {
                    type: "reject_checkpoint" as const,
                    checkpointId: state.pendingCheckpoint.id,
                    message,
                  },
                ]),
            { type: "emit", event: { type: "error", message } },
            { type: "reject_completion", message },
          ],
        );
      }
      return ok(
        {
          phase: "completed",
          checkpointSequence: state.checkpointSequence,
          exitCode: event.exitCode,
        },
        [
          { type: "abort", message: "Harness completed" },
          ...(state.pendingCheckpoint === null
            ? []
            : [
                {
                  type: "reject_checkpoint" as const,
                  checkpointId: state.pendingCheckpoint.id,
                  message: "Harness checkpoint interrupted: completed",
                },
              ]),
          {
            type: "emit",
            event: { type: "completed", exitCode: event.exitCode },
          },
          { type: "resolve_completion" },
        ],
      );
    }

    case "run_failed":
      if (state.phase !== "running") {
        return ok(state, []);
      }
      return ok(
        {
          phase: "failed",
          checkpointSequence: state.checkpointSequence,
          errorMessage: event.errorMessage,
        },
        [
          { type: "abort", message: event.errorMessage },
          ...(state.pendingCheckpoint === null
            ? []
            : [
                {
                  type: "reject_checkpoint" as const,
                  checkpointId: state.pendingCheckpoint.id,
                  message: event.errorMessage,
                },
              ]),
          {
            type: "emit",
            event: { type: "error", message: event.errorMessage },
          },
          { type: "reject_completion", message: event.errorMessage },
        ],
      );

    case "checkpoint_request":
      if (event.requestId.length === 0) {
        return reject(
          state,
          "Harness checkpoint request requires a non-empty id",
        );
      }
      // Completion may race the host timer: no new safe point remains.
      if (
        state.phase === "completed" ||
        state.phase === "draining" ||
        state.phase === "drained"
      ) {
        return ok(state, []);
      }
      if (state.phase !== "running") {
        return reject(
          state,
          "Harness checkpoint request requires a running harness",
        );
      }
      if (state.pendingRequestId !== null) {
        return reject(
          state,
          "Harness supervisor already has a pending checkpoint request",
        );
      }
      return ok({ ...state, pendingRequestId: event.requestId }, []);

    case "checkpoint_begin": {
      if (state.phase !== "running") {
        return reject(
          state,
          `Cannot checkpoint harness in ${state.phase} state`,
        );
      }
      if (state.pendingCheckpoint !== null) {
        return reject(
          state,
          "Harness supervisor already has a pending checkpoint",
        );
      }
      const nextSequence = state.checkpointSequence + 1;
      const checkpointId = `checkpoint_${nextSequence}`;
      const requestId = state.pendingRequestId;
      return ok(
        {
          ...state,
          checkpointSequence: nextSequence,
          pendingCheckpoint: {
            id: checkpointId,
            ...(requestId === null ? {} : { requestId }),
          },
        },
        [
          {
            type: "emit",
            event: {
              type: "checkpoint",
              checkpointId,
              sessionId: event.sessionId,
              ...(event.turnId === undefined ? {} : { turnId: event.turnId }),
              ...(requestId === null ? {} : { requestId }),
            },
          },
        ],
      );
    }

    case "checkpoint_emit_failed":
      if (
        state.phase === "running" &&
        state.pendingCheckpoint?.id === event.checkpointId
      ) {
        return ok({ ...state, pendingCheckpoint: null }, []);
      }
      return ok(state, []);

    case "checkpoint_commit": {
      if (
        state.phase !== "running" ||
        state.pendingCheckpoint?.id !== event.checkpointId
      ) {
        return reject(
          state,
          `Unknown harness checkpoint ${event.checkpointId}`,
        );
      }
      const committedRequestId = state.pendingCheckpoint.requestId;
      return ok(
        {
          ...state,
          pendingCheckpoint: null,
          pendingRequestId:
            committedRequestId === undefined ? state.pendingRequestId : null,
        },
        [
          { type: "resolve_checkpoint", checkpointId: event.checkpointId },
          ...(committedRequestId === undefined
            ? []
            : [
                {
                  type: "emit" as const,
                  event: {
                    type: "checkpoint.committed" as const,
                    requestId: committedRequestId,
                  },
                },
              ]),
        ],
      );
    }

    case "checkpoint_reject": {
      if (
        state.phase !== "running" ||
        state.pendingCheckpoint?.id !== event.checkpointId
      ) {
        return reject(
          state,
          `Unknown harness checkpoint ${event.checkpointId}`,
        );
      }
      const rejectedRequestId = state.pendingCheckpoint.requestId;
      return ok(
        {
          ...state,
          pendingCheckpoint: null,
          pendingRequestId:
            rejectedRequestId === undefined ? state.pendingRequestId : null,
        },
        [
          {
            type: "reject_checkpoint",
            checkpointId: event.checkpointId,
            message: event.message,
          },
        ],
      );
    }

    case "drain_begin":
      switch (state.phase) {
        case "idle":
        case "starting":
          return reject(state, "Cannot drain harness before start");
        case "stopping":
        case "stopped":
          return reject(state, "Cannot drain a stopped harness");
        case "failed":
          return reject(state, "Cannot drain a failed harness");
        case "drained":
          return ok(state, []);
        case "running":
          return ok(state, [{ type: "await_completion" }]);
        case "draining":
          return ok(state, [{ type: "await_active_drain" }]);
        case "completed":
          return ok(
            {
              phase: "draining",
              checkpointSequence: state.checkpointSequence,
              exitCode: state.exitCode,
            },
            [{ type: "drain_run" }],
          );
      }

    case "drain_succeeded":
      switch (state.phase) {
        case "draining":
          return ok(
            {
              phase: "drained",
              checkpointSequence: state.checkpointSequence,
              exitCode: state.exitCode,
            },
            [{ type: "emit", event: { type: "drained" } }],
          );
        case "stopping":
        case "stopped":
          return reject(state, "Cannot drain a stopped harness");
        case "failed":
          return reject(state, "Cannot drain a failed harness");
        default:
          return reject(state, `Cannot finish drain in ${state.phase} state`);
      }

    case "drain_failed":
      switch (state.phase) {
        case "draining":
          return ok(
            {
              phase: "failed",
              checkpointSequence: state.checkpointSequence,
              errorMessage: event.errorMessage,
            },
            [
              { type: "abort", message: event.errorMessage },
              {
                type: "emit",
                event: { type: "error", message: event.errorMessage },
              },
            ],
          );
        case "stopping":
        case "stopped":
          return reject(state, "Cannot drain a stopped harness");
        case "failed":
          return reject(state, "Cannot drain a failed harness");
        default:
          return reject(state, `Cannot fail drain in ${state.phase} state`);
      }

    case "stop_begin":
      switch (state.phase) {
        case "idle":
          return reject(state, "Cannot stop harness before start");
        case "starting":
          return ok(
            {
              phase: "stopping",
              checkpointSequence: state.checkpointSequence,
              reason: event.reason,
              hasRun: false,
            },
            [{ type: "abort", message: `Harness stopped: ${event.reason}` }],
          );
        case "running":
          return ok(
            {
              phase: "stopping",
              checkpointSequence: state.checkpointSequence,
              reason: event.reason,
              hasRun: true,
            },
            [
              { type: "abort", message: `Harness stopped: ${event.reason}` },
              ...(state.pendingCheckpoint === null
                ? []
                : [
                    {
                      type: "reject_checkpoint" as const,
                      checkpointId: state.pendingCheckpoint.id,
                      message: `Harness checkpoint interrupted: ${event.reason}`,
                    },
                  ]),
              { type: "resolve_completion" },
              { type: "stop_run", reason: event.reason },
            ],
          );
        case "completed":
        case "draining":
          return ok(
            {
              phase: "stopping",
              checkpointSequence: state.checkpointSequence,
              reason: event.reason,
              hasRun: true,
            },
            [
              { type: "abort", message: `Harness stopped: ${event.reason}` },
              { type: "resolve_completion" },
              { type: "stop_run", reason: event.reason },
            ],
          );
        case "stopping":
          return ok(state, [{ type: "await_active_stop" }]);
        case "drained":
        case "stopped":
        case "failed":
          return ok(state, []);
      }

    case "stop_settled":
      if (state.phase !== "stopping") {
        return reject(state, `Cannot settle stop in ${state.phase} state`);
      }
      return ok(
        {
          phase: "stopped",
          checkpointSequence: state.checkpointSequence,
          reason: state.reason,
          ...(event.errorMessage === undefined
            ? {}
            : { stopErrorMessage: event.errorMessage }),
        },
        [],
      );
  }
}
