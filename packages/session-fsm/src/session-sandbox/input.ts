import type { SandboxHandleRef, SandboxResumeRef, SandboxSnapshotRef } from "./state";

/** All discrete inputs driving `SessionSandbox` transitions. */
export type SessionSandboxInput =
  /** A new sandbox acquired with nothing to restore (unless preparedFallback is set). */
  | {
      readonly type: "acquire";
      readonly handle: SandboxHandleRef;
      readonly at: number;
      readonly preparedFallback?: true;
    }
  /** The recorded sandbox found again; a paused sandbox wakes into running. */
  | { readonly type: "attach"; readonly handle: SandboxHandleRef; readonly at: number }
  /** Lifetime refresh: the same sandbox enters a fresh continuous run. */
  | { readonly type: "renew"; readonly handle: SandboxHandleRef; readonly at: number }
  /** Idle pause: snapshot-kind pause refs also advance latestSnapshot. */
  | { readonly type: "idlePause"; readonly pauseRef: SandboxResumeRef }
  /** Woken from pause or lost state via recorded restore point. */
  | { readonly type: "resume"; readonly handle: SandboxHandleRef; readonly at: number }
  /** A new sandbox started from an explicit snapshot restore point. */
  | {
      readonly type: "restoreFromSnapshot";
      readonly handle: SandboxHandleRef;
      readonly at: number;
      readonly ref: SandboxSnapshotRef;
    }
  /** Publish a newer snapshot; previously held snapshots become discard candidates. */
  | { readonly type: "publishSnapshot"; readonly ref: SandboxSnapshotRef }
  /** Sandbox failed or went missing; optionally retire the previous handle tombstone. */
  | { readonly type: "lose"; readonly retire?: boolean }
  /** Session ended permanently; clears latestSnapshot and retires live handle if any. */
  | { readonly type: "release" }
  /** Acknowledge vendor deletion of queued snapshots under CAS. */
  | { readonly type: "discarded"; readonly refs: readonly SandboxSnapshotRef[] }
  /** Queue an orphaned/losing-candidate snapshot for durable deletion if unreferenced. */
  | { readonly type: "queueDiscard"; readonly ref: SandboxSnapshotRef }
  /** Atomically record a handle tombstone prior to async provider release. */
  | { readonly type: "retireHandle"; readonly handle: SandboxHandleRef }
  /** Mark a previously retired handle tombstone as released by the provider. */
  | { readonly type: "handleReleased"; readonly handle: SandboxHandleRef };

export type SessionSandboxInputType = SessionSandboxInput["type"];

/** True for bookkeeping actions that must not advance `lifecycleRevision`. */
export function isSandboxMetadataOnlyInput(type: SessionSandboxInputType): boolean {
  return (
    type === "retireHandle"
    || type === "handleReleased"
    || type === "queueDiscard"
    || type === "discarded"
  );
}
