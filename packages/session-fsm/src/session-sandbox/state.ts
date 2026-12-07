/**
 * Ring-1 SessionSandbox FSM state & pure structural helpers (`INV-S9`, `INV-L6`).
 * Zero external dependencies, zero I/O, zero clocks, zero ambient types.
 */

export type SandboxOpaqueMetadata = Readonly<Record<string, string | number | boolean | null>>;

export interface SandboxHandleRef {
  readonly provider: string;
  readonly runtimeId: string;
  readonly metadata?: SandboxOpaqueMetadata;
}

export interface SandboxResumeRef {
  readonly provider: string;
  readonly ref: string;
  readonly kind: "self" | "snapshot";
  readonly metadata?: SandboxOpaqueMetadata;
}

/** A restore point stored apart from the sandbox: a new one can start from it. */
export type SandboxSnapshotRef = SandboxResumeRef & { readonly kind: "snapshot" };

export type SandboxLatestSnapshot =
  | { readonly status: "none" }
  | { readonly status: "taken"; readonly ref: SandboxSnapshotRef };

export type SandboxPhaseState =
  | { readonly phase: "none" }
  | {
      readonly phase: "running";
      readonly handle: SandboxHandleRef;
      readonly runStartedAt: number;
      readonly pauseRef?: SandboxResumeRef;
    }
  | {
      readonly phase: "paused";
      readonly handle: SandboxHandleRef;
      readonly pauseRef: SandboxResumeRef;
    }
  | {
      readonly phase: "lost";
      readonly pauseRef?: SandboxResumeRef;
    }
  | { readonly phase: "released" };

export type SandboxPhaseName = SandboxPhaseState["phase"];

export interface RetiredSandboxHandle {
  readonly handle: SandboxHandleRef;
  readonly released: boolean;
}

export type SessionSandboxFsmState = SandboxPhaseState & {
  readonly latestSnapshot: SandboxLatestSnapshot;
  readonly pendingDiscards?: readonly SandboxSnapshotRef[];
  readonly retiredHandles?: readonly RetiredSandboxHandle[];
  readonly version: number;
  readonly lifecycleRevision?: number;
};

export function isSandboxSnapshotRef(ref: SandboxResumeRef): ref is SandboxSnapshotRef {
  return ref.kind === "snapshot";
}

/** Initial state for a Session with no stored sandbox record. */
export function initialSessionSandboxFsmState(): SessionSandboxFsmState {
  return {
    phase: "none",
    latestSnapshot: { status: "none" },
    version: 0,
  };
}

/** The live sandbox handle recorded by `state`, if in `running` or `paused`. */
export function recordedSandboxHandle(state: SessionSandboxFsmState): SandboxHandleRef | undefined {
  return state.phase === "running" || state.phase === "paused" ? state.handle : undefined;
}

export function sameSandboxHandle(
  a: SandboxHandleRef | undefined,
  b: SandboxHandleRef | undefined,
): boolean {
  return a !== undefined && b !== undefined && a.provider === b.provider && a.runtimeId === b.runtimeId;
}

export function sameSandboxRef(
  a: SandboxResumeRef | undefined,
  b: SandboxResumeRef | undefined,
): boolean {
  return a !== undefined && b !== undefined && a.provider === b.provider && a.ref === b.ref;
}

/** Deduplicated snapshot refs currently held by `state` (pauseRef + latestSnapshot). */
export function heldSandboxSnapshots(state: SessionSandboxFsmState): SandboxSnapshotRef[] {
  const held: SandboxSnapshotRef[] = [];
  if ("pauseRef" in state && state.pauseRef !== undefined && isSandboxSnapshotRef(state.pauseRef)) {
    held.push(state.pauseRef);
  }
  if (state.latestSnapshot.status === "taken") {
    const latestRef = state.latestSnapshot.ref;
    if (!held.some((other) => sameSandboxRef(other, latestRef))) {
      held.push(latestRef);
    }
  }
  return held;
}

/** Stored snapshots `before` references and `after` no longer holds. */
export function droppedSandboxSnapshots(
  before: SessionSandboxFsmState,
  after: SessionSandboxFsmState,
): SandboxSnapshotRef[] {
  const kept = heldSandboxSnapshots(after);
  const dropped: SandboxSnapshotRef[] = [];
  for (const ref of heldSandboxSnapshots(before)) {
    if (
      !kept.some((other) => sameSandboxRef(other, ref))
      && !dropped.some((other) => sameSandboxRef(other, ref))
    ) {
      dropped.push(ref);
    }
  }
  return dropped;
}

/** Immutable snapshots named by the durable record must never be treated as garbage. */
export function referencesSandboxSnapshot(
  state: SessionSandboxFsmState,
  ref: SandboxResumeRef,
): boolean {
  return (
    (state.latestSnapshot.status === "taken" && sameSandboxRef(state.latestSnapshot.ref, ref))
    || ("pauseRef" in state && state.pauseRef !== undefined && sameSandboxRef(state.pauseRef, ref))
  );
}

/** True when all queued snapshot discards are drained and every retired handle is released. */
export function isSessionSandboxCleanupComplete(state: SessionSandboxFsmState): boolean {
  return (
    (state.pendingDiscards?.length ?? 0) === 0
    && (state.retiredHandles ?? []).every((entry) => entry.released)
  );
}

/** Canonical discrete state key for bounded BFS state-space exploration (omits version/timestamps). */
export function hashSessionSandboxDiscreteState(state: SessionSandboxFsmState): string {
  const handle = recordedSandboxHandle(state);
  const handleKey = handle ? `${handle.provider}:${handle.runtimeId}` : "-";
  const pauseKey = "pauseRef" in state && state.pauseRef !== undefined
    ? `${state.pauseRef.provider}:${state.pauseRef.kind}:${state.pauseRef.ref}`
    : "-";
  const snapKey = state.latestSnapshot.status === "taken"
    ? `${state.latestSnapshot.ref.provider}:${state.latestSnapshot.ref.ref}`
    : "-";
  const pendingKey = (state.pendingDiscards ?? [])
    .map((ref) => `${ref.provider}:${ref.ref}`)
    .sort()
    .join(",");
  const retiredKey = (state.retiredHandles ?? [])
    .map((entry) => `${entry.handle.provider}:${entry.handle.runtimeId}:${entry.released ? "1" : "0"}`)
    .sort()
    .join(",");
  return `${state.phase}|h=${handleKey}|p=${pauseKey}|s=${snapKey}|pd=[${pendingKey}]|rh=[${retiredKey}]`;
}
