import type { Logger } from "@open-managed-agents/observability";
import {
  decideExpiredExecution,
  decideRecoveryFromCanonicalStream,
  type CanonicalTurnEvidence,
  type CoordinationAction,
  type ExecutionLeaseRecord,
} from "@open-managed-agents/session-runtime";
import { decodeSessionEventDocument } from "@open-managed-agents/session-runtime-contract/history";

type DecodedSessionEventDocument = ReturnType<typeof decodeSessionEventDocument>;
import type { SqlClient } from "@open-managed-agents/sql-client";

/**
 * Durable turn-output event types that indicate a turn has already applied
 * work or emitted side effects (matches CF `alarm-and-recovery.ts`).
 * Lifecycle-only events (`session.status_running`, spans) do NOT count.
 */
export const NODE_DURABLE_TURN_OUTPUT_TYPES: ReadonlySet<string> = new Set([
  "agent.message",
  "agent.thinking",
  "agent.tool_use",
  "agent.tool_result",
  "agent.custom_tool_use",
  "agent.mcp_tool_use",
  "agent.mcp_tool_result",
  "session.error",
  "session.outcome_evaluated",
]);

function eventLaneId(event: Record<string, unknown>): string {
  const lane = event.sessionThreadId ?? event.session_thread_id;
  return typeof lane === "string" && lane.length > 0 ? lane : "sthr_primary";
}

function eventProcessedAtMs(event: Record<string, unknown>, fallbackMs: number | null): number | null {
  const raw = event.processedAt ?? event.processed_at;
  if (typeof raw === "string") {
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed)) return parsed;
  }
  return fallbackMs;
}

function stringField(event: Record<string, unknown>, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const value = event[key];
    if (typeof value === "string" && value.length > 0) return value;
  }
  return undefined;
}

export interface NodeCanonicalEventRow {
  decoded: DecodedSessionEventDocument;
  processedAtMs: number | null;
}

/**
 * Inspect canonical events for one expired execution record and decide whether
 * it may be requeued or must be finalized as interrupted because side effects /
 * durable outputs were already emitted.
 *
 * Pure function (no SQL, no clocks) mirroring CF `decideSessionDoSweepForRecord`.
 */
export function decideNodeExecutionRedelivery(
  record: ExecutionLeaseRecord,
  rows: readonly NodeCanonicalEventRow[],
  nowMs: number,
): { action: CoordinationAction | null; evidence?: CanonicalTurnEvidence } {
  const base = decideExpiredExecution(record, nowMs);
  if (base === null || base.type !== "requeue") {
    return { action: base };
  }

  const laneId = record.laneId ?? "sthr_primary";
  const admittedAtMs = Number.isSafeInteger(record.admittedAtMs)
    ? (record.admittedAtMs as number)
    : 0;

  // Order canonically when every row carries a source position, otherwise keep DB order.
  const laneRows = rows
    .filter((row) => eventLaneId(row.decoded.event as unknown as Record<string, unknown>) === laneId)
    .slice();
  if (laneRows.every((row) => row.decoded.position !== undefined)) {
    laneRows.sort((left, right) => {
      const a = left.decoded.position!;
      const b = right.decoded.position!;
      return a.revision - b.revision || a.index - b.index;
    });
  }

  // If this execution already committed its terminal `session.status_idle`
  // (e.g., process crashed between terminal write and artifact publication /
  // settle), allow requeue: `finishCommittedExecution` never re-runs the
  // harness or tools and only completes idempotent post-terminal publication.
  let lastOwnedEventType: string | undefined;
  for (const row of laneRows) {
    if (
      row.decoded.executionId === record.executionId ||
      row.decoded.consumedByExecutionId === record.executionId
    ) {
      lastOwnedEventType = row.decoded.event.type;
    }
  }
  if (lastOwnedEventType === "session.status_idle") {
    return { action: base };
  }

  const inputIndex = laneRows.findIndex((row) => row.decoded.event.id === record.executionId);
  const candidateRows: NodeCanonicalEventRow[] = [];
  for (let index = 0; index < laneRows.length; index += 1) {
    const row = laneRows[index]!;
    const raw = row.decoded.event as unknown as Record<string, unknown>;
    if (raw.id === record.executionId) continue;

    if (row.decoded.executionId === record.executionId) {
      candidateRows.push(row);
      continue;
    }
    // Rows explicitly attributed to another execution belong to that turn, not this one.
    if (row.decoded.executionId !== undefined) continue;

    if (inputIndex >= 0) {
      if (index > inputIndex && eventProcessedAtMs(raw, row.processedAtMs) !== null) {
        candidateRows.push(row);
      }
    } else {
      const stamp = eventProcessedAtMs(raw, row.processedAtMs);
      if (stamp !== null && stamp >= admittedAtMs) {
        candidateRows.push(row);
      }
    }
  }

  const toolUses = new Map<string, boolean>();
  const outputs: Array<{ type: string }> = [];
  let completedOutputCount = 0;

  for (const row of candidateRows) {
    const raw = row.decoded.event as unknown as Record<string, unknown>;
    const type = row.decoded.event.type;
    if (type === "agent.tool_use" || type === "agent.mcp_tool_use") {
      const id = stringField(raw, "id");
      if (id !== undefined) toolUses.set(id, false);
    } else if (type === "agent.tool_result") {
      const id = stringField(raw, "toolUseId", "tool_use_id");
      if (id !== undefined && toolUses.has(id)) toolUses.set(id, true);
    } else if (type === "agent.mcp_tool_result") {
      const id = stringField(raw, "mcpToolUseId", "mcp_tool_use_id");
      if (id !== undefined && toolUses.has(id)) toolUses.set(id, true);
    }
    if (!NODE_DURABLE_TURN_OUTPUT_TYPES.has(type)) continue;
    outputs.push({ type });
    if (
      type === "agent.message" ||
      type === "agent.tool_result" ||
      type === "agent.mcp_tool_result"
    ) {
      completedOutputCount += 1;
    }
  }

  const evidence: CanonicalTurnEvidence = {
    inputAtMs: admittedAtMs,
    eventsAfterInput: outputs,
    unpairedToolUseCount: [...toolUses.values()].filter((resolved) => !resolved).length,
    completedOutputCount,
    providerDispatches: record.attemptCount,
  };

  if (evidence.unpairedToolUseCount > 0) {
    return {
      evidence,
      action: {
        type: "finalize-interrupted",
        executionId: base.executionId,
        ...(base.laneId === undefined ? {} : { laneId: base.laneId }),
        reason: "unpaired_tool_call",
        attemptCount: base.attemptCount,
        maxAttempts: base.maxAttempts,
      },
    };
  }

  if (evidence.eventsAfterInput.length > 0) {
    return {
      evidence,
      action: {
        type: "finalize-interrupted",
        executionId: base.executionId,
        ...(base.laneId === undefined ? {} : { laneId: base.laneId }),
        reason: "input_applied",
        attemptCount: base.attemptCount,
        maxAttempts: base.maxAttempts,
      },
    };
  }

  const streamDecision = decideRecoveryFromCanonicalStream(evidence, {
    maxAttempts: record.maxAttempts,
  });
  if (streamDecision.type === "interrupt") {
    return {
      evidence,
      action: {
        type: "finalize-interrupted",
        executionId: base.executionId,
        ...(base.laneId === undefined ? {} : { laneId: base.laneId }),
        reason: streamDecision.reason,
        attemptCount: base.attemptCount,
        maxAttempts: base.maxAttempts,
      },
    };
  }

  return { evidence, action: base };
}

export interface NodeExecutionRedeliveryDeciderDeps {
  sql: SqlClient;
  logger?: Pick<Logger, "warn">;
}

/**
 * Creates a SQL-backed `decideForRecord` callback for `SqlSessionExecutionStore`
 * (portable across SQLite, PostgreSQL, MySQL, and D1).
 */
export function createNodeExecutionRedeliveryDecider(
  deps: NodeExecutionRedeliveryDeciderDeps,
): (record: ExecutionLeaseRecord, nowMs: number) => Promise<CoordinationAction | null> {
  return async (record: ExecutionLeaseRecord, nowMs: number): Promise<CoordinationAction | null> => {
    const base = decideExpiredExecution(record, nowMs);
    if (base === null || base.type !== "requeue") return base;
    if (!record.workspaceId || !record.sessionId) return base;

    let rows: NodeCanonicalEventRow[];
    try {
      const query = await deps.sql.prepare(`
        SELECT id, processed_at, document
          FROM managed_session_events
         WHERE workspace_id = ? AND session_id = ?
         ORDER BY processed_at ASC, id ASC
      `).bind(record.workspaceId, record.sessionId).all<{
        id: string;
        processed_at: number | string | null;
        document: string;
      }>();
      rows = [];
      for (const row of query.results ?? []) {
        try {
          const decoded = decodeSessionEventDocument(row.document);
          const processedAtMs = row.processed_at === null || row.processed_at === undefined
            ? null
            : Number(row.processed_at);
          rows.push({
            decoded,
            processedAtMs: Number.isFinite(processedAtMs) ? processedAtMs : null,
          });
        } catch {
          // Ignore malformed event rows when gathering recovery evidence.
        }
      }
    } catch {
      // Minimal fixtures without managed_session_events fall back to lease policy.
      return base;
    }

    const { action, evidence } = decideNodeExecutionRedelivery(record, rows, nowMs);
    if (action?.type === "finalize-interrupted" && evidence !== undefined) {
      deps.logger?.warn(
        {
          op: "node.execution.redelivery_interrupted",
          workspaceId: record.workspaceId,
          sessionId: record.sessionId,
          laneId: record.laneId ?? "sthr_primary",
          executionId: record.executionId,
          reason: action.reason,
          appliedEvents: evidence.eventsAfterInput.length,
          completedOutputs: evidence.completedOutputCount,
          unpairedToolUses: evidence.unpairedToolUseCount,
          providerDispatches: evidence.providerDispatches,
        },
        "finalizing expired execution as interrupted to avoid replaying emitted side effects",
      );
    }
    return action;
  };
}
