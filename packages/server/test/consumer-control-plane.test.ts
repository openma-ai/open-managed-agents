import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

import type {
  AgentRecord,
  AgentStore,
  SessionCreateAdmissionPort,
  WorkspaceUsageSourcePort,
} from "@openma/core";
import type {
  NodeComponentOverrides,
  NodeConfig,
  NodeControlPlane,
} from "@openma/server";

// Dynamically import the REAL built public artifacts (`@openma/core` and
// `@openma/server` dist entrypoints) so this E2E test verifies the exact
// shipped npm surface rather than monorepo TypeScript source files.
const serverPackageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const coreDistUrl = pathToFileURL(
  path.resolve(serverPackageRoot, "..", "core", "dist", "index.js"),
).href;
const serverDistUrl = pathToFileURL(path.resolve(serverPackageRoot, "dist", "index.js")).href;

const coreMod = (await import(coreDistUrl)) as typeof import("@openma/core");
const serverMod = (await import(serverDistUrl)) as typeof import("@openma/server");

const {
  admitAllSessionCreates,
} = coreMod;
const {
  bindPort,
  composeSessionCreateAdmissions,
  createApp,
  createNodeControlPlane,
  createPortToken,
  defineAppModule,
  loadNodeConfig,
  MemoryWorkspaceUsageSource,
  nodeDefaults,
  providePort,
  sessionCreateAdmissionPort,
  SqlWorkspaceUsageSource,
  WorkspaceQuotaAdmission,
} = serverMod;

const booted: NodeControlPlane[] = [];
const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(booted.splice(0).map((cp) => cp.stop("test")));
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

const v1Headers = {
  "anthropic-beta": "managed-agents-2026-04-01",
  "content-type": "application/json",
};

function makeConfig(overrides: Record<string, string | undefined> = {}): NodeConfig {
  const dir = mkdtempSync(path.join(tmpdir(), "openma-public-server-e2e-"));
  tempDirs.push(dir);
  return loadNodeConfig({
    NODE_ENV: "test",
    AUTH_DISABLED: "1",
    OPENMA_TEST_SANDBOX_PROVIDER: "local-subprocess",
    MEMORY_QUEUE: "disabled",
    DATABASE_PATH: path.join(dir, "oma.db"),
    AUTH_DATABASE_PATH: path.join(dir, "auth.db"),
    SANDBOX_WORKDIR: path.join(dir, "sandboxes"),
    MEMORY_BLOB_DIR: path.join(dir, "memories"),
    FILES_BLOB_DIR: path.join(dir, "files"),
    SESSION_OUTPUTS_DIR: path.join(dir, "outputs"),
    PLATFORM_ROOT_SECRET: "test-platform-root-secret-0123456789",
    ...overrides,
  });
}

async function bootControlPlane(
  envOverrides: Record<string, string | undefined> = {},
  componentOverrides: NodeComponentOverrides = {},
): Promise<NodeControlPlane> {
  const config = makeConfig(envOverrides);
  const cp = await createNodeControlPlane(await nodeDefaults(config, componentOverrides));
  booted.push(cp);
  return cp;
}

async function createAgentAndEnvironment(
  cp: NodeControlPlane,
): Promise<{ agentId: string; environmentId: string }> {
  const agentRes = await cp.fetch(
    new Request("http://localhost/v1/agents", {
      method: "POST",
      headers: v1Headers,
      body: JSON.stringify({
        name: "Public Facade Agent",
        model: "claude-sonnet-4-6",
        system: "Be concise.",
      }),
    }),
  );
  expect(agentRes.status).toBe(201);
  const agent = (await agentRes.json()) as { id: string };

  const envRes = await cp.fetch(
    new Request("http://localhost/v1/environments", {
      method: "POST",
      headers: v1Headers,
      body: JSON.stringify({
        name: "Public Facade Env",
        config: { type: "cloud", networking: { type: "unrestricted" } },
      }),
    }),
  );
  expect(envRes.status).toBe(201);
  const environment = (await envRes.json()) as { id: string };

  return { agentId: agent.id, environmentId: environment.id };
}

/** Minimal in-memory AgentStore written solely against `@openma/core` types. */
function createCustomInMemoryAgentStore(): AgentStore & { insertedIds: string[] } {
  const versionsByKey = new Map<string, AgentRecord[]>();
  const insertedIds: string[] = [];
  const key = (workspaceId: string, agentId: string) => `${workspaceId}:${agentId}`;

  return {
    insertedIds,
    async insert({ workspaceId, agent }) {
      const k = key(workspaceId, agent.id);
      versionsByKey.set(k, [{ ...agent }]);
      insertedIds.push(agent.id);
      return { ...agent };
    },
    async findCurrent({ workspaceId, agentId }) {
      const list = versionsByKey.get(key(workspaceId, agentId));
      const latest = list?.[list.length - 1];
      return latest ? { ...latest } : null;
    },
    async findVersion({ workspaceId, agentId, version }) {
      const list = versionsByKey.get(key(workspaceId, agentId)) ?? [];
      const found = list.find((item) => item.version === version);
      return found ? { ...found } : null;
    },
    async replaceCurrent({ workspaceId, agentId, expectedVersion, next }) {
      const list = versionsByKey.get(key(workspaceId, agentId));
      const latest = list?.[list.length - 1];
      if (!latest) return { type: "not_found" };
      if (latest.version !== expectedVersion) {
        return { type: "version_conflict", actualVersion: latest.version };
      }
      list.push({ ...next });
      return { type: "replaced", agent: { ...next } };
    },
    async archiveCurrent({ workspaceId, agentId, archivedAt }) {
      const list = versionsByKey.get(key(workspaceId, agentId));
      const latest = list?.[list.length - 1];
      if (!latest) return { type: "not_found" };
      const archived = { ...latest, archivedAt };
      list[list.length - 1] = archived;
      return { type: "archived", agent: { ...archived } };
    },
    async listCurrent({ workspaceId, limit, includeArchived }) {
      const out: AgentRecord[] = [];
      for (const [k, list] of versionsByKey) {
        if (!k.startsWith(`${workspaceId}:`)) continue;
        const latest = list[list.length - 1];
        if (!latest) continue;
        if (!includeArchived && latest.archivedAt) continue;
        out.push({ ...latest });
      }
      return out.slice(0, limit);
    },
    async listVersions({ workspaceId, agentId, beforeVersion, limit }) {
      const list = versionsByKey.get(key(workspaceId, agentId)) ?? [];
      return list
        .filter((item) => item.version < beforeVersion)
        .reverse()
        .slice(0, limit)
        .map((item) => ({ ...item }));
    },
    async countCurrent({ workspaceId, includeArchived }) {
      let count = 0;
      for (const [k, list] of versionsByKey) {
        if (!k.startsWith(`${workspaceId}:`)) continue;
        const latest = list[list.length - 1];
        if (latest && (includeArchived || !latest.archivedAt)) count += 1;
      }
      return count;
    },
    async deleteCurrent({ workspaceId, agentId }) {
      return versionsByKey.delete(key(workspaceId, agentId))
        ? { type: "deleted" }
        : { type: "not_found" };
    },
  };
}

describe("@openma/core + @openma/server end-to-end consumer integration", () => {
  it("composes modules and Port bindings via createApp() from @openma/server", async () => {
    const events: string[] = [];
    const auditToken = createPortToken<{ record(msg: string): void }>("consumer.audit");

    const app = createApp({
      modules: [
        providePort(auditToken, { record: (msg) => events.push(msg) }),
        defineAppModule({
          name: "consumer:admission",
          requires: [auditToken],
          provides: [sessionCreateAdmissionPort],
          setup({ port }) {
            const audit = port(auditToken);
            const admission: SessionCreateAdmissionPort = {
              async admit(input) {
                audit.record(`admit:${input.workspaceId}`);
                return admitAllSessionCreates.admit(input);
              },
            };
            return {
              ports: [bindPort(sessionCreateAdmissionPort, admission)],
              start: () => {
                events.push("started");
              },
              stop: () => {
                events.push("stopped");
              },
            };
          },
        }),
      ],
    });

    await app.start();
    const decision = await app.port(sessionCreateAdmissionPort).admit({
      workspaceId: "ws_demo",
      agentId: "agent_1",
      environmentId: "env_1",
      isLocalRuntime: false,
    });
    expect(decision).toEqual({ type: "admitted" });
    await app.stop();
    expect(events).toEqual(["started", "admit:ws_demo", "stopped"]);
  });

  it("boots a real Node control plane via @openma/server and enforces a custom SessionCreateAdmissionPort hook on POST /v1/sessions", async () => {
    let allow = true;
    const seenWorkspaces: string[] = [];

    const customHook: SessionCreateAdmissionPort = {
      async admit(input) {
        seenWorkspaces.push(input.workspaceId);
        if (!allow) {
          return {
            type: "admission_denied",
            status: 403,
            code: "consumer_policy_blocked",
            message: `Consumer hook rejected ${input.workspaceId}`,
            body: {
              type: "error",
              error: {
                type: "permission_error",
                code: "consumer_policy_blocked",
                message: `Consumer hook rejected ${input.workspaceId}`,
              },
              source: "public-package-consumer",
            },
          };
        }
        return { type: "admitted" };
      },
    };

    const cp = await bootControlPlane(
      {},
      { sessionCreateAdmission: composeSessionCreateAdmissions(admitAllSessionCreates, customHook) },
    );

    const health = await cp.fetch(new Request("http://localhost/health"));
    expect(health.status).toBe(200);

    const { agentId, environmentId } = await createAgentAndEnvironment(cp);

    const allowedRes = await cp.fetch(
      new Request("http://localhost/v1/sessions", {
        method: "POST",
        headers: v1Headers,
        body: JSON.stringify({ agent: agentId, environment_id: environmentId }),
      }),
    );
    expect(allowedRes.status).toBe(201);
    const created = (await allowedRes.json()) as { id: string };

    allow = false;
    const deniedRes = await cp.fetch(
      new Request("http://localhost/v1/sessions", {
        method: "POST",
        headers: v1Headers,
        body: JSON.stringify({ agent: agentId, environment_id: environmentId }),
      }),
    );
    expect(deniedRes.status).toBe(403);
    await expect(deniedRes.json()).resolves.toEqual({
      type: "error",
      error: {
        type: "permission_error",
        code: "consumer_policy_blocked",
        message: "Consumer hook rejected default",
      },
      source: "public-package-consumer",
    });

    // Confirm SqlWorkspaceUsageSource reads the persisted session over the booted SQL handle.
    const sqlUsage = new SqlWorkspaceUsageSource(cp.components.database.sql);
    const snapshot = await sqlUsage.readWorkspaceUsage({ workspaceId: "default" });
    expect(snapshot.virtualUnits.sessions_created).toBe(1n);

    const listRes = await cp.fetch(new Request("http://localhost/v1/sessions", { headers: v1Headers }));
    const listBody = (await listRes.json()) as { data: Array<{ id: string }> };
    expect(listBody.data.map((s) => s.id)).toEqual([created.id]);
    expect(seenWorkspaces).toEqual(["default", "default"]);
  });

  it("enforces white-box quotas over a custom WorkspaceUsageSourcePort + swaps a custom AgentStore", async () => {
    const usageSource = new MemoryWorkspaceUsageSource();
    const wrappedUsageSource: WorkspaceUsageSourcePort = {
      readWorkspaceUsage: (query) => usageSource.readWorkspaceUsage(query),
    };
    const customAgentStore = createCustomInMemoryAgentStore();

    const cp = await bootControlPlane(
      {
        OMA_VIRTUAL_UNIT_PRICES: JSON.stringify({
          version: 1,
          currency: "USD",
          units: {
            sandbox_active_seconds: { usd_per_units: "0.06", unit_quantity: 60 },
          },
        }),
        OMA_WORKSPACE_QUOTA: JSON.stringify({
          window: "total",
          default_limits: { max_total_spend_usd: "0.50" },
          deny_response: {
            status: 402,
            code: "consumer_quota_cap",
            message: "Consumer white-box budget cap reached",
          },
        }),
      },
      {
        workspaceUsageSource: wrappedUsageSource,
        stores: { agents: customAgentStore },
      },
    );

    const { agentId, environmentId } = await createAgentAndEnvironment(cp);
    expect(customAgentStore.insertedIds).toEqual([agentId]);

    // Verify GET /v1/agents/:id serves from the swapped custom AgentStore.
    const fetchedAgent = await cp.fetch(
      new Request(`http://localhost/v1/agents/${agentId}`, { headers: v1Headers }),
    );
    expect(fetchedAgent.status).toBe(200);
    await expect(fetchedAgent.json()).resolves.toMatchObject({
      id: agentId,
      name: "Public Facade Agent",
    });

    // Under quota -> 201 Created.
    const firstSessionRes = await cp.fetch(
      new Request("http://localhost/v1/sessions", {
        method: "POST",
        headers: v1Headers,
        body: JSON.stringify({ agent: agentId, environment_id: environmentId }),
      }),
    );
    expect(firstSessionRes.status).toBe(201);

    // Record 600s of sandbox time ($0.60 > $0.50 limit) -> 402 with breakdown.
    usageSource.record({
      workspaceId: "default",
      recordedAtMs: Date.now(),
      virtualUnits: { sandbox_active_seconds: 600 },
    });

    const overQuotaRes = await cp.fetch(
      new Request("http://localhost/v1/sessions", {
        method: "POST",
        headers: v1Headers,
        body: JSON.stringify({ agent: agentId, environment_id: environmentId }),
      }),
    );
    expect(overQuotaRes.status).toBe(402);
    await expect(overQuotaRes.json()).resolves.toMatchObject({
      type: "error",
      error: {
        type: "workspace_quota_exceeded",
        code: "consumer_quota_cap",
        message: "Consumer white-box budget cap reached",
      },
      quota: {
        virtual_units_cost_pico: "600000000000",
        total_cost_usd: "0.6",
      },
    });

    // Standalone WorkspaceQuotaAdmission helper matches the HTTP verdict.
    const directGate = new WorkspaceQuotaAdmission(admitAllSessionCreates, {
      policy: {
        window: { type: "total" },
        defaultLimits: { maxTotalSpendUsd: "0.50" },
        virtualUnitPricing: {
          version: 1,
          currency: "USD",
          units: {
            sandbox_active_seconds: { usd_per_units: "0.06", unit_quantity: 60 },
          },
        },
      },
      usageSource: wrappedUsageSource,
      clock: { now: () => new Date() },
    });
    const directDecision = await directGate.admit({
      workspaceId: "default",
      agentId,
      environmentId,
      isLocalRuntime: false,
    });
    expect(directDecision.type).toBe("admission_denied");
  });
});
