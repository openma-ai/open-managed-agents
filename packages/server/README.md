# @openma/server

Server composition facade for Open Managed Agents. Assemble a Node control
plane, swap any storage adapter or admission hook by passing values, and
compose application modules over `@openma/core` Ports — without depending on
private monorepo internals.

## Install

```bash
npm install @openma/core @openma/server
```

Install the database driver(s) and sandbox provider SDK(s) you use:

- SQLite: `better-sqlite3` (included as an optional dependency)
- PostgreSQL: `npm install pg postgres`
- MySQL: `npm install mysql2`
- Sandbox providers: e.g. `npm install e2b`, `@daytonaio/sdk`, `@fly/sprites`, etc.

## Quick start: Assemble a Node control plane with a custom admission hook

```ts
import type { SessionCreateAdmissionPort } from "@openma/core";
import {
  createNodeControlPlane,
  loadNodeConfig,
  nodeDefaults,
  serveNodeControlPlane,
} from "@openma/server";

const customAdmission: SessionCreateAdmissionPort = {
  async admit({ workspaceId }) {
    if (workspaceId === "suspended") {
      return {
        type: "admission_denied",
        status: 403,
        code: "workspace_suspended",
        message: "Workspace is suspended",
        body: {
          type: "error",
          error: {
            type: "permission_error",
            code: "workspace_suspended",
            message: "Workspace is suspended",
          },
        },
      };
    }
    return { type: "admitted" };
  },
};

const config = loadNodeConfig(process.env);
const controlPlane = await createNodeControlPlane(
  await nodeDefaults(config, {
    sessionCreateAdmission: customAdmission,
  }),
);

await controlPlane.start();
await serveNodeControlPlane(controlPlane, {
  host: config.http.host,
  port: config.http.port,
  signals: {},
});
```

## What's included

- **Node control plane facade**: `loadNodeConfig`, `redactNodeConfig`,
  `NodeConfigError`, `nodeDefaults`, `createNodeControlPlane`,
  `serveNodeControlPlane`, `openNodeDatabase`, `migrateNodeDatabase`,
  `createNodeRealtime`, `createNodeSecrets`, `createFilesBlobs`,
  `createMemoryBlobs`, `createBetterAuthComponent`, `createNodeWhiteBoxAdmission`,
  `InProcessEventStreamHub`, `SqlPollingEventStreamHub`, `PgEventStreamHub`,
  `registerHarness`, `setDefaultHarness`, `getHarnessCatalog`.
- **Module & Port composition kernel**: `createApp`, `createPortToken`,
  `bindPort`, `providePort`, `defineAppModule`, `createManagedAgentsApp`,
  `managedAgentsPortTokens`, `managedAgentsFeatureModules`, capability and
  store Port tokens, `AppCompositionError`, `AppLifecycleError`.
- **White-box usage pricing, quota & admission helpers**:
  `WorkspaceQuotaAdmission`, `composeSessionCreateAdmissions`,
  `MemoryWorkspaceUsageSource`, `SqlWorkspaceUsageSource`,
  `emptyWorkspaceUsageSnapshot`, deterministic picodollar pricing/quota
  functions, and `admitAllSessionCreates` / `admitAllSessionWork`.

## Documentation

See the full [Assemble your own control plane](https://github.com/openma-ai/open-managed-agents/blob/main/docs/assemble-control-plane.md)
guide and [ADR 0020](https://github.com/openma-ai/open-managed-agents/blob/main/docs/adr/0020-public-core-and-server-packages.md).
