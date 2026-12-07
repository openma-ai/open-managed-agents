import type { StepResult } from "../types";
import type { SessionSandboxEffect, SessionSandboxRejectionReason } from "./effect";
import {
  isSandboxMetadataOnlyInput,
  type SessionSandboxInput,
  type SessionSandboxInputType,
} from "./input";
import {
  droppedSandboxSnapshots,
  isSandboxSnapshotRef,
  recordedSandboxHandle,
  referencesSandboxSnapshot,
  sameSandboxHandle,
  sameSandboxRef,
  type RetiredSandboxHandle,
  type SandboxHandleRef,
  type SandboxLatestSnapshot,
  type SandboxPhaseName,
  type SandboxPhaseState,
  type SandboxSnapshotRef,
  type SessionSandboxFsmState,
} from "./state";

export type SandboxFsmLifecycleState = SandboxPhaseState & {
  readonly latestSnapshot: SandboxLatestSnapshot;
};

type TransitionRule<A> = (state: SessionSandboxFsmState, action: A) => SandboxFsmLifecycleState | null;

export type SandboxFsmTransitionTable = {
  [T in SessionSandboxInputType]: Partial<
    Record<SandboxPhaseName, TransitionRule<Extract<SessionSandboxInput, { type: T }>>>
  >;
};

function pickLifecycle(state: SessionSandboxFsmState): SandboxFsmLifecycleState {
  switch (state.phase) {
    case "none":
      return { phase: "none", latestSnapshot: state.latestSnapshot };
    case "running":
      return {
        phase: "running",
        handle: state.handle,
        runStartedAt: state.runStartedAt,
        ...(state.pauseRef !== undefined ? { pauseRef: state.pauseRef } : {}),
        latestSnapshot: state.latestSnapshot,
      };
    case "paused":
      return {
        phase: "paused",
        handle: state.handle,
        pauseRef: state.pauseRef,
        latestSnapshot: state.latestSnapshot,
      };
    case "lost":
      return {
        phase: "lost",
        ...(state.pauseRef !== undefined ? { pauseRef: state.pauseRef } : {}),
        latestSnapshot: state.latestSnapshot,
      };
    case "released":
      return { phase: "released", latestSnapshot: state.latestSnapshot };
  }
}

const freshRule: TransitionRule<Extract<SessionSandboxInput, { type: "acquire" }>> = (state, action) =>
  state.latestSnapshot.status === "none" || action.preparedFallback === true
    ? {
        phase: "running",
        handle: action.handle,
        runStartedAt: action.at,
        latestSnapshot: state.latestSnapshot,
      }
    : null;

const restoredRule: TransitionRule<Extract<SessionSandboxInput, { type: "restoreFromSnapshot" }>> = (
  _state,
  action,
) => ({
  phase: "running",
  handle: action.handle,
  runStartedAt: action.at,
  latestSnapshot: { status: "taken", ref: action.ref },
});

const startedRule: TransitionRule<{ readonly handle: SandboxHandleRef; readonly at: number }> = (
  state,
  action,
) => ({
  phase: "running",
  handle: action.handle,
  runStartedAt: action.at,
  latestSnapshot: state.latestSnapshot,
});

const lostRule: TransitionRule<unknown> = (state) => ({
  phase: "lost",
  latestSnapshot: state.latestSnapshot,
  ...("pauseRef" in state && state.pauseRef !== undefined ? { pauseRef: state.pauseRef } : {}),
});

const releasedRule: TransitionRule<unknown> = () => ({
  phase: "released",
  latestSnapshot: { status: "none" },
});

const keepLifecycleRule: TransitionRule<unknown> = (state) => pickLifecycle(state);

/** Pure `action × phase -> next lifecycle` table. */
export const SANDBOX_FSM_TRANSITIONS: SandboxFsmTransitionTable = {
  acquire: { none: freshRule, running: freshRule, paused: freshRule, lost: freshRule },
  attach: {
    running: (state, action) =>
      state.phase !== "running"
        ? null
        : {
            phase: "running",
            handle: action.handle,
            runStartedAt: state.runStartedAt,
            latestSnapshot: state.latestSnapshot,
          },
    paused: startedRule,
  },
  renew: { running: startedRule },
  idlePause: {
    running: (state, action) =>
      state.phase !== "running"
        ? null
        : {
            phase: "paused",
            handle: state.handle,
            pauseRef: action.pauseRef,
            latestSnapshot: isSandboxSnapshotRef(action.pauseRef)
              ? { status: "taken", ref: action.pauseRef }
              : state.latestSnapshot,
          },
  },
  resume: { paused: startedRule, lost: startedRule },
  restoreFromSnapshot: {
    none: restoredRule,
    running: restoredRule,
    paused: restoredRule,
    lost: restoredRule,
  },
  publishSnapshot: {
    running: (state, action) =>
      state.phase !== "running"
        ? null
        : {
            phase: "running",
            handle: state.handle,
            runStartedAt: state.runStartedAt,
            latestSnapshot: { status: "taken", ref: action.ref },
          },
  },
  lose: { running: lostRule, paused: lostRule },
  release: {
    none: releasedRule,
    running: releasedRule,
    paused: releasedRule,
    lost: releasedRule,
  },
  queueDiscard: {
    none: keepLifecycleRule,
    running: keepLifecycleRule,
    paused: keepLifecycleRule,
    lost: keepLifecycleRule,
    released: keepLifecycleRule,
  },
  retireHandle: {
    none: keepLifecycleRule,
    running: keepLifecycleRule,
    paused: keepLifecycleRule,
    lost: keepLifecycleRule,
    released: keepLifecycleRule,
  },
  handleReleased: {
    none: keepLifecycleRule,
    running: keepLifecycleRule,
    paused: keepLifecycleRule,
    lost: keepLifecycleRule,
    released: keepLifecycleRule,
  },
  discarded: {
    none: keepLifecycleRule,
    running: keepLifecycleRule,
    paused: keepLifecycleRule,
    lost: keepLifecycleRule,
    released: keepLifecycleRule,
  },
};

function cloneRetiredHandles(entries: readonly RetiredSandboxHandle[]): RetiredSandboxHandle[] {
  return entries.map((entry) => ({
    handle: { ...entry.handle },
    released: entry.released,
  }));
}

/** Advance the SessionSandbox FSM by one deterministic CAS step. */
export function stepSessionSandbox(
  state: SessionSandboxFsmState,
  input: SessionSandboxInput,
): StepResult<SessionSandboxFsmState, SessionSandboxEffect, SessionSandboxRejectionReason> {
  const rule = SANDBOX_FSM_TRANSITIONS[input.type][state.phase] as
    | TransitionRule<SessionSandboxInput>
    | undefined;
  const nextLifecycle = rule?.(state, input) ?? null;
  if (nextLifecycle === null) {
    return {
      ok: false,
      reason:
        rule !== undefined && input.type === "acquire"
          ? "snapshot_requires_restore"
          : "illegal_phase_transition",
      state,
    };
  }

  const retiredBefore = state.retiredHandles ?? [];
  const nextAsState = nextLifecycle as SessionSandboxFsmState;

  // Retirement and publication race on the same record version: a live handle
  // cannot be retired out from under itself, and tombstoned handles stay dead forever.
  if (input.type === "retireHandle" && sameSandboxHandle(recordedSandboxHandle(state), input.handle)) {
    return { ok: false, reason: "cannot_retire_recorded_handle", state };
  }
  if (retiredBefore.some((entry) => sameSandboxHandle(recordedSandboxHandle(nextAsState), entry.handle))) {
    return { ok: false, reason: "handle_retired", state };
  }

  const metadataOnly = isSandboxMetadataOnlyInput(input.type);
  const pendingBefore = state.pendingDiscards ?? [];
  // A condemned snapshot queued for vendor deletion cannot be resurrected by a lifecycle write.
  if (
    !metadataOnly
    && pendingBefore.some((ref) => referencesSandboxSnapshot(nextAsState, ref))
  ) {
    return { ok: false, reason: "snapshot_pending_discard", state };
  }

  const lifecycleRevision = metadataOnly
    ? state.lifecycleRevision
    : (state.lifecycleRevision ?? 0) + 1;
  const effects: SessionSandboxEffect[] = [];

  let retiredHandles: RetiredSandboxHandle[] = cloneRetiredHandles(retiredBefore);
  if (
    input.type === "retireHandle"
    && !retiredBefore.some((entry) => sameSandboxHandle(entry.handle, input.handle))
  ) {
    retiredHandles.push({ handle: { ...input.handle }, released: false });
    effects.push({ type: "handle_retired", handle: input.handle });
  } else if (input.type === "handleReleased") {
    retiredHandles = retiredHandles.map((entry) => {
      if (!sameSandboxHandle(entry.handle, input.handle)) return entry;
      if (!entry.released) {
        effects.push({ type: "handle_released", handle: input.handle });
      }
      return { ...entry, released: true };
    });
  } else if (input.type === "release" || (input.type === "lose" && input.retire)) {
    const oldHandle = recordedSandboxHandle(state);
    if (oldHandle && !retiredBefore.some((entry) => sameSandboxHandle(entry.handle, oldHandle))) {
      retiredHandles.push({ handle: { ...oldHandle }, released: false });
      effects.push({ type: "handle_retired", handle: oldHandle });
    }
  }

  const pending: SandboxSnapshotRef[] = [...pendingBefore];
  for (const ref of droppedSandboxSnapshots(state, nextAsState)) {
    if (!pending.some((other) => sameSandboxRef(other, ref))) {
      pending.push(ref);
      effects.push({ type: "snapshot_discard_queued", ref });
    }
  }
  if (
    input.type === "queueDiscard"
    && !referencesSandboxSnapshot(state, input.ref)
    && !pending.some((ref) => sameSandboxRef(ref, input.ref))
  ) {
    pending.push(input.ref);
    effects.push({ type: "snapshot_discard_queued", ref: input.ref });
  }

  let remaining = pending;
  if (input.type === "discarded") {
    const removed: SandboxSnapshotRef[] = [];
    remaining = pending.filter((ref) => {
      const matched = input.refs.some((other) => sameSandboxRef(other, ref));
      if (matched) removed.push(ref);
      return !matched;
    });
    if (removed.length > 0) {
      effects.push({ type: "snapshots_discarded", refs: removed });
    }
  }

  const nextVersion = state.version + 1;
  const includeRetired = input.type === "handleReleased" || retiredHandles.length > 0;
  const nextState: SessionSandboxFsmState = {
    ...nextLifecycle,
    version: nextVersion,
    ...(lifecycleRevision !== undefined ? { lifecycleRevision } : {}),
    ...(includeRetired ? { retiredHandles } : {}),
    ...(remaining.length > 0 ? { pendingDiscards: remaining } : {}),
  };

  if (!metadataOnly && lifecycleRevision !== undefined) {
    effects.unshift({
      type: "lifecycle_transitioned",
      from: state.phase,
      to: nextLifecycle.phase,
      action: input.type,
      version: nextVersion,
      lifecycleRevision,
    });
  }

  return { ok: true, state: nextState, effects };
}
