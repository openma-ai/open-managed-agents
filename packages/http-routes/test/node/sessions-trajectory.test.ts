import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import type { Trajectory } from "@open-managed-agents/shared";
import type {
  EnvironmentsApplicationPort,
  SessionEventsApplicationPort,
  SessionsApplicationPort,
} from "@open-managed-agents/managed-agents-api";
import {
  buildSessionRoutes,
  formatManagedSessionTrajectory,
  loadManagedSessionTrajectory,
} from "../../src/index";

function makeLegacyTrajectory(sessionId: string): Trajectory {
  return {
    schema_version: "oma.trajectory.v1",
    trajectory_id: `tr-${sessionId}`,
    session_id: sessionId,
    started_at: "2026-06-01T12:00:00.000Z",
    ended_at: "2026-06-01T12:00:10.000Z",
    outcome: "success",
    agent_config: {
      id: "agent_legacy",
      name: "Legacy Agent",
      version: 2,
      model: "claude-sonnet-4-6",
      system: "Be concise.",
      created_at: "2026-06-01T11:00:00.000Z",
    } as Trajectory["agent_config"],
    environment_config: {
      id: "env_legacy",
      name: "legacy-env",
      config: { type: "cloud" },
      created_at: "2026-06-01T11:00:00.000Z",
    } as Trajectory["environment_config"],
    model: { id: "claude-sonnet-4-6", provider: "anthropic" },
    events: [
      {
        seq: 1,
        type: "user.message",
        data: JSON.stringify({
          type: "user.message",
          content: [{ type: "text", text: "Ping" }],
        }),
        ts: "2026-06-01T12:00:01.000Z",
      },
      {
        seq: 2,
        type: "agent.message",
        data: JSON.stringify({
          type: "agent.message",
          content: [{ type: "text", text: "Pong" }],
        }),
        ts: "2026-06-01T12:00:02.000Z",
      },
    ],
    summary: {
      duration_ms: 10_000,
      num_turns: 1,
      num_tool_calls: 0,
      num_tool_errors: 0,
      num_events: 2,
      token_usage: { input_tokens: 12, output_tokens: 4 },
    },
  };
}

describe("Managed Session trajectory loader & /v1/oma/sessions/:id/trajectory format support", () => {
  it("loads and projects a paginated Managed Session trajectory (including cost_usd)", async () => {
    const sessions = {
      retrieveSession: async ({ sessionId }: { sessionId: string }) =>
        sessionId === "session_managed_1"
          ? {
              type: "found" as const,
              session: {
                id: "session_managed_1",
                type: "session",
                title: "Managed run",
                status: "idle",
                archivedAt: null,
                createdAt: "2026-06-01T12:00:00.000Z",
                updatedAt: "2026-06-01T12:00:20.000Z",
                environmentId: "env_managed_1",
                metadata: {},
                resources: [],
                vaultIds: [],
                agent: {
                  id: "agent_managed_1",
                  name: "Managed Coder",
                  version: 5,
                  model: "claude-sonnet-4-6",
                  system: "Write clean code.",
                  tools: [],
                  mcpServers: [],
                  skills: [],
                  openma: { harness: "default" },
                },
                usage: {
                  inputTokens: 200,
                  outputTokens: 60,
                  cacheReadInputTokens: 100,
                  list_cost_pico: "2500000000", // $0.0025
                },
              },
            }
          : { type: "not_found" as const },
    } as unknown as SessionsApplicationPort;

    const sessionEvents = {
      listSessionEvents: async ({ cursor }: { cursor?: string }) => {
        if (!cursor) {
          return {
            type: "page" as const,
            page: {
              events: [
                {
                  id: "sevt_1",
                  type: "user.message",
                  processedAt: "2026-06-01T12:00:01.000Z",
                  content: [{ type: "text", text: "List files" }],
                },
                {
                  id: "sevt_2",
                  type: "agent.tool_use",
                  processedAt: "2026-06-01T12:00:02.000Z",
                  name: "bash",
                  input: { command: "ls" },
                },
              ],
              nextCursor: "page_2",
            },
          };
        }
        return {
          type: "page" as const,
          page: {
            events: [
              {
                id: "sevt_3",
                type: "agent.tool_result",
                processedAt: "2026-06-01T12:00:03.000Z",
                toolUseId: "sevt_2",
                content: [{ type: "text", text: "index.ts" }],
                isError: false,
              },
              {
                id: "sevt_4",
                type: "agent.message",
                processedAt: "2026-06-01T12:00:04.000Z",
                content: [{ type: "text", text: "Found index.ts." }],
              },
            ],
            nextCursor: null,
          },
        };
      },
    } as unknown as SessionEventsApplicationPort;

    const environments = {
      retrieveEnvironment: async () => ({
        type: "found" as const,
        environment: {
          id: "env_managed_1",
          name: "managed-env",
          config: { type: "cloud" },
          createdAt: "2026-06-01T11:00:00.000Z",
        },
      }),
    } as unknown as EnvironmentsApplicationPort;

    const loaded = await loadManagedSessionTrajectory({
      sessions,
      sessionEvents,
      environments,
      sessionId: "session_managed_1",
    });
    expect(loaded).not.toBeNull();
    expect(loaded!.trajectory.schema_version).toBe("oma.trajectory.v1");
    expect(loaded!.trajectory.events).toHaveLength(4);
    expect(loaded!.totalCostUsd).toBeCloseTo(0.0025, 10);

    const atif = (await formatManagedSessionTrajectory({
      sessions,
      sessionEvents,
      environments,
      sessionId: "session_managed_1",
      format: "atif",
    })) as Record<string, any>;
    expect(atif.schema_version).toBe("ATIF-v1.6");
    expect(atif.session_id).toBe("session_managed_1");
    expect(atif.agent).toMatchObject({
      name: "Managed Coder",
      version: "5",
      model_name: "claude-sonnet-4-6",
    });
    expect(atif.steps).toHaveLength(4); // system, user, agent(tool+obs), agent(final)
    expect(atif.steps[2].tool_calls).toEqual([
      { tool_call_id: "sevt_2", function_name: "bash", arguments: { command: "ls" } },
    ]);
    expect(atif.steps[2].observation).toEqual({
      results: [{ source_call_id: "sevt_2", content: "index.ts" }],
    });
    expect(atif.final_metrics.total_cost_usd).toBeCloseTo(0.0025, 10);
    expect(atif.final_metrics.total_prompt_tokens).toBe(300); // 200 + 100 cache read
    expect(atif.final_metrics.total_completion_tokens).toBe(60);
    expect(atif.final_metrics.total_cached_tokens).toBe(100);

    expect(
      await formatManagedSessionTrajectory({
        sessions,
        sessionEvents,
        environments,
        sessionId: "session_missing",
        format: "atif",
      }),
    ).toBeNull();
  });

  it("serves ?format=oma|atif|anthropic_messages on /v1/oma/sessions/:id/trajectory for legacy and managed sessions and rejects bad format", async () => {
    const legacyTraj = makeLegacyTrajectory("sess_legacy_1");
    const managedTraj = makeLegacyTrajectory("session_managed_2");

    const routes = buildSessionRoutes({
      services: {
        sessions: {
          get: async ({ sessionId }: { sessionId: string }) =>
            sessionId === "sess_legacy_1"
              ? { id: "sess_legacy_1", environment_id: "env_legacy" }
              : null,
        },
      } as never,
      router: {
        getTrajectory: async () => legacyTraj,
      } as never,
      loadManagedTrajectory: async ({ sessionId }) =>
        sessionId === "session_managed_2"
          ? { trajectory: managedTraj, totalCostUsd: 0.01 }
          : null,
    });

    const app = new Hono();
    app.use("*", async (c, next) => {
      c.set("tenant_id" as never, "tenant_test" as never);
      await next();
    });
    app.route("/v1/oma/sessions", routes as never);

    // Default (oma) on legacy session
    const omaRes = await app.request("/v1/oma/sessions/sess_legacy_1/trajectory");
    expect(omaRes.status).toBe(200);
    expect(((await omaRes.json()) as any).schema_version).toBe("oma.trajectory.v1");

    // ATIF on legacy session
    const atifLegacy = await app.request("/v1/oma/sessions/sess_legacy_1/trajectory?format=atif");
    expect(atifLegacy.status).toBe(200);
    const atifLegacyBody = (await atifLegacy.json()) as any;
    expect(atifLegacyBody.schema_version).toBe("ATIF-v1.6");
    expect(atifLegacyBody.session_id).toBe("sess_legacy_1");
    expect(atifLegacyBody.steps).toHaveLength(3);

    // anthropic_messages on legacy session
    const msgsRes = await app.request(
      "/v1/oma/sessions/sess_legacy_1/trajectory?format=anthropic_messages",
    );
    expect(msgsRes.status).toBe(200);
    expect((await msgsRes.json()) as any[]).toHaveLength(2);

    // ATIF on managed session fallback
    const atifManaged = await app.request(
      "/v1/oma/sessions/session_managed_2/trajectory?format=atif",
    );
    expect(atifManaged.status).toBe(200);
    const atifManagedBody = (await atifManaged.json()) as any;
    expect(atifManagedBody.schema_version).toBe("ATIF-v1.6");
    expect(atifManagedBody.session_id).toBe("session_managed_2");
    expect(atifManagedBody.final_metrics.total_cost_usd).toBe(0.01);

    // Unknown session -> 404
    const notFound = await app.request("/v1/oma/sessions/sess_nope/trajectory?format=atif");
    expect(notFound.status).toBe(404);

    // Invalid format -> 400
    const badFormat = await app.request("/v1/oma/sessions/sess_legacy_1/trajectory?format=xml");
    expect(badFormat.status).toBe(400);
    expect(((await badFormat.json()) as any).error).toMatch(/Invalid format 'xml'/);

    // Empty format -> 400
    const emptyFormat = await app.request("/v1/oma/sessions/sess_legacy_1/trajectory?format=");
    expect(emptyFormat.status).toBe(400);
  });
});
