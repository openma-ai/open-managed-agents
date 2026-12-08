import type { EnvironmentWorkExecutionFence } from "./port";

export type WorkStartupFailureReason =
  | "model_unavailable"
  | "anthropic_protocol_required"
  | "preparation_failed";

/** Captured before resolving/starting the harness; never refreshed on failure. */
export interface SettleWorkStartupFailure {
  claim: EnvironmentWorkExecutionFence;
  revision: number;
  processedAt: string;
  reason?: WorkStartupFailureReason;
}

export interface WorkStartupFailurePersistencePort {
  captureStartupBoundary(claim: EnvironmentWorkExecutionFence): Promise<number | null>;
  settleStartupFailure(input: SettleWorkStartupFailure): Promise<"committed" | "rejected">;
}
