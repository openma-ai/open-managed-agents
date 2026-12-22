# Assemble Your Own Control Plane (`@openma/core` + `@openma/server`)

Open Managed Agents publishes two npm packages for embedding or assembling a
custom Node control plane outside this monorepo:

- **`@openma/core`** — pure TypeScript domain models, inbound/outbound
  application Ports, canonical storage Ports (`AgentStore`, `SessionStore`,
  etc.), white-box usage pricing & quota types, `WorkspaceUsageSourcePort`,
  `SessionCreateAdmissionPort`, and minimal zero-dependency defaults
  (`admitAllSessionCreates`, `admitAllSessionWork`).
- **`@openma/server`** — the server composition facade re-exporting
  `createApp` and the module/Port binding API, `loadNodeConfig`,
  `nodeDefaults`, `createNodeControlPlane`, `serveNodeControlPlane`, and
  white-box quota/admission helpers (`WorkspaceQuotaAdmission`,
  `composeSessionCreateAdmissions`, `MemoryWorkspaceUsageSource`,
  `SqlWorkspaceUsageSource`).

All `@open-managed-agents/*` internal monorepo packages remain private and are
bundled into `@openma/server`; you never install or import them directly. See
[ADR 0020](./adr/0020-public-core-and-server-packages.md) for the locked public
surface and semver policy.

---

## 1. Install

```bash
npm install @openma/core @openma/server
```

Install the database driver(s) and sandbox provider SDK(s) your deployment uses:

```bash
# SQLite: better-sqlite3 is an optionalDependency of @openma/server
# PostgreSQL:
npm install pg postgres
# MySQL:
npm install mysql2
# Sandbox provider SDK (pick one isolated provider for production):
npm install e2b
```

---

## 2. Boot a Node control plane with `nodeDefaults()`

`loadNodeConfig()` validates environment variables once into a typed
`NodeConfig`. `nodeDefaults()` builds every component from that config,
accepting typed overrides for any component you want to replace:

```ts
import {
  createNodeControlPlane,
  loadNodeConfig,
  nodeDefaults,
  serveNodeControlPlane,
} from "@openma/server";

const config = loadNodeConfig(process.env);
const components = await nodeDefaults(config);
const controlPlane = await createNodeControlPlane(components);

await controlPlane.start();
const server = await serveNodeControlPlane(controlPlane, {
  host: config.http.host,
  port: config.http.port,
  signals: {},
});

console.log(`OpenMA control plane listening on http://${server.address.host}:${server.address.port}`);
```

If you already own an HTTP server (or run in a serverless/test harness), call
`controlPlane.fetch(request)` or mount `controlPlane.app` (a Hono instance)
directly instead of calling `serveNodeControlPlane()`.

---

## 3. Plug in a custom `SessionCreateAdmissionPort` hook

OSS Open Managed Agents ships **zero wallet billing or customer charging** and
defaults to `admitAllSessionCreates`. To enforce hosted entitlements, org
policies, or external billing checks before new Sessions are persisted, pass a
`SessionCreateAdmissionPort` to `nodeDefaults()`:

```ts
import type {
  SessionCreateAdmissionDecision,
  SessionCreateAdmissionInput,
  SessionCreateAdmissionPort,
} from "@openma/core";
import {
  createNodeControlPlane,
  loadNodeConfig,
  nodeDefaults,
} from "@openma/server";

const orgPolicyAdmission: SessionCreateAdmissionPort = {
  async admit(
    input: SessionCreateAdmissionInput,
  ): Promise<SessionCreateAdmissionDecision> {
    const allowed = await checkWorkspaceEntitlement(input.workspaceId);
    if (!allowed) {
      return {
        type: "admission_denied",
        status: 402,
        code: "workspace_entitlement_required",
        message: `Workspace ${input.workspaceId} requires an active plan`,
        body: {
          type: "error",
          error: {
            type: "workspace_entitlement_required",
            code: "workspace_entitlement_required",
            message: `Workspace ${input.workspaceId} requires an active plan`,
          },
          upgrade_url: "https://example.com/upgrade",
        },
      };
    }
    return { type: "admitted" };
  },
};

const config = loadNodeConfig(process.env);
const controlPlane = await createNodeControlPlane(
  await nodeDefaults(config, {
    sessionCreateAdmission: orgPolicyAdmission,
  }),
);
```

Your custom hook runs **after** built-in request and vault-credential conflict
validation (and after optional white-box workspace quota checks when
`OMA_WORKSPACE_QUOTA` is configured). You can also chain multiple hooks with
`composeSessionCreateAdmissions(hookA, hookB)`.

---

## 4. Plug in white-box usage metering & workspace quotas

You can pair `OMA_WORKSPACE_QUOTA` / `OMA_VIRTUAL_UNIT_PRICES` (or build a
`WorkspaceQuotaAdmission` programmatically) with either the SQL-backed
`SqlWorkspaceUsageSource`, the in-memory `MemoryWorkspaceUsageSource`, or your
own `WorkspaceUsageSourcePort` backed by Redis, ClickHouse, or Prometheus:

```ts
import type {
  WorkspaceUsageQuery,
  WorkspaceUsageSnapshot,
  WorkspaceUsageSourcePort,
} from "@openma/core";
import {
  createNodeControlPlane,
  loadNodeConfig,
  nodeDefaults,
} from "@openma/server";

const telemetryUsageSource: WorkspaceUsageSourcePort = {
  async readWorkspaceUsage(query: WorkspaceUsageQuery): Promise<WorkspaceUsageSnapshot> {
    const metrics = await readFromTelemetryStore(query.workspaceId, query.sinceMs, query.untilMs);
    return {
      modelListCostPico: metrics.modelListCostPico,
      virtualUnits: {
        sandbox_active_seconds: metrics.sandboxActiveSeconds,
        tool_invocations: metrics.toolInvocations,
      },
    };
  },
};

const config = loadNodeConfig({
  ...process.env,
  OMA_VIRTUAL_UNIT_PRICES: JSON.stringify({
    version: 1,
    currency: "USD",
    units: {
      sandbox_active_seconds: { usd_per_units: "0.003", unit_quantity: 60 },
      tool_invocations: { usd_per_units: "0.005", unit_quantity: 100 },
    },
  }),
  OMA_WORKSPACE_QUOTA: JSON.stringify({
    window: { type: "calendar_month_utc" },
    default_limits: { max_total_spend_usd: "25.00" },
    deny_response: {
      status: 429,
      code: "monthly_quota_exceeded",
      message: "Workspace monthly spend cap exceeded",
    },
  }),
});

const controlPlane = await createNodeControlPlane(
  await nodeDefaults(config, {
    workspaceUsageSource: telemetryUsageSource,
  }),
);
```

---

## 5. Swap individual storage Ports

Any store in `ManagedPlatformStores` (`agents`, `sessions`, `environments`,
`vaults`, `credentials`, `files`, `memoryStores`, `memories`, `skills`, etc.)
can be replaced by implementing its `@openma/core` Port interface and passing
it in `nodeDefaults(config, { stores })`. Omitted stores keep their default SQL
implementations:

```ts
import type { AgentStore } from "@openma/core";
import {
  createNodeControlPlane,
  loadNodeConfig,
  nodeDefaults,
} from "@openma/server";

const customAgentStore: AgentStore = createMyCustomAgentStore();

const config = loadNodeConfig(process.env);
const controlPlane = await createNodeControlPlane(
  await nodeDefaults(config, {
    stores: {
      agents: customAgentStore,
    },
  }),
);
```

---

## 6. Compose custom modules with `createApp()`

For non-HTTP workers or custom module graphs, compose typed Ports directly
using `@openma/server`'s `createApp`, `createPortToken`, `providePort`, and
`defineAppModule`:

```ts
import type { SessionCreateAdmissionPort } from "@openma/core";
import { admitAllSessionCreates } from "@openma/core";
import {
  bindPort,
  createApp,
  createPortToken,
  defineAppModule,
  providePort,
  sessionCreateAdmissionPort,
} from "@openma/server";

const auditPort = createPortToken<{ log(msg: string): void }>("custom.audit");

const auditedAdmissionModule = defineAppModule({
  name: "custom:audited-admission",
  requires: [auditPort],
  provides: [sessionCreateAdmissionPort],
  setup({ port }) {
    const audit = port(auditPort);
    const admission: SessionCreateAdmissionPort = {
      async admit(input) {
        audit.log(`admit session create workspace=${input.workspaceId}`);
        return admitAllSessionCreates.admit(input);
      },
    };
    return {
      ports: [bindPort(sessionCreateAdmissionPort, admission)],
    };
  },
});

const app = createApp({
  modules: [
    providePort(auditPort, { log: (msg) => console.info(msg) }),
    auditedAdmissionModule,
  ],
});

await app.start();
const admission = app.port(sessionCreateAdmissionPort);
await admission.admit({
  workspaceId: "ws_1",
  agentId: "agent_1",
  environmentId: "env_1",
  isLocalRuntime: false,
});
await app.stop();
```

---

## Related documentation

- [Self-host OMA (Node + Docker)](./self-host.md)
- [ADR 0020: Public `@openma/core` & `@openma/server` Package Surface and Semver Policy](./adr/0020-public-core-and-server-packages.md)
- [Release Process](./release-process.md)
