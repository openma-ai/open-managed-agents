import {
  modelEgress,
  type ModelEgress,
  type SessionBudgetGate,
} from "@open-managed-agents/domain/sessions";

const UNSCOPED_ATTEMPT_KEY = "__unscoped__";

interface BudgetGateEntry {
  readonly attemptId: string;
  readonly gate: SessionBudgetGate;
  readonly registeredAtMs: number;
}

/**
 * Live SessionBudgetGate instances for in-flight Node turns, keyed by
 * (sessionId, attemptId) so a stale attempt can never clear or overwrite
 * a newer attempt's gate. Sandbox inference-proxy and Pi share this gate ->
 * domain modelEgress only.
 */
const GATES = new Map<string, Map<string, BudgetGateEntry>>();

export function registerNodeSessionBudgetGate(
  sessionId: string,
  gate: SessionBudgetGate | null | undefined,
  attemptId?: string,
  registeredAtMs: number = Date.now(),
): () => void {
  const key = attemptId ?? UNSCOPED_ATTEMPT_KEY;
  if (!gate) {
    clearNodeSessionBudgetGate(sessionId, key);
    return () => {};
  }
  let attempts = GATES.get(sessionId);
  if (attempts === undefined) {
    attempts = new Map();
    GATES.set(sessionId, attempts);
  }
  // Re-insert so the most recently registered attempt is last in iteration order.
  attempts.delete(key);
  attempts.set(key, { attemptId: key, gate, registeredAtMs });
  return () => {
    clearNodeSessionBudgetGate(sessionId, key);
  };
}

export function clearNodeSessionBudgetGate(
  sessionId: string,
  attemptId?: string,
): void {
  if (attemptId === undefined) {
    GATES.delete(sessionId);
    return;
  }
  const attempts = GATES.get(sessionId);
  if (attempts === undefined) return;
  attempts.delete(attemptId);
  if (attempts.size === 0) GATES.delete(sessionId);
}

/** Domain ModelEgress for the session's live gate, or null when inactive. */
export function nodeSessionModelEgress(
  sessionId: string,
  attemptId?: string,
): ModelEgress | null {
  const attempts = GATES.get(sessionId);
  if (attempts === undefined || attempts.size === 0) return null;
  if (attemptId !== undefined) {
    return modelEgress(attempts.get(attemptId)?.gate ?? null);
  }
  let latest: BudgetGateEntry | undefined;
  for (const entry of attempts.values()) latest = entry;
  return modelEgress(latest?.gate ?? null);
}

export interface NodeSessionBudgetGateEntryView {
  sessionId: string;
  attemptId: string;
  registeredAtMs: number;
}

/** Snapshot of all currently registered attempt budget gates (diagnostics & reconciler). */
export function listNodeSessionBudgetGateEntries(): NodeSessionBudgetGateEntryView[] {
  const entries: NodeSessionBudgetGateEntryView[] = [];
  for (const [sessionId, attempts] of GATES) {
    for (const entry of attempts.values()) {
      entries.push({
        sessionId,
        attemptId: entry.attemptId,
        registeredAtMs: entry.registeredAtMs,
      });
    }
  }
  return entries;
}

/** Drop any budget gate entry whose attemptId is not in `ownedAttemptIds`. */
export function reconcileNodeSessionBudgetGates(
  ownedAttemptIds: ReadonlySet<string>,
): number {
  let dropped = 0;
  for (const [sessionId, attempts] of [...GATES.entries()]) {
    for (const attemptId of [...attempts.keys()]) {
      if (!ownedAttemptIds.has(attemptId)) {
        attempts.delete(attemptId);
        dropped += 1;
      }
    }
    if (attempts.size === 0) GATES.delete(sessionId);
  }
  return dropped;
}
