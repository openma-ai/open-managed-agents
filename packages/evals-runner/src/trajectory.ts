// Trajectory retrieval and on-demand assembly for eval trials (both `messages`
// and `harbor` runs). Shared by HTTP eval routes across Node and Cloudflare.

import {
  buildTrajectory,
  type SessionRecord,
  type StoredEvent,
  type Trajectory,
} from "@open-managed-agents/shared";
import { encodeRuntimeHistoryEvent } from "@open-managed-agents/managed-agents-adapters-runtime";
import type { KvStore } from "@open-managed-agents/kv-store";
import type { EvalSessionRuntime } from "./runtime";
import { kvKey, type EvalRunRecord, type EvalTaskResult, type EvalTrialResult } from "./types";

/** Read a persisted OMA Trajectory v1 blob stored by the messages eval runner. */
export async function readStoredEvalTrajectory(
  kv: KvStore,
  tenantId: string,
  trajectoryId: string,
): Promise<Trajectory | null> {
  const raw = await kv.get(kvKey(tenantId, "trajectory", trajectoryId));
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<Trajectory>;
    if (!parsed || typeof parsed !== "object" || parsed.schema_version !== "oma.trajectory.v1") {
      return null;
    }
    return parsed as Trajectory;
  } catch {
    return null;
  }
}

export interface BuiltEvalTrialTrajectory {
  trajectory: Trajectory;
  totalCostUsd?: number;
}

/**
 * Assemble an OMA Trajectory v1 envelope on demand from an eval trial's managed
 * Session. Works for both `messages` and `harbor` (agent or oracle) runs.
 */
export async function buildEvalTrialTrajectory(
  runtime: EvalSessionRuntime,
  run: EvalRunRecord,
  task: EvalTaskResult,
  trial: EvalTrialResult,
): Promise<BuiltEvalTrialTrajectory | null> {
  const sessionId = trial.session_id;
  if (!sessionId) return null;

  const snapshot = runtime.sessionSnapshot
    ? await runtime.sessionSnapshot(sessionId)
    : null;

  let agentSnapshot: Record<string, unknown>;
  let environmentSnapshot: Record<string, unknown>;
  let sessionStatus: string | undefined;
  let sessionCreatedAt: string;
  let usage: {
    input_tokens?: number;
    output_tokens?: number;
    cache_read_input_tokens?: number;
    cache_creation_input_tokens?: number;
  } | undefined;
  let totalCostUsd: number | undefined;

  if (snapshot !== null) {
    agentSnapshot = snapshot.agent;
    environmentSnapshot = snapshot.environment;
    sessionStatus = snapshot.status;
    sessionCreatedAt = snapshot.created_at;
    usage = snapshot.usage;
    totalCostUsd = snapshot.total_cost_usd;
  } else {
    const agentId =
      run.agent_id ?? (run.mode === "oracle" ? await runtime.oracleAgentId() : "");
    const environmentId =
      run.environment_id ??
      (task.image_alias ? run.environments?.[task.image_alias] : undefined) ??
      "";
    const configs = await runtime.trajectoryConfigs(agentId, environmentId);
    agentSnapshot = configs.agent;
    environmentSnapshot = configs.environment;
    sessionStatus = (await runtime.status(sessionId)) ?? "terminated";
    sessionCreatedAt = trial.started_at ?? run.created_at;
  }

  const session = {
    id: sessionId,
    agent_id: run.agent_id ?? String(agentSnapshot.id ?? ""),
    environment_id:
      run.environment_id ??
      (task.image_alias ? run.environments?.[task.image_alias] : undefined) ??
      String(environmentSnapshot.id ?? ""),
    title: `eval ${run.id} · ${task.id} #${trial.trial_index}`,
    status: sessionStatus ?? "idle",
    created_at: sessionCreatedAt,
    agent_snapshot: agentSnapshot,
    environment_snapshot: environmentSnapshot,
  } as unknown as SessionRecord;

  const trajectory = await buildTrajectory(session, {
    fetchAllEvents: async (): Promise<StoredEvent[]> => {
      const events = await runtime.listEvents(sessionId);
      return events.map((event, index) => ({
        seq: index + 1,
        type: event.type,
        data: JSON.stringify(encodeRuntimeHistoryEvent(event as never)),
        ts:
          typeof event.processedAt === "string"
            ? event.processedAt
            : typeof event.processed_at === "string"
              ? event.processed_at
              : sessionCreatedAt,
      }));
    },
    fetchFullStatus: async () => ({
      status: sessionStatus ?? (await runtime.status(sessionId)) ?? "terminated",
      ...(usage ? { usage } : {}),
    }),
  });

  trajectory.task_id = task.id;
  trajectory.group_id = run.id;
  if (trial.trajectory_id) {
    trajectory.trajectory_id = trial.trajectory_id;
  }
  if (trial.agent_timed_out) {
    trajectory.outcome = "timeout";
  } else if (trial.status === "failed" && trajectory.outcome === "running") {
    trajectory.outcome = "failure";
  } else if (trial.status === "cancelled" && trajectory.outcome === "running") {
    trajectory.outcome = "interrupted";
  }
  if (trial.reward !== undefined) {
    trajectory.reward = {
      raw_rewards: trial.rewards ?? { reward: trial.reward },
      final_reward: trial.reward,
    };
  }

  return {
    trajectory,
    ...(totalCostUsd !== undefined ? { totalCostUsd } : {}),
  };
}
