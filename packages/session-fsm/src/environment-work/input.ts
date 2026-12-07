import type {
  EnvironmentWorkClaimRecord,
  EnvironmentWorkDataRecord,
  EnvironmentWorkState,
} from "./state";

export interface EnsureSessionEnvironmentWorkInput {
  readonly type: "ensure_session";
  readonly workspaceId: string;
  readonly environmentId: string;
  readonly workId: string;
  readonly sessionId: string;
  readonly createdAtMs: number;
  readonly heartbeatTtlSeconds?: number;
}

export interface InsertEnvironmentWorkInput {
  readonly type: "insert";
  readonly workspaceId: string;
  readonly environmentId: string;
  readonly workId: string;
  readonly data: EnvironmentWorkDataRecord;
  readonly state?: EnvironmentWorkState;
  readonly createdAtMs: number;
  readonly acknowledgedAtMs?: number | null;
  readonly startedAtMs?: number | null;
  readonly latestHeartbeatAtMs?: number | null;
  readonly stopRequestedAtMs?: number | null;
  readonly stoppedAtMs?: number | null;
  readonly claim?: EnvironmentWorkClaimRecord | null;
  readonly heartbeatTtlSeconds?: number;
}

export interface ClaimAvailableEnvironmentWorkInput {
  readonly type: "claim_available";
  readonly workspaceId: string;
  readonly environmentId: string;
  readonly claimedAtMs: number;
  readonly reclaimBeforeMs: number;
  readonly workerId: string | null;
  readonly heartbeatTtlSeconds: number;
}

export interface AcknowledgeEnvironmentWorkInput {
  readonly type: "acknowledge";
  readonly workspaceId: string;
  readonly environmentId: string;
  readonly workId: string;
  readonly nowMs: number;
}

export interface HeartbeatEnvironmentWorkInput {
  readonly type: "heartbeat";
  readonly workspaceId: string;
  readonly environmentId: string;
  readonly workId: string;
  readonly nowMs: number;
  readonly desiredTtlSeconds?: number;
  readonly expectedLastHeartbeat?: "NO_HEARTBEAT" | number | null;
}

export interface StopEnvironmentWorkInput {
  readonly type: "stop";
  readonly workspaceId: string;
  readonly environmentId: string;
  readonly workId: string;
  readonly nowMs: number;
  readonly force?: boolean;
}

export type EnvironmentWorkPoolInput =
  | EnsureSessionEnvironmentWorkInput
  | InsertEnvironmentWorkInput
  | ClaimAvailableEnvironmentWorkInput
  | AcknowledgeEnvironmentWorkInput
  | HeartbeatEnvironmentWorkInput
  | StopEnvironmentWorkInput;
