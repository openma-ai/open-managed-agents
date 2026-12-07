// The Session sandbox state machine (design §0.0b A.11), shared by the
// Cloudflare SessionDO and the Node runner.
//
// Core state transitions, tombstones, and snapshot-GC invariants (`INV-S9`, `INV-L6`)
// live in the pure Ring-1 FSM `@open-managed-agents/session-fsm/session-sandbox`.
// This module preserves the `SessionSandboxState` contract (including non-lifecycle
// `stores` and `outputs` fields) and throws `SessionSandboxTransitionError` on
// rejected transitions; callers perform vendor calls and publish via CAS on `version`.

import type { MemoryStoreBinding, ResumeRef, SandboxHandle } from "@open-managed-agents/sandbox";
import {
  droppedSandboxSnapshots,
  initialSessionSandboxFsmState,
  isSandboxSnapshotRef,
  recordedSandboxHandle,
  referencesSandboxSnapshot,
  sameSandboxRef,
  SANDBOX_FSM_TRANSITIONS,
  stepSessionSandbox,
} from "@open-managed-agents/session-fsm/session-sandbox";

/** A restore point stored apart from the sandbox: a new one can start from it. */
export type SnapshotRef = ResumeRef & { kind: "snapshot" };

export function isSnapshotRef(ref: ResumeRef): ref is SnapshotRef {
  return isSandboxSnapshotRef(ref);
}

export type LatestSnapshot =
  | { status: "none" }
  | { status: "taken"; ref: SnapshotRef };

export type SandboxPhase =
  | { phase: "none" }
  | { phase: "running"; handle: SandboxHandle; runStartedAt: number; pauseRef?: ResumeRef }
  | { phase: "paused"; handle: SandboxHandle; pauseRef: ResumeRef }
  | { phase: "lost"; pauseRef?: ResumeRef }
  | { phase: "released" };

export type SandboxPhaseName = SandboxPhase["phase"];

/** The record a host persists: what a new owner of the Session needs to find
 * its sandbox. `version` is +1 per write (design §0.0b A.10). */
export type SessionSandboxState = SandboxPhase & {
  latestSnapshot: LatestSnapshot;
  /** Durable retry queue. Old records without it mean an empty queue. */
  pendingDiscards?: SnapshotRef[];
  /** Provider-assigned allocations retired by record CAS. Tombstones survive
   * successful release so no later publisher can resurrect a deleted handle. */
  retiredHandles?: Array<{ handle: SandboxHandle; released: boolean }>;
  /** What is attached; not lifecycle, so it changes with any write. */
  stores: MemoryStoreBinding[];
  outputs: boolean;
  version: number;
  /** Monotonic lifecycle witness in this same CAS record. Missing legacy
   * records cannot prove metadata-only advancement. */
  lifecycleRevision?: number;
};

export type SandboxAction =
  /** A new sandbox with nothing to restore. */
  | { type: "acquire"; handle: SandboxHandle; at: number; preparedFallback?: true }
  /** The recorded sandbox found again; a paused one woke and starts a new run. */
  | { type: "attach"; handle: SandboxHandle; at: number }
  /** The lifetime refresh: the same sandbox, a new continuous run. */
  | { type: "renew"; handle: SandboxHandle; at: number }
  /** The idle pause. A pause ref of kind "snapshot" (no pause in place) is
   * also the latest snapshot. */
  | { type: "idlePause"; pauseRef: ResumeRef }
  /** Woken from the pause point. */
  | { type: "resume"; handle: SandboxHandle; at: number }
  /** A new sandbox started from a snapshot. */
  | { type: "restoreFromSnapshot"; handle: SandboxHandle; at: number; ref: SnapshotRef }
  /** A newer snapshot; the previous one is dropped. */
  | { type: "publishSnapshot"; ref: SnapshotRef }
  /** The sandbox failed or cannot be found; the latest snapshot stays. */
  | { type: "lose"; retire?: boolean }
  /** The Session ended. */
  | { type: "release" }
  /** Acknowledges successful vendor deletions, under the same version CAS. */
  | { type: "discarded"; refs: SnapshotRef[] }
  | { type: "queueDiscard"; ref: SnapshotRef }
  | { type: "retireHandle"; handle: SandboxHandle }
  | { type: "handleReleased"; handle: SandboxHandle };

export type SandboxActionType = SandboxAction["type"];

/** The action is not legal in this phase (or its guard refused it). */
export class SessionSandboxTransitionError extends Error {
  override readonly name = "SessionSandboxTransitionError";
  constructor(readonly from: SandboxPhaseName, readonly action: SandboxActionType) {
    super(`The Session sandbox cannot ${action} from ${from}`);
  }
}

type Lifecycle = SandboxPhase & { latestSnapshot: LatestSnapshot };
type Rule<A> = (state: SessionSandboxState, action: A) => Lifecycle | null;
type Rules = { [T in SandboxActionType]: Partial<Record<SandboxPhaseName, Rule<Extract<SandboxAction, { type: T }>>>> };

/** action × phase → next record. A missing entry is an illegal transition; a
 * rule returning null is one its guard refused. */
export const SANDBOX_TRANSITIONS: Rules = SANDBOX_TRANSITIONS_FROM_FSM();

function SANDBOX_TRANSITIONS_FROM_FSM(): Rules {
  return SANDBOX_FSM_TRANSITIONS as unknown as Rules;
}

/** The next record, one version on. Pure; throws SessionSandboxTransitionError. */
export function transition(state: SessionSandboxState, action: SandboxAction): SessionSandboxState {
  const step = stepSessionSandbox(state, action);
  if (!step.ok) {
    throw new SessionSandboxTransitionError(state.phase, action.type);
  }
  const { pendingDiscards, retiredHandles, ...rest } = step.state;
  return {
    ...rest,
    stores: state.stores,
    outputs: state.outputs,
    ...(retiredHandles !== undefined
      ? {
          retiredHandles: retiredHandles.map((entry) => ({
            handle: entry.handle as SandboxHandle,
            released: entry.released,
          })),
        }
      : {}),
    ...(pendingDiscards !== undefined ? { pendingDiscards: [...pendingDiscards] as SnapshotRef[] } : {}),
  } as SessionSandboxState;
}

/** The record of a Session with no stored one. */
export function initialSandboxState(): SessionSandboxState {
  const base = initialSessionSandboxFsmState();
  return {
    phase: "none",
    latestSnapshot: base.latestSnapshot,
    stores: [],
    outputs: false,
    version: base.version,
  };
}

/** The sandbox this record names, if any. */
export function recordedHandle(state: SessionSandboxState): SandboxHandle | undefined {
  return recordedSandboxHandle(state) as SandboxHandle | undefined;
}

/** The version a compare-and-set expects; no record = 0. */
export function stateVersion(saved: SessionSandboxState | undefined): number {
  return saved?.version ?? 0;
}

export function sameRef(a: ResumeRef | undefined, b: ResumeRef | undefined): boolean {
  return sameSandboxRef(a, b);
}

/** Stored snapshots `before` references and `after` no longer does: nothing
 * can reach them once `after` is published, so they are discarded. */
export function droppedSnapshots(before: SessionSandboxState, after: SessionSandboxState): SnapshotRef[] {
  return droppedSandboxSnapshots(before, after) as SnapshotRef[];
}

/** Immutable snapshots named by the durable record are never garbage. */
export function referencesSnapshot(state: SessionSandboxState, ref: ResumeRef): boolean {
  return referencesSandboxSnapshot(state, ref);
}
