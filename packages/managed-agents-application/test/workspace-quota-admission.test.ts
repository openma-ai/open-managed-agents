import { describe, expect, it, vi } from "vitest";
import { MemorySessionStore } from "@open-managed-agents/session-store-memory";
import type { Agent } from "@open-managed-agents/managed-agents-ports/domain/agent";
import type { Environment } from "@open-managed-agents/managed-agents-ports/domain/environment";
import {
  admitAllSessionCreates,
  composeSessionCreateAdmissions,
  MemoryWorkspaceUsageSource,
  SandboxCredentialAdmission,
  SessionsApplicationService,
  WorkspaceQuotaAdmission,
  type SessionCreateAdmissionPort,
  type VirtualUnitPricingCatalog,
} from "../src/index";

const whiteBoxModuleSources = import.meta.glob(
  [
    "../src/sessions/workspace-quota-admission.ts",
    "../../managed-agents-domain/src/usage-pricing.ts",
    "../../managed-agents-ports/src/sessions/workspace-quota.ts",
    "../../managed-agents-adapters-sql/src/workspace-usage-sql-source.ts",
    "../../cost-attribution/src/index.ts",
    "../../control-plane-node/src/lib/node-whitebox-quota.ts",
  ],
  { eager: true, import: "default", query: "?raw" },
) as Record<string, string>;

const clock = { now: () => new Date("2026-11-15T12:00:00.000Z") };
const silent = { warn: vi.fn(), error: vi.fn() };
const createInput = {
  workspaceId: "workspace_01",
  agentId: "agent_01",
  environmentId: "env_01",
  isLocalRuntime: false,
};

const agent: Agent = {
  id: "agent_01",
  archivedAt: null,
  createdAt: "2026-11-15T00:00:00.000Z",
  description: null,
  mcpServers: [],
  metadata: {},
  model: { id: "claude-sonnet-4-6" },
  multiagent: null,
  name: "Agent",
  skills: [],
  system: null,
  tools: [],
  updatedAt: "2026-11-15T00:00:00.000Z",
  version: 1,
};

const cloudEnvironment: Environment = {
  id: "env_01",
  archivedAt: null,
  config: {
    type: "cloud",
    networking: { type: "unrestricted" },
    packages: { apt: [], cargo: [], gem: [], go: [], npm: [], pip: [] },
  },
  createdAt: "2026-11-15T00:00:00.000Z",
  description: null,
  metadata: {},
  name: "Cloud",
  updatedAt: "2026-11-15T00:00:00.000Z",
};

describe("WorkspaceQuotaAdmission", () => {
  it("defaults to admit-all with zero usage-source reads when no quota is active", async () => {
    const readWorkspaceUsage = vi.fn(async () => ({ modelListCostPico: 0n, virtualUnits: {} }));
    const admission = new WorkspaceQuotaAdmission(admitAllSessionCreates, {
      policy: {},
      usageSource: { readWorkspaceUsage },
      clock,
      logger: silent,
    });

    await expect(admission.admit(createInput)).resolves.toEqual({ type: "admitted" });
    expect(readWorkspaceUsage).not.toHaveBeenCalled();

    // Workspace explicitly exempted with null also performs zero reads.
    const exempted = new WorkspaceQuotaAdmission(admitAllSessionCreates, {
      policy: {
        defaultLimits: { maxTotalSpendUsd: "1.00" },
        workspaces: { workspace_01: null },
      },
      usageSource: { readWorkspaceUsage },
      clock,
      logger: silent,
    });
    await expect(exempted.admit(createInput)).resolves.toEqual({ type: "admitted" });
    expect(readWorkspaceUsage).not.toHaveBeenCalled();
  });

  it("skips local runtimes by default and enforces them when applyToLocalRuntime is true", async () => {
    const source = new MemoryWorkspaceUsageSource([
      {
        workspaceId: "workspace_01",
        recordedAtMs: Date.parse("2026-11-15T10:00:00.000Z"),
        modelListCostPico: 5_000_000_000_000n,
      },
    ]);
    const readSpy = vi.spyOn(source, "readWorkspaceUsage");

    const skipped = new WorkspaceQuotaAdmission(admitAllSessionCreates, {
      policy: { defaultLimits: { maxTotalSpendUsd: "1.00" } },
      usageSource: source,
      clock,
      logger: silent,
    });
    await expect(skipped.admit({ ...createInput, isLocalRuntime: true })).resolves.toEqual({
      type: "admitted",
    });
    expect(readSpy).not.toHaveBeenCalled();

    const enforced = new WorkspaceQuotaAdmission(admitAllSessionCreates, {
      policy: {
        defaultLimits: { maxTotalSpendUsd: "1.00" },
        applyToLocalRuntime: true,
      },
      usageSource: source,
      clock,
      logger: silent,
    });
    await expect(enforced.admit({ ...createInput, isLocalRuntime: true })).resolves.toMatchObject({
      type: "admission_denied",
      status: 429,
      code: "workspace_quota_exceeded",
    });
  });

  it("enforces combined model list cost and virtual-unit spend over a UTC window with custom status/body", async () => {
    const virtualUnitPricing: VirtualUnitPricingCatalog = {
      version: 1,
      currency: "USD",
      units: {
        sandbox_active_seconds: { usd_per_units: "0.06", unit_quantity: 60 }, // $0.001/sec
        tool_invocations: { usd_per_units: "0.01", unit_quantity: 10 }, // $0.001/call
      },
    };
    const source = new MemoryWorkspaceUsageSource([
      // Outside today's UTC calendar day window -> ignored
      {
        workspaceId: "workspace_01",
        recordedAtMs: Date.parse("2026-11-14T23:59:59.000Z"),
        modelListCostPico: 99_000_000_000_000n,
      },
      // Inside today's window: $0.60 model + 300s sandbox ($0.30) + 50 tools ($0.05) = $0.95
      {
        workspaceId: "workspace_01",
        recordedAtMs: Date.parse("2026-11-15T08:00:00.000Z"),
        modelListCostPico: 600_000_000_000n,
        virtualUnits: { sandbox_active_seconds: 300, tool_invocations: 50 },
      },
    ]);
    const next = { admit: vi.fn(async () => ({ type: "admitted" as const })) };
    const admission = new WorkspaceQuotaAdmission(next, {
      policy: {
        window: { type: "calendar_day_utc" },
        defaultLimits: { maxTotalSpendUsd: "1.00" },
        denyResponse: {
          status: 402,
          errorType: "workspace_quota_exceeded",
          code: "daily_budget_reached",
          message: "Daily workspace quota reached",
          extra: { plan_url: "https://selfhost.example/quotas" },
        },
      },
      virtualUnitPricing,
      usageSource: source,
      clock,
      logger: silent,
    });

    // $0.95 < $1.00 -> admitted and delegates to next
    await expect(admission.admit(createInput)).resolves.toEqual({ type: "admitted" });
    expect(next.admit).toHaveBeenCalledTimes(1);

    // Add 100 more sandbox seconds ($0.10) -> $1.05 >= $1.00 -> denied without calling next
    source.record({
      workspaceId: "workspace_01",
      recordedAtMs: Date.parse("2026-11-15T11:30:00.000Z"),
      virtualUnits: { sandbox_active_seconds: 100 },
    });

    const denied = await admission.admit(createInput);
    expect(denied).toMatchObject({
      type: "admission_denied",
      status: 402,
      code: "daily_budget_reached",
      message: "Daily workspace quota reached",
      body: {
        type: "error",
        error: {
          type: "workspace_quota_exceeded",
          code: "daily_budget_reached",
          message: "Daily workspace quota reached",
        },
        quota: {
          model_list_cost_pico: "600000000000",
          virtual_units_cost_pico: "450000000000",
          total_cost_pico: "1050000000000",
          total_cost_usd: "1.05",
        },
        plan_url: "https://selfhost.example/quotas",
      },
    });
    expect(next.admit).toHaveBeenCalledTimes(1);
  });

  it("handles usage-source failures according to onSourceError (fail_open vs fail_closed)", async () => {
    const failingSource = {
      readWorkspaceUsage: async () => {
        throw new Error("sql timeout");
      },
    };
    const logger = { warn: vi.fn(), error: vi.fn() };

    const failOpen = new WorkspaceQuotaAdmission(admitAllSessionCreates, {
      policy: { defaultLimits: { maxTotalSpendUsd: "1.00" } },
      usageSource: failingSource,
      clock,
      logger,
    });
    await expect(failOpen.admit(createInput)).resolves.toEqual({ type: "admitted" });
    expect(logger.error).toHaveBeenCalledWith(
      expect.stringContaining("usage source failed"),
      expect.objectContaining({ op: "quota.workspace_usage_read_failed", mode: "fail_open" }),
    );

    const failClosed = new WorkspaceQuotaAdmission(admitAllSessionCreates, {
      policy: { defaultLimits: { maxTotalSpendUsd: "1.00" } },
      usageSource: failingSource,
      clock,
      logger,
      onSourceError: "fail_closed",
    });
    await expect(failClosed.admit(createInput)).resolves.toMatchObject({
      type: "admission_denied",
      status: 503,
      code: "workspace_quota_unavailable",
    });
  });

  it("preserves admitVaultUpdate across SandboxCredentialAdmission, WorkspaceQuotaAdmission, and custom hooks", async () => {
    const customVaultUpdate = vi.fn(async () => ({ type: "admitted" as const }));
    const customHook: SessionCreateAdmissionPort = {
      admit: async () => ({ type: "admitted" }),
      admitVaultUpdate: customVaultUpdate,
    };

    const quota = new WorkspaceQuotaAdmission(customHook, {
      policy: { defaultLimits: { maxVirtualUnits: { sessions_created: 10n } } },
      usageSource: new MemoryWorkspaceUsageSource(),
      clock,
      logger: silent,
    });
    const full = new SandboxCredentialAdmission(quota, {
      substitutes: () => true,
      credentialIds: async () => [],
      envNames: async () => ["SECRET_KEY"],
    });

    // Vault env conflict is rejected by SandboxCredentialAdmission
    await expect(
      full.admitVaultUpdate({
        workspaceId: "workspace_01",
        environmentId: "env_01",
        isLocalRuntime: false,
        vaultIds: ["vlt_1"],
        environmentPlainEnv: { SECRET_KEY: "plain" },
      }),
    ).resolves.toMatchObject({ type: "invalid_request" });
    expect(customVaultUpdate).not.toHaveBeenCalled();

    // Clean vault update forwards through SandboxCredentialAdmission -> WorkspaceQuotaAdmission -> customHook
    await expect(
      full.admitVaultUpdate({
        workspaceId: "workspace_01",
        environmentId: "env_01",
        isLocalRuntime: false,
        vaultIds: ["vlt_1"],
        environmentPlainEnv: { SAFE_KEY: "ok" },
      }),
    ).resolves.toEqual({ type: "admitted" });
    expect(customVaultUpdate).toHaveBeenCalledTimes(1);

    // composeSessionCreateAdmissions also forwards admitVaultUpdate
    const standaloneQuota = new WorkspaceQuotaAdmission(admitAllSessionCreates, {
      policy: { defaultLimits: { maxVirtualUnits: { sessions_created: 10n } } },
      usageSource: new MemoryWorkspaceUsageSource(),
      clock,
      logger: silent,
    });
    const composed = composeSessionCreateAdmissions(standaloneQuota, customHook);
    await expect(
      composed.admitVaultUpdate!({
        workspaceId: "workspace_01",
        environmentId: "env_01",
        isLocalRuntime: false,
        vaultIds: ["vlt_1"],
      }),
    ).resolves.toEqual({ type: "admitted" });
    expect(customVaultUpdate).toHaveBeenCalledTimes(2);
  });

  it("blocks session persistence and deployment launches when over quota or denied by a custom host hook", async () => {
    const store = new MemorySessionStore();
    const sessionStarted = vi.fn(async () => {});
    const usageSource = new MemoryWorkspaceUsageSource([
      {
        workspaceId: "workspace_01",
        recordedAtMs: Date.parse("2026-11-15T11:00:00.000Z"),
        virtualUnits: { sessions_created: 5n },
      },
    ]);
    const admission = new WorkspaceQuotaAdmission(admitAllSessionCreates, {
      policy: {
        defaultLimits: { maxVirtualUnits: { sessions_created: 5n } },
        denyResponse: { status: 429, code: "max_sessions_reached", message: "Session quota reached" },
      },
      usageSource,
      clock,
      logger: silent,
    });
    const svc = new SessionsApplicationService({
      workspaceId: "workspace_01",
      store,
      agents: { findCurrent: async () => structuredClone(agent), findVersion: async () => structuredClone(agent) },
      environments: { find: async () => structuredClone(cloudEnvironment) },
      resources: { resolve: async () => ({ type: "resolved", resources: [], secrets: [] }) },
      lifecycle: { sessionStarted, sessionStopped: async () => {} },
      admission,
      clock,
      ids: { nextSessionId: () => "session_01" },
    });

    await expect(
      svc.createSession({ agent: { type: "latest", agentId: agent.id }, environmentId: cloudEnvironment.id }),
    ).resolves.toMatchObject({
      type: "admission_denied",
      status: 429,
      code: "max_sessions_reached",
      message: "Session quota reached",
    });
    await expect(svc.retrieveSession({ sessionId: "session_01" })).resolves.toEqual({ type: "not_found" });
    expect(sessionStarted).not.toHaveBeenCalled();

    const launched = await svc.launch({
      workspaceId: "workspace_01",
      deployment: {
        id: "dep_01",
        name: "Scheduled",
        agent: { id: agent.id, version: 1 },
        environmentId: cloudEnvironment.id,
        initialEvents: [],
        metadata: {},
        resources: [],
        vaultIds: [],
      },
      resourceSecrets: [],
    } as never);
    expect(launched).toEqual({
      type: "rejected",
      errorType: "session_creation_rejected_error",
      message: "Session quota reached",
    });
  });

  it("keeps wallet billing terminology strictly out of white-box OSS modules", () => {
    const entries = Object.entries(whiteBoxModuleSources);
    expect(entries.length).toBe(6);

    const forbiddenWalletPattern =
      /\b(wallet|polar|top[-_]?up|insufficient\s+balance|balance_cents|balanceCents|credit_ledger|debit_wallet|freeze_wallet)\b/iu;

    for (const [path, source] of entries) {
      expect(source, `${path} must not contain hosted wallet billing terms`).not.toMatch(
        forbiddenWalletPattern,
      );
    }
  });
});
