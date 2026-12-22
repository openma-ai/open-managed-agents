// The components a Node control plane is assembled from. Each one is a value:
// construct it yourself, or let nodeDefaults() build it from NodeConfig.
//
//   const config = loadNodeConfig(process.env);
//   const cp = await createNodeControlPlane(await nodeDefaults(config, {
//     sessionSandboxAdapter: myV2SessionAdapter,
//     realtime: { hub: new SqlPollingEventStreamHub({ sql }), description: "sql-poll" },
//     secrets: kmsSecrets,
//     stores: { agents: new MemoryAgentStore() },
//   }));
//
// NodeConfig keeps the plain values (paths, ports, limits); this module is
// where behaviour is chosen.

import { NodemailerSender } from "@open-managed-agents/email/adapters/nodemailer";
import {
  createNodeSecrets,
  sandboxIdlePauseMs,
  type NodeComponentOverrides,
  type NodeComponents,
  type NodeSessionSandboxAdapter,
} from "@open-managed-agents/control-plane-node";

import { createBetterAuthComponent } from "./auth/node-auth.js";
import { createFilesBlobs, createMemoryBlobs } from "./blobs.js";
import { createNodeBoxdSessionAdapter } from "./boxd-session-adapter.js";
import { createNodeBoxRunSessionAdapter } from "./boxrun-session-adapter.js";
import { createNodeCloudflareBridgeSessionAdapter } from "./cloudflare-bridge-session-adapter.js";
import type { NodeConfig } from "./config.js";
import { openNodeDatabase } from "./database.js";
import { createNodeDaytonaSessionAdapter } from "./daytona-session-adapter.js";
import { createNodeE2BSessionAdapter } from "./e2b-session-adapter.js";
import { createNodeGroundboxSessionAdapter } from "./groundbox-session-adapter.js";
import { createNodeLiteBoxSessionAdapter } from "./litebox-session-adapter.js";
import { createNodeLocalSubprocessSessionAdapter } from "./local-subprocess-session-adapter.js";
import { createNodeMaboxSessionAdapter } from "./mabox-session-adapter.js";
import { createNodeOpenSandboxSessionAdapter } from "./opensandbox-session-adapter.js";
import { createNodeSandboxPleaseSessionAdapter } from "./sandboxplease-session-adapter.js";
import { createNodeSpritesSessionAdapter } from "./sprites-session-adapter.js";
import { createNodeRealtime } from "./realtime.js";
import { resolveSandboxProviderForEnvironment } from "./sandbox-provider.js";
import { assertSandboxProviderSdk } from "./sandbox-provider-sdk.js";

// Building blocks. Each default is an ordinary exported constructor, so a
// composition root can call the ones it wants and hand-build the rest.
export {
  createBetterAuthComponent,
  type BetterAuthComponentOptions,
  type NodeAuth,
  type NodeAuthSession,
  type NodeSignInMethods,
} from "./auth/node-auth.js";
export type { OidcSignInProvider } from "@open-managed-agents/auth-config";
export { createFilesBlobs, createMemoryBlobs } from "./blobs.js";
export type {
  FilesBlobs,
  MemoryBlobs,
  NodeBlobs,
  NodeComponentOverrides,
  NodeComponents,
  NodeRealtime,
  NodeSessionWakeupQueueComponent,
  NodeSessionWakeupQueueOverride,
} from "@open-managed-agents/control-plane-node";
export {
  migrateNodeDatabase,
  openNodeDatabase,
  type NodeAuthDatabase,
  type NodeAuthDatabaseOptions,
  type NodeDatabase,
  type NodeDialect,
} from "./database.js";
export { createNodeRealtime } from "./realtime.js";
export {
  createNodeSecrets,
  InProcessEventStreamHub,
  SqlPollingEventStreamHub,
  type EventStreamHub,
  type NodeSecrets,
  type PurposeCipher,
} from "@open-managed-agents/control-plane-node";
export { PgEventStreamHub } from "./lib/pg-event-stream-hub.js";

/**
 * Build every component the config asks for, except those the caller
 * already chose. Ownership: the returned database/auth/realtime are stopped
 * by the control plane when it stops, whether they came from here or from
 * the caller.
 */
export async function nodeDefaults(
  config: NodeConfig,
  overrides: NodeComponentOverrides = {},
): Promise<NodeComponents> {
  const database = overrides.database ?? await openNodeDatabase(config.database);
  const email = overrides.email !== undefined
    ? overrides.email
    : config.email === null ? null : new NodemailerSender(config.email);
  const secrets = overrides.secrets !== undefined
    ? overrides.secrets
    : config.platformRootSecret === undefined ? null : createNodeSecrets(config.platformRootSecret);
  const auth = overrides.auth !== undefined
    ? overrides.auth
    : config.auth.disabled ? null : await createBetterAuthComponent({ config, database, email });
  const blobs = overrides.blobs ?? {
    memory: await createMemoryBlobs(config.blobs.memory),
    files: createFilesBlobs(config.blobs.files),
  };
  const sessionSandboxAdapter = overrides.sessionSandboxAdapter
    ?? await loadSessionSandboxAdapter(config, blobs.files.store);
  const realtime = overrides.realtime ?? await createNodeRealtime(config.realtime, database, {
    ...(config.database.kind === "postgres" && { postgresDsn: config.database.url }),
  });
  return {
    config,
    database,
    secrets,
    auth,
    email,
    ...(sessionSandboxAdapter !== undefined && { sessionSandboxAdapter }),
    realtime,
    ...(overrides.sessionWakeupQueue !== undefined && {
      sessionWakeupQueue: overrides.sessionWakeupQueue,
    }),
    blobs,
    ...(overrides.stores !== undefined && { stores: overrides.stores }),
    ...(overrides.sessionCreateAdmission !== undefined && {
      sessionCreateAdmission: overrides.sessionCreateAdmission,
    }),
    ...(overrides.workspaceUsageSource !== undefined && {
      workspaceUsageSource: overrides.workspaceUsageSource,
    }),
  };
}

/**
 * Resolves the deployment's Sandbox SDK v2 Session adapter. Every registered
 * provider (plus the test-only `local-subprocess` selector) composes through
 * Sandbox SDK v2 (`SandboxAdapterPort`).
 *
 * The adapter's vendor SDK is an optional peer, so probe it here to fail fast
 * at startup rather than on the first session turn.
 */
async function createSessionSandboxAdapter(
  config: NodeConfig,
  checkpointStore: import("@open-managed-agents/blob-store/ports").BlobStore,
): Promise<NodeSessionSandboxAdapter> {
  const selection = resolveSandboxProviderForEnvironment(config.sandbox.environment);
  const environment = config.sandbox.environment;
  const idlePauseMs = sandboxIdlePauseMs(environment.SANDBOX_IDLE_PAUSE_MS);
  if (selection.provider === "test-local-subprocess") {
    return createNodeLocalSubprocessSessionAdapter(config);
  }
  if (selection.provider === "e2b") {
    assertSandboxProviderSdk(selection);
    return createNodeE2BSessionAdapter(environment, idlePauseMs);
  }
  if (selection.provider === "mabox") {
    assertSandboxProviderSdk(selection);
    return createNodeMaboxSessionAdapter(environment, idlePauseMs);
  }
  if (selection.provider === "opensandbox") {
    assertSandboxProviderSdk(selection);
    return createNodeOpenSandboxSessionAdapter(environment, idlePauseMs);
  }
  if (selection.provider === "sandboxplease") {
    assertSandboxProviderSdk(selection);
    return createNodeSandboxPleaseSessionAdapter(environment, idlePauseMs);
  }
  if (selection.provider === "boxd") {
    assertSandboxProviderSdk(selection);
    return createNodeBoxdSessionAdapter(environment);
  }
  if (selection.provider === "groundbox") {
    assertSandboxProviderSdk(selection);
    return createNodeGroundboxSessionAdapter(environment, idlePauseMs);
  }
  if (selection.provider === "sprites") {
    assertSandboxProviderSdk(selection);
    return createNodeSpritesSessionAdapter(environment, idlePauseMs);
  }
  if (selection.provider === "cloudflare-bridge") {
    return createNodeCloudflareBridgeSessionAdapter(environment, checkpointStore);
  }
  if (selection.provider === "litebox" || selection.provider === "boxlite") {
    assertSandboxProviderSdk(selection);
    return createNodeLiteBoxSessionAdapter(environment, config.paths.sandboxWorkdir);
  }
  if (selection.provider === "boxrun") {
    return createNodeBoxRunSessionAdapter(environment);
  }
  if (selection.provider === "daytona") {
    assertSandboxProviderSdk(selection);
    return createNodeDaytonaSessionAdapter(environment);
  }
  const exhaustive: never = selection.provider;
  throw new Error(`Unhandled SANDBOX_PROVIDER selection: ${String(exhaustive)}`);
}

/**
 * The provider's Sandbox SDK v2 adapter for Session sandboxes. Standalone
 * only: a serverless process hands its sessions to an Environment Worker.
 */
async function loadSessionSandboxAdapter(
  config: NodeConfig,
  checkpointStore: import("@open-managed-agents/blob-store/ports").BlobStore,
): Promise<NodeSessionSandboxAdapter | undefined> {
  if (config.processMode !== "standalone") return undefined;
  return createSessionSandboxAdapter(config, checkpointStore);
}
