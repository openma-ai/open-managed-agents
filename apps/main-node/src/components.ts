// The components a Node control plane is assembled from. Each one is a value:
// construct it yourself, or let nodeDefaults() build it from NodeConfig.
//
//   const config = loadNodeConfig(process.env);
//   const cp = await createNodeControlPlane(await nodeDefaults(config, {
//     sandbox: mySandboxFactory,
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
  createSandboxFactoryFromV2Adapter,
  sandboxIdlePauseMs,
  type NodeComponentOverrides,
  type NodeComponents,
  type NodeSessionSandboxAdapter,
  type NodeSessionSandboxProvider,
} from "@open-managed-agents/control-plane-node";
import type { SandboxFactory, SandboxPort, SandboxProviderPort, SandboxRuntimePort } from "@open-managed-agents/sandbox";

import { createBetterAuthComponent } from "./auth/node-auth.js";
import { createFilesBlobs, createMemoryBlobs } from "./blobs.js";
import { createNodeBoxdSessionAdapter } from "./boxd-session-adapter.js";
import type { NodeConfig } from "./config.js";
import { openNodeDatabase } from "./database.js";
import { createNodeE2BSessionAdapter } from "./e2b-session-adapter.js";
import { createNodeMaboxSessionAdapter } from "./mabox-session-adapter.js";
import { createNodeOpenSandboxSessionAdapter } from "./opensandbox-session-adapter.js";
import { createNodeSandboxPleaseSessionAdapter } from "./sandboxplease-session-adapter.js";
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
): Promise<NodeComponents & { sandbox: SandboxFactory }> {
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
  const bridge = overrides.sandbox === undefined && overrides.sessionSandboxAdapter === undefined
    && config.processMode === "standalone"
    && resolveSandboxProviderForEnvironment(config.sandbox.environment).provider === "cloudflare-bridge"
    ? await createBridgeComposition(config, blobs.files.store) : undefined;
  const sessionSandboxAdapter = overrides.sessionSandboxAdapter
    ?? (overrides.sandbox === undefined ? await loadSessionSandboxAdapter(config) : undefined);
  const sandbox = overrides.sandbox
    ?? bridge?.factory
    ?? (sessionSandboxAdapter !== undefined
      ? createSandboxFactoryFromV2Adapter(sessionSandboxAdapter)
      : await loadSandboxFactory(config));
  const sessionSandboxProvider = overrides.sessionSandboxProvider
    ?? bridge?.sessionProvider
    ?? (overrides.sandbox === undefined && sessionSandboxAdapter === undefined ? await loadSessionSandboxProvider(config) : undefined);
  const realtime = overrides.realtime ?? await createNodeRealtime(config.realtime, database, {
    ...(config.database.kind === "postgres" && { postgresDsn: config.database.url }),
  });
  return {
    config,
    database,
    secrets,
    auth,
    email,
    sandbox,
    ...(sessionSandboxAdapter !== undefined && { sessionSandboxAdapter }),
    ...(sessionSandboxProvider !== undefined && { sessionSandboxProvider }),
    realtime,
    blobs,
    ...(overrides.stores !== undefined && { stores: overrides.stores }),
  };
}

/** Fixed deployment image and shared checkpoint storage are composition,
 * not Session business rules or a second transport implementation. */
async function createBridgeComposition(config: NodeConfig, checkpointStore: import("@open-managed-agents/blob-store/ports").BlobStore) {
  const env = config.sandbox.environment;
  const baseUrl = env.CLOUDFLARE_SANDBOX_BRIDGE_URL;
  const apiKey = env.CLOUDFLARE_SANDBOX_BRIDGE_KEY;
  const image = env.CLOUDFLARE_SANDBOX_BRIDGE_IMAGE;
  if (!baseUrl || !apiKey || !image) throw new TypeError("Cloudflare Bridge requires CLOUDFLARE_SANDBOX_BRIDGE_URL, CLOUDFLARE_SANDBOX_BRIDGE_KEY and CLOUDFLARE_SANDBOX_BRIDGE_IMAGE");
  const url = new URL(baseUrl);
  if (url.protocol !== "https:" || url.username || url.password) throw new TypeError("Cloudflare Bridge URL requires HTTPS without credentials");
  const { createCloudflareBridgeProvider } = await import("@open-managed-agents/managed-runtime-cloudflare-bridge");
  const provider = createCloudflareBridgeProvider({ baseUrl, apiKey, checkpointStore });
  const factory: SandboxFactory = async (context, environment) => {
    const requested = context.image?.reference ?? environment.SANDBOX_IMAGE;
    if (requested !== undefined && requested !== image) throw new TypeError("Cloudflare Bridge cannot override its fixed deployment image");
    return provider.create(context, environment);
  };
  return { factory, sessionProvider: { name: "cloudflare-sandbox-bridge", provider } };
}

/**
 * Standalone processes run sessions themselves, so the provider is resolved
 * and its module loaded at startup (a bad SANDBOX_PROVIDER fails fast).
 * Serverless processes hand sessions to an Environment Worker and may never
 * need a sandbox; resolution is deferred to first use, as before.
 *
 * The adapter's vendor SDK is an optional peer, so the provider can resolve and
 * the module load while the SDK is absent — that used to surface only on the
 * first session turn. Probe it here so it fails at startup instead.
 */
async function loadSandboxFactory(config: NodeConfig): Promise<SandboxFactory> {
  const load = async (): Promise<SandboxFactory> => {
    const selection = resolveSandboxProviderForEnvironment(config.sandbox.environment);
    assertSandboxProviderSdk(selection);
    const v2Adapter = await createSessionSandboxAdapter(config);
    if (v2Adapter !== undefined) {
      return createSandboxFactoryFromV2Adapter(v2Adapter);
    }
    const mod = (await import(selection.modulePath)) as { sandboxFactory?: SandboxFactory };
    if (typeof mod.sandboxFactory !== "function") {
      throw new Error(
        `SANDBOX_PROVIDER=${selection.provider}: ${selection.modulePath} exports neither a Sandbox SDK v2 session adapter nor a legacy sandboxFactory`,
      );
    }
    return mod.sandboxFactory;
  };
  if (config.processMode === "standalone") return load();
  let loaded: Promise<SandboxFactory> | undefined;
  return (ctx, env) => (loaded ??= load()).then((factory) => factory(ctx, env));
}

/**
 * Resolves a provider's native Sandbox SDK v2 adapter, where one exists
 * (`SANDBOX_PROVIDER=e2b | mabox | opensandbox | sandboxplease | boxd`, and every new provider going forward).
 * Legacy providers without a v2 adapter return `undefined` and fall back to
 * their legacy v1 `sandboxFactory` through the v1 bridge.
 */
async function createSessionSandboxAdapter(config: NodeConfig): Promise<NodeSessionSandboxAdapter | undefined> {
  const selection = resolveSandboxProviderForEnvironment(config.sandbox.environment);
  const environment = config.sandbox.environment;
  const idlePauseMs = sandboxIdlePauseMs(environment.SANDBOX_IDLE_PAUSE_MS);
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
  return undefined;
}

/**
 * The provider's Sandbox SDK v2 adapter for Session sandboxes. Standalone
 * only: a serverless process hands its sessions to an Environment Worker.
 */
async function loadSessionSandboxAdapter(config: NodeConfig): Promise<NodeSessionSandboxAdapter | undefined> {
  if (config.processMode !== "standalone") return undefined;
  return createSessionSandboxAdapter(config);
}

/** The provider names whose module exports a v1 SandboxProviderPort
 * (`sandboxProvider`), as their runtimeHandle().provider. */
const SESSION_SANDBOX_PROVIDERS: Partial<Record<string, string>> = {
  "test-local-subprocess": "local-subprocess",
  groundbox: "groundbox",
  mabox: "mabox",
};

/** The provider's v1 SandboxProviderPort, when its module exports one
 * (design §0.0b A.8): Session sandboxes are then found again by their
 * persisted handle. Other providers keep the v1 factory alone. */
async function loadSessionSandboxProvider(config: NodeConfig): Promise<NodeSessionSandboxProvider | undefined> {
  if (config.processMode !== "standalone") return undefined;
  const selection = resolveSandboxProviderForEnvironment(config.sandbox.environment);
  const name = SESSION_SANDBOX_PROVIDERS[selection.provider];
  if (name === undefined) return undefined;
  const mod = (await import(selection.modulePath)) as { sandboxProvider?: SandboxProviderPort<SandboxPort & SandboxRuntimePort> };
  if (mod.sandboxProvider === undefined) throw new Error(`SANDBOX_PROVIDER=${selection.provider}: ${selection.modulePath} exports no sandboxProvider`);
  return { name, provider: mod.sandboxProvider };
}
