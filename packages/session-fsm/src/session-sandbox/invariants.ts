import { FsmInvariantError, type InvariantViolation, type StepResult } from "../types";
import type { SessionSandboxEffect, SessionSandboxRejectionReason } from "./effect";
import { isSandboxMetadataOnlyInput, type SessionSandboxInput } from "./input";
import {
  droppedSandboxSnapshots,
  recordedSandboxHandle,
  referencesSandboxSnapshot,
  sameSandboxHandle,
  sameSandboxRef,
  type SandboxHandleRef,
  type SandboxResumeRef,
  type SessionSandboxFsmState,
} from "./state";

function hasValidHandle(handle: SandboxHandleRef | undefined): handle is SandboxHandleRef {
  return (
    handle !== undefined
    && typeof handle.provider === "string"
    && handle.provider.length > 0
    && typeof handle.runtimeId === "string"
    && handle.runtimeId.length > 0
  );
}

function hasValidResumeRef(ref: SandboxResumeRef | undefined): ref is SandboxResumeRef {
  return (
    ref !== undefined
    && typeof ref.provider === "string"
    && ref.provider.length > 0
    && typeof ref.ref === "string"
    && ref.ref.length > 0
    && (ref.kind === "self" || ref.kind === "snapshot")
  );
}

/**
 * Executable Ring-1 state invariant checker for `SessionSandboxFsmState` (`INV-S9`, `INV-L6`).
 */
export function checkSessionSandboxInvariants(
  state: SessionSandboxFsmState,
): InvariantViolation[] {
  const violations: InvariantViolation[] = [];
  const raw = state as unknown as Record<string, unknown>;

  if (!Number.isSafeInteger(state.version) || state.version < 0) {
    violations.push({
      id: "INV-S9",
      message: `sandbox version=${state.version} must be a non-negative safe integer`,
    });
  }
  if (
    state.lifecycleRevision !== undefined
    && (!Number.isSafeInteger(state.lifecycleRevision) || state.lifecycleRevision < 0)
  ) {
    violations.push({
      id: "INV-S9",
      message: `sandbox lifecycleRevision=${state.lifecycleRevision} must be a non-negative safe integer`,
    });
  }

  switch (state.phase) {
    case "none": {
      if (raw.handle !== undefined || raw.runStartedAt !== undefined || raw.pauseRef !== undefined) {
        violations.push({
          id: "INV-S9",
          message: `phase="none" must not carry handle, runStartedAt, or pauseRef`,
        });
      }
      break;
    }
    case "released": {
      if (raw.handle !== undefined || raw.runStartedAt !== undefined || raw.pauseRef !== undefined) {
        violations.push({
          id: "INV-S9",
          message: `phase="released" must not carry handle, runStartedAt, or pauseRef`,
        });
      }
      if (state.latestSnapshot.status !== "none") {
        violations.push({
          id: "INV-S9",
          message: `phase="released" must clear latestSnapshot to none`,
        });
      }
      break;
    }
    case "running": {
      if (!hasValidHandle(state.handle)) {
        violations.push({ id: "INV-S9", message: `phase="running" requires a valid handle` });
      }
      if (typeof state.runStartedAt !== "number" || !Number.isFinite(state.runStartedAt)) {
        violations.push({
          id: "INV-S9",
          message: `phase="running" requires a finite runStartedAt`,
        });
      }
      if (state.pauseRef !== undefined && !hasValidResumeRef(state.pauseRef)) {
        violations.push({ id: "INV-S9", message: `phase="running" has invalid pauseRef` });
      }
      break;
    }
    case "paused": {
      if (raw.runStartedAt !== undefined) {
        violations.push({ id: "INV-S9", message: `phase="paused" must not carry runStartedAt` });
      }
      if (!hasValidHandle(state.handle)) {
        violations.push({ id: "INV-S9", message: `phase="paused" requires a valid handle` });
      }
      if (!hasValidResumeRef(state.pauseRef)) {
        violations.push({ id: "INV-S9", message: `phase="paused" requires a valid pauseRef` });
      }
      break;
    }
    case "lost": {
      if (raw.handle !== undefined || raw.runStartedAt !== undefined) {
        violations.push({
          id: "INV-S9",
          message: `phase="lost" must not carry handle or runStartedAt`,
        });
      }
      if (state.pauseRef !== undefined && !hasValidResumeRef(state.pauseRef)) {
        violations.push({ id: "INV-S9", message: `phase="lost" has invalid pauseRef` });
      }
      break;
    }
  }

  if (state.latestSnapshot.status === "taken") {
    if (!hasValidResumeRef(state.latestSnapshot.ref) || state.latestSnapshot.ref.kind !== "snapshot") {
      violations.push({
        id: "INV-S9",
        message: `latestSnapshot status="taken" requires a valid snapshot ref`,
      });
    }
  }

  const liveHandle = recordedSandboxHandle(state);
  const seenRetired: SandboxHandleRef[] = [];
  for (const entry of state.retiredHandles ?? []) {
    if (!hasValidHandle(entry.handle) || typeof entry.released !== "boolean") {
      violations.push({
        id: "INV-S9",
        message: `retiredHandles entry has invalid handle or non-boolean released flag`,
      });
      continue;
    }
    if (seenRetired.some((other) => sameSandboxHandle(other, entry.handle))) {
      violations.push({
        id: "INV-S9",
        message: `duplicate retiredHandle entry (${entry.handle.provider}:${entry.handle.runtimeId})`,
      });
    } else {
      seenRetired.push(entry.handle);
    }
    if (liveHandle && sameSandboxHandle(liveHandle, entry.handle)) {
      violations.push({
        id: "INV-S9",
        message: `live handle (${liveHandle.provider}:${liveHandle.runtimeId}) is present in retiredHandles`,
      });
    }
    if (!entry.released && !hasValidHandle(entry.handle)) {
      violations.push({
        id: "INV-L6",
        message: `unreleased retired handle cannot be cleaned up without valid provider/runtimeId`,
      });
    }
  }

  const seenDiscards: SandboxResumeRef[] = [];
  for (const ref of state.pendingDiscards ?? []) {
    if (!hasValidResumeRef(ref) || ref.kind !== "snapshot") {
      violations.push({
        id: "INV-S9",
        message: `pendingDiscards contains non-snapshot or invalid ref`,
      });
      continue;
    }
    if (seenDiscards.some((other) => sameSandboxRef(other, ref))) {
      violations.push({
        id: "INV-S9",
        message: `duplicate pendingDiscard entry (${ref.provider}:${ref.ref})`,
      });
    } else {
      seenDiscards.push(ref);
    }
    if (referencesSandboxSnapshot(state, ref)) {
      violations.push({
        id: "INV-S9",
        message: `pendingDiscards contains live referenced snapshot (${ref.provider}:${ref.ref})`,
      });
    }
  }

  return violations;
}

/**
 * Executable Ring-1 transition invariant checker across pre-state, input, and `StepResult`
 * (`INV-S9`, `INV-L6`).
 */
export function checkSessionSandboxTransitionInvariants(
  before: SessionSandboxFsmState,
  input: SessionSandboxInput,
  result: StepResult<SessionSandboxFsmState, SessionSandboxEffect, SessionSandboxRejectionReason>,
): InvariantViolation[] {
  const violations: InvariantViolation[] = [];

  if (!result.ok) {
    if (result.state !== before) {
      violations.push({
        id: "INV-S9",
        message: `rejected ${input.type} must return unchanged state reference`,
      });
    }
    return violations;
  }

  const after = result.state;
  violations.push(...checkSessionSandboxInvariants(after));

  if (after.version !== before.version + 1) {
    violations.push({
      id: "INV-S9",
      message: `version must increment by 1 (${before.version} -> ${after.version})`,
    });
  }

  const metadataOnly = isSandboxMetadataOnlyInput(input.type);
  if (metadataOnly) {
    if (after.lifecycleRevision !== before.lifecycleRevision) {
      violations.push({
        id: "INV-S9",
        message: `metadata action ${input.type} mutated lifecycleRevision (${String(before.lifecycleRevision)} -> ${String(after.lifecycleRevision)})`,
      });
    }
  } else {
    const expectedRev = (before.lifecycleRevision ?? 0) + 1;
    if (after.lifecycleRevision !== expectedRev) {
      violations.push({
        id: "INV-S9",
        message: `lifecycle action ${input.type} produced lifecycleRevision=${String(after.lifecycleRevision)}, expected ${expectedRev}`,
      });
    }
  }

  if (before.phase === "released" && (after.phase !== "released" || !metadataOnly)) {
    violations.push({
      id: "INV-S9",
      message: `released phase must remain released and only permit metadata cleanup (got ${input.type} -> ${after.phase})`,
    });
  }

  const afterRetired = after.retiredHandles ?? [];
  for (const prevEntry of before.retiredHandles ?? []) {
    const matching = afterRetired.find((entry) => sameSandboxHandle(entry.handle, prevEntry.handle));
    if (!matching) {
      violations.push({
        id: "INV-S9",
        message: `retired tombstone (${prevEntry.handle.provider}:${prevEntry.handle.runtimeId}) was removed`,
      });
    } else if (prevEntry.released && !matching.released) {
      violations.push({
        id: "INV-S9",
        message: `retired tombstone (${prevEntry.handle.provider}:${prevEntry.handle.runtimeId}) regressed released=true -> false`,
      });
    }
  }

  const afterPending = after.pendingDiscards ?? [];
  for (const dropped of droppedSandboxSnapshots(before, after)) {
    if (!afterPending.some((ref) => sameSandboxRef(ref, dropped))) {
      violations.push({
        id: "INV-L6",
        message: `dropped snapshot (${dropped.provider}:${dropped.ref}) was not queued in pendingDiscards`,
      });
    }
  }

  if (input.type === "release" || (input.type === "lose" && input.retire)) {
    const prevHandle = recordedSandboxHandle(before);
    if (
      prevHandle
      && !afterRetired.some((entry) => sameSandboxHandle(entry.handle, prevHandle))
    ) {
      violations.push({
        id: "INV-L6",
        message: `${input.type} left live handle (${prevHandle.provider}:${prevHandle.runtimeId}) unretired`,
      });
    }
  }

  return violations;
}

export function assertSessionSandboxInvariants(
  state: SessionSandboxFsmState,
  context?: string,
): void {
  const violations = checkSessionSandboxInvariants(state);
  if (violations.length > 0) {
    throw new FsmInvariantError(violations, context);
  }
}
