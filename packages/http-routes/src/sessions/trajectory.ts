// Managed Session trajectory assembly + format projection.
//
// Shared by `/v1/sessions/:id/trajectory` (Managed Sessions extension) and the
// managed-session fallback on `/v1/oma/sessions/:id/trajectory` across both
// Cloudflare Workers and Node control planes.

import {
  buildTrajectory,
  formatTrajectory,
  type SessionRecord,
  type StoredEvent,
  type Trajectory,
  type TrajectoryFormat,
  type TrajectoryProjectionOutput,
} from "@open-managed-agents/shared";
import { encodeRuntimeHistoryEvent } from "@open-managed-agents/managed-agents-adapters-runtime";
import type {
  EnvironmentsApplicationPort,
  SessionEventsApplicationPort,
  SessionsApplicationPort,
} from "@open-managed-agents/managed-agents-api";

export interface LoadedManagedSessionTrajectory {
  trajectory: Trajectory;
  totalCostUsd?: number;
}

export interface LoadManagedSessionTrajectoryInput {
  sessions: SessionsApplicationPort;
  sessionEvents: SessionEventsApplicationPort;
  environments?: EnvironmentsApplicationPort;
  sessionId: string;
}

function extractTotalCostUsd(usage: {
  list_cost_pico?: string | null;
  listCost?: { amountMinor?: string; currency?: string } | null;
}): number | undefined {
  if (typeof usage.list_cost_pico === "string" && /^\d+$/.test(usage.list_cost_pico)) {
    const usd = Number(BigInt(usage.list_cost_pico)) / 1e12;
    return Number.isFinite(usd) ? usd : undefined;
  }
  if (
    usage.listCost?.currency === "USD" &&
    typeof usage.listCost.amountMinor === "string" &&
    /^\d+$/.test(usage.listCost.amountMinor)
  ) {
    const usd = Number(usage.listCost.amountMinor) / 100;
    return Number.isFinite(usd) ? usd : undefined;
  }
  return undefined;
}

/**
 * Load a Managed Session's canonical OMA Trajectory v1 from the workspace-scoped
 * Managed Agents application ports. Returns `null` when the session does not exist.
 */
export async function loadManagedSessionTrajectory(
  input: LoadManagedSessionTrajectoryInput,
): Promise<LoadedManagedSessionTrajectory | null> {
  const found = await input.sessions.retrieveSession({ sessionId: input.sessionId });
  if (found.type !== "found") return null;

  const session = found.session;
  const envFound = input.environments
    ? await input.environments
        .retrieveEnvironment({ environmentId: session.environmentId })
        .catch(() => null)
    : null;
  const environmentSnapshot: Record<string, unknown> =
    envFound && envFound.type === "found"
      ? (envFound.environment as unknown as Record<string, unknown>)
      : {
          id: session.environmentId,
          name: session.environmentId,
          config: { type: "cloud" },
          created_at: session.createdAt,
        };

  const agent = session.agent;
  const agentSnapshot: Record<string, unknown> = {
    id: agent.id,
    name: agent.name,
    version: agent.version,
    model: agent.model,
    system: agent.system ?? "",
    tools: agent.tools,
    mcp_servers: agent.mcpServers,
    skills: agent.skills,
    ...(agent.description ? { description: agent.description } : {}),
    ...(agent.openma?.harness ? { harness: agent.openma.harness } : {}),
    ...(agent.metadata ? { metadata: agent.metadata } : {}),
    created_at: session.createdAt,
  };

  const cacheCreate =
    (session.usage.cacheCreation?.ephemeralFiveMinuteInputTokens ?? 0) +
    (session.usage.cacheCreation?.ephemeralOneHourInputTokens ?? 0);
  const usage = {
    ...(session.usage.inputTokens !== undefined
      ? { input_tokens: session.usage.inputTokens }
      : {}),
    ...(session.usage.outputTokens !== undefined
      ? { output_tokens: session.usage.outputTokens }
      : {}),
    ...(session.usage.cacheReadInputTokens !== undefined
      ? { cache_read_input_tokens: session.usage.cacheReadInputTokens }
      : {}),
    ...(cacheCreate > 0 ? { cache_creation_input_tokens: cacheCreate } : {}),
  };
  const totalCostUsd = extractTotalCostUsd(session.usage);

  const sessionRecord = {
    id: session.id,
    agent_id: agent.id,
    environment_id: session.environmentId,
    title: session.title ?? undefined,
    status: session.status,
    created_at: session.createdAt,
    agent_snapshot: agentSnapshot,
    environment_snapshot: environmentSnapshot,
  } as unknown as SessionRecord;

  const trajectory = await buildTrajectory(sessionRecord, {
    fetchAllEvents: async (): Promise<StoredEvent[]> => {
      const stored: StoredEvent[] = [];
      let cursor: string | undefined;
      for (;;) {
        const page = await input.sessionEvents.listSessionEvents({
          sessionId: input.sessionId,
          order: "asc",
          pageSize: 1000,
          ...(cursor ? { cursor } : {}),
        });
        if (page.type !== "page") break;
        for (const event of page.page.events) {
          stored.push({
            seq: stored.length + 1,
            type: event.type,
            data: JSON.stringify(encodeRuntimeHistoryEvent(event as never)),
            ts:
              typeof event.processedAt === "string"
                ? event.processedAt
                : session.createdAt,
          });
        }
        if (page.page.nextCursor === null) break;
        cursor = page.page.nextCursor;
      }
      return stored;
    },
    fetchFullStatus: async () => ({
      status: session.status,
      ...(Object.keys(usage).length > 0 ? { usage } : {}),
    }),
  });

  return {
    trajectory,
    ...(totalCostUsd !== undefined ? { totalCostUsd } : {}),
  };
}

/**
 * Load a Managed Session's trajectory and project it into the requested wire format.
 * Returns `null` when the session does not exist.
 */
export async function formatManagedSessionTrajectory(
  input: LoadManagedSessionTrajectoryInput & { format: TrajectoryFormat },
): Promise<TrajectoryProjectionOutput | null> {
  const loaded = await loadManagedSessionTrajectory(input);
  if (loaded === null) return null;
  return formatTrajectory(
    loaded.trajectory,
    input.format,
    loaded.totalCostUsd !== undefined
      ? { totalCostUsd: loaded.totalCostUsd }
      : undefined,
  );
}
