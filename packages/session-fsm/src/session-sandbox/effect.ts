import type { SandboxHandleRef, SandboxPhaseName, SandboxSnapshotRef } from "./state";
import type { SessionSandboxInputType } from "./input";

export type SessionSandboxEffect =
  | {
      readonly type: "lifecycle_transitioned";
      readonly from: SandboxPhaseName;
      readonly to: SandboxPhaseName;
      readonly action: SessionSandboxInputType;
      readonly version: number;
      readonly lifecycleRevision: number;
    }
  | { readonly type: "handle_retired"; readonly handle: SandboxHandleRef }
  | { readonly type: "handle_released"; readonly handle: SandboxHandleRef }
  | { readonly type: "snapshot_discard_queued"; readonly ref: SandboxSnapshotRef }
  | { readonly type: "snapshots_discarded"; readonly refs: readonly SandboxSnapshotRef[] };

export type SessionSandboxRejectionReason =
  | "illegal_phase_transition"
  | "snapshot_requires_restore"
  | "cannot_retire_recorded_handle"
  | "handle_retired"
  | "snapshot_pending_discard";
