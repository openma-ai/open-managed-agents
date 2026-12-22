/**
 * SQL-backed `WorkspaceUsageSourcePort` over the shared `SqlClient` contract.
 *
 * Works identically on SQLite, PostgreSQL, MySQL, and Cloudflare D1 using the
 * existing `managed_sessions` and `usage_events` tables (zero schema changes):
 *   - `managed_sessions`: sums exact `usage.list_cost_pico` (falling back to
 *     `usage.listCost.amountMinor`), `sessions_created`, token totals, active
 *     seconds, and server tool call counts.
 *   - `usage_events`: groups `SUM(value)` by `kind` (e.g.
 *     `sandbox_active_seconds`, `session_alive_seconds`,
 *     `browser_active_seconds`, or custom operator-emitted virtual units).
 */

import type {
  WorkspaceUsageQuery,
  WorkspaceUsageSnapshot,
  WorkspaceUsageSourcePort,
} from "@open-managed-agents/managed-agents-application";
import type { SqlClient } from "@open-managed-agents/sql-client";

const PICO_PER_MINOR_USD = 10_000_000_000n;
const UNSIGNED_INTEGER_STRING = /^(0|[1-9]\d*)$/;
const DECIMAL_ZERO_FRACTION = /^(\d+)(?:\.0+)?$/;
const DEFAULT_PAGE_SIZE = 500;

export interface SqlWorkspaceUsageSourceOptions {
  /** Batch size when scanning `managed_sessions` (default 500). */
  pageSize?: number;
  /** Whether to aggregate `usage_events` alongside `managed_sessions` (default true). */
  includeUsageEvents?: boolean;
}

interface SessionDocumentRow {
  id: string;
  created_at: number | string;
  document: string;
}

interface UsageAggregateRow {
  kind: string;
  total_value: number | string | bigint | null;
}

interface SessionUsageProjection {
  usage?: {
    list_cost_pico?: string | null;
    listCost?: { amountMinor?: string } | null;
    inputTokens?: number;
    outputTokens?: number;
    cacheReadInputTokens?: number;
    cacheCreation?: {
      ephemeralFiveMinuteInputTokens?: number;
      ephemeralOneHourInputTokens?: number;
    };
    activeSeconds?: number;
    serverToolUse?: {
      webFetchRequests?: number;
      webSearchRequests?: number;
    } | null;
  };
  stats?: {
    activeSeconds?: number;
  };
}

function toNonNegativeBigInt(raw: unknown): bigint {
  if (typeof raw === "bigint") return raw > 0n ? raw : 0n;
  if (typeof raw === "number") {
    if (!Number.isFinite(raw) || raw <= 0) return 0n;
    return BigInt(Math.trunc(raw));
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    const match = DECIMAL_ZERO_FRACTION.exec(trimmed);
    if (match) return BigInt(match[1]);
  }
  return 0n;
}

function addUnit(target: Record<string, bigint>, unit: string, delta: bigint): void {
  if (delta <= 0n) return;
  target[unit] = (target[unit] ?? 0n) + delta;
}

function extractSessionListCostPico(doc: SessionUsageProjection): bigint {
  const exact = doc.usage?.list_cost_pico;
  if (typeof exact === "string" && UNSIGNED_INTEGER_STRING.test(exact)) {
    return BigInt(exact);
  }
  const minor = doc.usage?.listCost?.amountMinor;
  if (typeof minor === "string" && UNSIGNED_INTEGER_STRING.test(minor)) {
    return BigInt(minor) * PICO_PER_MINOR_USD;
  }
  return 0n;
}

export class SqlWorkspaceUsageSource implements WorkspaceUsageSourcePort {
  private readonly pageSize: number;
  private readonly includeUsageEvents: boolean;

  constructor(
    private readonly client: SqlClient,
    options: SqlWorkspaceUsageSourceOptions = {},
  ) {
    this.pageSize = Math.max(1, Math.min(2_000, Math.floor(options.pageSize ?? DEFAULT_PAGE_SIZE)));
    this.includeUsageEvents = options.includeUsageEvents ?? true;
  }

  async readWorkspaceUsage(query: WorkspaceUsageQuery): Promise<WorkspaceUsageSnapshot> {
    let modelListCostPico = 0n;
    const virtualUnits: Record<string, bigint> = {};

    await this.aggregateManagedSessions(query, (doc) => {
      modelListCostPico += extractSessionListCostPico(doc);
      addUnit(virtualUnits, "sessions_created", 1n);
      addUnit(virtualUnits, "input_tokens", toNonNegativeBigInt(doc.usage?.inputTokens));
      addUnit(virtualUnits, "output_tokens", toNonNegativeBigInt(doc.usage?.outputTokens));
      addUnit(virtualUnits, "cache_read_input_tokens", toNonNegativeBigInt(doc.usage?.cacheReadInputTokens));
      const cacheCreation =
        toNonNegativeBigInt(doc.usage?.cacheCreation?.ephemeralFiveMinuteInputTokens)
        + toNonNegativeBigInt(doc.usage?.cacheCreation?.ephemeralOneHourInputTokens);
      addUnit(virtualUnits, "cache_creation_input_tokens", cacheCreation);
      addUnit(
        virtualUnits,
        "session_active_seconds",
        toNonNegativeBigInt(doc.usage?.activeSeconds ?? doc.stats?.activeSeconds),
      );
      addUnit(virtualUnits, "web_fetch_requests", toNonNegativeBigInt(doc.usage?.serverToolUse?.webFetchRequests));
      addUnit(virtualUnits, "web_search_requests", toNonNegativeBigInt(doc.usage?.serverToolUse?.webSearchRequests));
    });

    if (this.includeUsageEvents) {
      await this.aggregateUsageEvents(query, virtualUnits);
    }

    return { modelListCostPico, virtualUnits };
  }

  private async aggregateManagedSessions(
    query: WorkspaceUsageQuery,
    visit: (doc: SessionUsageProjection) => void,
  ): Promise<void> {
    let cursorCreatedAt: number | null = null;
    let cursorId: string | null = null;

    for (;;) {
      const conditions = ["workspace_id = ?"];
      const params: Array<string | number> = [query.workspaceId];
      if (query.sinceMs !== undefined) {
        conditions.push("created_at >= ?");
        params.push(query.sinceMs);
      }
      if (query.untilMs !== undefined) {
        conditions.push("created_at < ?");
        params.push(query.untilMs);
      }
      if (cursorCreatedAt !== null && cursorId !== null) {
        conditions.push("(created_at > ? OR (created_at = ? AND id > ?))");
        params.push(cursorCreatedAt, cursorCreatedAt, cursorId);
      }
      params.push(this.pageSize);

      const result = await this.client
        .prepare(
          `SELECT id, created_at, document
             FROM managed_sessions
            WHERE ${conditions.join(" AND ")}
            ORDER BY created_at ASC, id ASC
            LIMIT ?`,
        )
        .bind(...params)
        .all<SessionDocumentRow>();

      const rows = result.results ?? [];
      if (rows.length === 0) break;

      for (const row of rows) {
        try {
          const parsed = JSON.parse(row.document) as SessionUsageProjection;
          visit(parsed);
        } catch {
          // Malformed legacy document still counts as a created session.
          visit({});
        }
        cursorCreatedAt = Number(row.created_at);
        cursorId = row.id;
      }

      if (rows.length < this.pageSize) break;
    }
  }

  private async aggregateUsageEvents(
    query: WorkspaceUsageQuery,
    virtualUnits: Record<string, bigint>,
  ): Promise<void> {
    const conditions = ["tenant_id = ?"];
    const params: Array<string | number> = [query.workspaceId];
    if (query.sinceMs !== undefined) {
      conditions.push("created_at >= ?");
      params.push(query.sinceMs);
    }
    if (query.untilMs !== undefined) {
      conditions.push("created_at < ?");
      params.push(query.untilMs);
    }

    const result = await this.client
      .prepare(
        `SELECT kind, SUM(value) AS total_value
           FROM usage_events
          WHERE ${conditions.join(" AND ")}
          GROUP BY kind`,
      )
      .bind(...params)
      .all<UsageAggregateRow>();

    for (const row of result.results ?? []) {
      if (typeof row.kind !== "string" || row.kind.length === 0) continue;
      addUnit(virtualUnits, row.kind, toNonNegativeBigInt(row.total_value));
    }
  }
}
