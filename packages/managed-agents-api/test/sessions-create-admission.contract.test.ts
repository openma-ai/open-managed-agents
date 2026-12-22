import { describe, expect, it, vi } from "vitest";
import {
  admitAllSessionCreates,
  MemoryWorkspaceUsageSource,
  SessionCreateAdmissionService,
  SessionsApplicationService,
  WorkspaceQuotaAdmission,
  type Agent,
  type Environment,
  type SessionCreateAdmissionPort,
  type SessionUsageMeterPort,
} from "@open-managed-agents/managed-agents-application";
import { buildSessionsTestApi } from "./test-api";

const agent: Agent = {
  id: "agent_01",
  archivedAt: null,
  createdAt: "2026-08-26T00:00:00.000Z",
  description: null,
  mcpServers: [],
  metadata: {},
  model: { id: "claude-sonnet-4-6" },
  multiagent: null,
  name: "Agent",
  skills: [],
  system: null,
  tools: [],
  updatedAt: "2026-08-26T00:00:00.000Z",
  version: 1,
};

const cloudEnvironment: Environment = {
  id: "env_cloud",
  archivedAt: null,
  config: {
    type: "cloud",
    networking: { type: "unrestricted" },
    packages: { apt: [], cargo: [], gem: [], go: [], npm: [], pip: [] },
  },
  createdAt: "2026-08-26T00:00:00.000Z",
  description: null,
  metadata: {},
  name: "Cloud",
  updatedAt: "2026-08-26T00:00:00.000Z",
};

function harness(options: {
  usageMeter?: SessionUsageMeterPort;
  rateLimited?: boolean;
  admission?: SessionCreateAdmissionPort;
}) {
  const inserts: unknown[] = [];
  const started: unknown[] = [];
  const service = new SessionsApplicationService({
    workspaceId: "workspace_01",
    store: {
      insert: vi.fn(async (input: { session: unknown }) => {
        inserts.push(input);
        return { session: input.session, revision: 1 };
      }),
    } as never,
    agents: {
      findCurrent: async () => structuredClone(agent),
      findVersion: async () => null,
    },
    environments: { find: async () => structuredClone(cloudEnvironment) },
    resources: {
      resolve: async () => ({ type: "resolved", resources: [], secrets: [] }),
    },
    lifecycle: {
      sessionStarted: async (input) => { started.push(input); },
      sessionStopped: async () => {},
    },
    admission: options.admission ?? new SessionCreateAdmissionService({
      rateLimiter: { exceeded: async () => options.rateLimited === true },
      ...(options.usageMeter && { usageMeter: options.usageMeter }),
      clock: { now: () => new Date("2026-08-26T02:00:00.000Z") },
      logger: { warn: () => {}, error: () => {} },
    }),
    clock: { now: () => new Date("2026-08-26T02:00:00.000Z") },
    ids: { nextSessionId: () => "session_01" },
  });
  const api = buildSessionsTestApi(service);
  const create = () =>
    api.fetch(new Request("http://openma.test/v1/sessions", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "anthropic-beta": "managed-agents-2026-04-01",
      },
      body: JSON.stringify({
        agent: agent.id,
        environment_id: cloudEnvironment.id,
        initial_events: [
          { type: "user.message", content: [{ type: "text", text: "go" }] },
        ],
      }),
    }));
  return { create, inserts, started };
}

describe("Managed Agents API — POST /v1/sessions admission", () => {
  it("returns 402 with balance_cents and persists nothing when the balance is 0", async () => {
    const canStartSandbox = vi.fn(async () => ({
      ok: false,
      reason: "Insufficient balance",
      balanceCents: 0,
    }));
    const { create, inserts, started } = harness({ usageMeter: { canStartSandbox } });
    const response = await create();
    expect(response.status).toBe(402);
    await expect(response.json()).resolves.toEqual({
      error: "Insufficient balance",
      balance_cents: 0,
    });
    expect(canStartSandbox).toHaveBeenCalledWith({
      workspaceId: "workspace_01",
      agentId: agent.id,
    });
    expect(inserts).toEqual([]);
    expect(started).toEqual([]);
  });

  it("returns 429 when the create rate limit rejects", async () => {
    const canStartSandbox = vi.fn(async () => ({ ok: true }));
    const { create, inserts, started } = harness({
      rateLimited: true,
      usageMeter: { canStartSandbox },
    });
    const response = await create();
    expect(response.status).toBe(429);
    await expect(response.json()).resolves.toEqual({
      error: "Too many session creations — wait a minute",
    });
    expect(canStartSandbox).not.toHaveBeenCalled();
    expect(inserts).toEqual([]);
    expect(started).toEqual([]);
  });

  it("creates the session when the meter admits it", async () => {
    const { create, inserts, started } = harness({
      usageMeter: { canStartSandbox: async () => ({ ok: true }) },
    });
    const response = await create();
    expect(response.status).toBe(201);
    expect(inserts).toHaveLength(1);
    expect(started).toHaveLength(1);
  });

  it("returns configured status and JSON body when WorkspaceQuotaAdmission denies without a wallet", async () => {
    const usageSource = new MemoryWorkspaceUsageSource([
      {
        workspaceId: "workspace_01",
        recordedAtMs: Date.parse("2026-08-26T01:00:00.000Z"),
        modelListCostPico: 750_000_000_000n,
        virtualUnits: { sandbox_active_seconds: 600 },
      },
    ]);
    const admission = new WorkspaceQuotaAdmission(admitAllSessionCreates, {
      policy: {
        window: { type: "calendar_day_utc" },
        defaultLimits: { maxTotalSpendUsd: "1.00" },
        virtualUnitPricing: {
          version: 1,
          currency: "USD",
          units: { sandbox_active_seconds: { usd_per_units: "0.03", unit_quantity: 60 } },
        },
        denyResponse: {
          status: 429,
          errorType: "workspace_quota_exceeded",
          code: "daily_spend_limit",
          message: "Workspace exceeded its daily white-box budget",
          extra: { retry_after_seconds: 1800 },
        },
      },
      usageSource,
      clock: { now: () => new Date("2026-08-26T02:00:00.000Z") },
      logger: { warn: () => {}, error: () => {} },
    });

    const { create, inserts, started } = harness({ admission });
    const response = await create();
    expect(response.status).toBe(429);
    await expect(response.json()).resolves.toMatchObject({
      type: "error",
      error: {
        type: "workspace_quota_exceeded",
        code: "daily_spend_limit",
        message: "Workspace exceeded its daily white-box budget",
      },
      quota: {
        model_list_cost_pico: "750000000000",
        virtual_units_cost_pico: "300000000000",
        total_cost_pico: "1050000000000",
        total_cost_usd: "1.05",
      },
      retry_after_seconds: 1800,
    });
    expect(inserts).toEqual([]);
    expect(started).toEqual([]);
  });
});
