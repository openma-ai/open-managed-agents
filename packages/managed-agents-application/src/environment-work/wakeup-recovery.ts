import type { EnvironmentWorkStore } from "@open-managed-agents/environment-work-store";
import type { EnvironmentWorkWakeupPort } from "@open-managed-agents/managed-agents-ports/environment-work/wakeup";

export const DEFAULT_CLAIMABLE_WORK_RECLAIM_MS = 60_000;

/**
 * Re-wakes Environment Workers for queued Work whose delivery/reservation aged out
 * OR lease-expired starting/active Work whose Session still has pending canonical work.
 */
export async function recoverClaimableWorkWakeups(input: {
  store: Pick<EnvironmentWorkStore, "listClaimableWakeups">;
  wakeup: EnvironmentWorkWakeupPort;
  clock: { now(): Date };
  sessionNeedsRecovery(scope: { workspaceId: string; sessionId: string }): Promise<boolean>;
  limit?: number;
  reclaimOlderThanMs?: number;
  onError?: (error: unknown) => void;
}): Promise<{ scanned: number; woken: number }> {
  if (!input.store.listClaimableWakeups) return { scanned: 0, woken: 0 };
  const nowDate = input.clock.now();
  const reclaimBefore = new Date(
    nowDate.getTime() - (input.reclaimOlderThanMs ?? DEFAULT_CLAIMABLE_WORK_RECLAIM_MS),
  );
  const rows = await input.store.listClaimableWakeups({
    now: nowDate.toISOString(),
    reclaimBefore: reclaimBefore.toISOString(),
    limit: input.limit ?? 20,
  });
  const wokenEnvironments = new Set<string>();
  let woken = 0;
  for (const row of rows) {
    const envKey = `${row.workspaceId}\0${row.environmentId}`;
    if (wokenEnvironments.has(envKey)) continue;
    if (row.state !== "queued") {
      let needsRecovery = false;
      try {
        needsRecovery = await input.sessionNeedsRecovery({
          workspaceId: row.workspaceId,
          sessionId: row.sessionId,
        });
      } catch (error) {
        if (!input.onError) throw error;
        input.onError(error);
        continue;
      }
      if (!needsRecovery) continue;
    }
    try {
      await input.wakeup.notifyRunStarted({
        workspaceId: row.workspaceId,
        environmentId: row.environmentId,
        sessionId: row.sessionId,
        workId: row.workId,
        occurredAt: row.createdAt,
      });
      wokenEnvironments.add(envKey);
      woken += 1;
    } catch (error) {
      if (!input.onError) throw error;
      input.onError(error);
    }
  }
  return { scanned: rows.length, woken };
}
