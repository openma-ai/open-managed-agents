import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { MemoryAgentStore } from "@open-managed-agents/agent-store-memory";

import { loadNodeConfig, type NodeConfig } from "../src/config";
import { createNodeControlPlane, type NodeControlPlane } from "../src/control-plane";
import { nodeDefaults, type NodeAuth, type NodeComponents, type NodeSecrets } from "../src/components";
import { InProcessEventStreamHub } from "../../../packages/control-plane-node/src/lib/event-stream-hub";

const created: NodeControlPlane[] = [];
const dirs: string[] = [];

afterEach(async () => {
  await Promise.all(created.splice(0).map((cp) => cp.stop("test")));
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function testConfig(overrides: Record<string, string | undefined> = {}): NodeConfig {
  const dir = mkdtempSync(join(tmpdir(), "oma-components-"));
  dirs.push(dir);
  return loadNodeConfig({
    NODE_ENV: "test",
    AUTH_DISABLED: "1",
    OPENMA_TEST_SANDBOX_PROVIDER: "local-subprocess",
    MEMORY_QUEUE: "disabled",
    DATABASE_PATH: join(dir, "oma.db"),
    AUTH_DATABASE_PATH: join(dir, "auth.db"),
    SANDBOX_WORKDIR: join(dir, "sandboxes"),
    MEMORY_BLOB_DIR: join(dir, "memories"),
    FILES_BLOB_DIR: join(dir, "files"),
    SESSION_OUTPUTS_DIR: join(dir, "outputs"),
    ANTHROPIC_API_KEY: "unused",
    ...overrides,
  });
}

async function boot(components: NodeComponents): Promise<NodeControlPlane> {
  const cp = await createNodeControlPlane(components);
  created.push(cp);
  return cp;
}

const v1 = { "anthropic-beta": "managed-agents-2026-04-01", "content-type": "application/json" };

describe("nodeDefaults", () => {
  it("builds every component from the config and reports what it chose", async () => {
    const components = await nodeDefaults(testConfig());
    expect(components.database.dialect).toBe("sqlite");
    expect(components.database.description).toMatch(/^sqlite /);
    expect(components.secrets).toBeNull(); // no PLATFORM_ROOT_SECRET
    expect(components.auth).toBeNull(); // AUTH_DISABLED
    expect(components.email).toBeNull();
    expect(components.realtime.description).toBe("in-process");
    expect(components.realtime.replicaSync).toBeNull();
    expect(components.blobs.memory.description).toMatch(/^localfs /);
    expect(components.blobs.files.description).toMatch(/^localfs /);
    expect(typeof components.sandbox).toBe("function");
    await components.database.stop?.();
  });

  it("composes the Bridge factory and Sandbox SDK v2 Session adapter from one configuration", async () => {
    const config = testConfig({
      OPENMA_TEST_SANDBOX_PROVIDER: undefined, SANDBOX_PROVIDER: "cloudflare-bridge",
      CLOUDFLARE_SANDBOX_BRIDGE_URL: "https://bridge.example.test",
      CLOUDFLARE_SANDBOX_BRIDGE_KEY: "bridge-key",
      CLOUDFLARE_SANDBOX_BRIDGE_IMAGE: "registry.example/runtime@sha256:fixed",
    });
    const components = await nodeDefaults(config);
    try {
      expect(components.sessionSandboxAdapter?.adapter.name).toBe("cloudflare-sandbox-bridge");
      expect(components.sessionSandboxProvider).toBeUndefined();
      // A fixed-image Bridge must reject an incompatible Environment before
      // remote allocation. Do not silently substitute its deployment image.
      await expect(components.sandbox({
        sessionId: "session", workdir: "/workspace",
        image: { alias: "other", reference: "other-image" },
      }, {})).rejects.toThrow("fixed deployment image");
      expect(components.sessionSandboxAdapter?.image(undefined)).toBe("registry.example/runtime@sha256:fixed");
      expect(typeof components.sessionSandboxAdapter?.adapter.lifecycle.attach).toBe("function");
      expect(typeof components.sessionSandboxAdapter?.adapter.lifecycle.checkpoint).toBe("function");
      expect(typeof components.sessionSandboxAdapter?.adapter.lifecycle.pause).toBe("function");
      expect(typeof components.sessionSandboxAdapter?.adapter.lifecycle.resume).toBe("function");
      expect(components.sessionSandboxAdapter?.adapter.lifecycle.snapshotEnvironment).toBeUndefined();
    } finally { await components.database.stop?.(); }
  });

  it("composes groundbox, sprites, litebox, boxlite, and boxrun through Sandbox SDK v2 Session adapters", async () => {
    const groundbox = await nodeDefaults(testConfig({
      OPENMA_TEST_SANDBOX_PROVIDER: undefined,
      SANDBOX_PROVIDER: "groundbox",
      GROUNDBOX_API_KEY: "gbx_test",
    }));
    try {
      expect(groundbox.sessionSandboxAdapter?.adapter.name).toBe("groundbox");
      expect(groundbox.sessionSandboxAdapter?.image(undefined)).toBe("groundbox-default");
      expect(typeof groundbox.sessionSandboxAdapter?.adapter.lifecycle.snapshotEnvironment).toBe("function");
      expect(groundbox.sessionSandboxProvider).toBeUndefined();
    } finally { await groundbox.database.stop?.(); }

    const sprites = await nodeDefaults(testConfig({
      OPENMA_TEST_SANDBOX_PROVIDER: undefined,
      SANDBOX_PROVIDER: "sprites",
      SPRITES_TOKEN: "spr_test",
    }));
    try {
      expect(sprites.sessionSandboxAdapter?.adapter.name).toBe("sprites");
      expect(sprites.sessionSandboxAdapter?.image(undefined)).toBe("sprites:preinstalled");
      expect(() => sprites.sessionSandboxAdapter?.image({ alias: "custom", reference: "custom:1" }))
        .toThrow(/sprites/i);
      expect(sprites.sessionSandboxAdapter?.adapter.lifecycle.snapshotEnvironment).toBeUndefined();
      expect(sprites.sessionSandboxProvider).toBeUndefined();
    } finally { await sprites.database.stop?.(); }

    for (const provider of ["litebox", "boxlite"] as const) {
      const litebox = await nodeDefaults(testConfig({
        OPENMA_TEST_SANDBOX_PROVIDER: undefined,
        SANDBOX_PROVIDER: provider,
      }));
      try {
        expect(litebox.sessionSandboxAdapter?.adapter.name).toBe("litebox");
        expect(litebox.sessionSandboxAdapter?.image(undefined)).toBe("node:22-bookworm");
        expect(litebox.sessionSandboxAdapter?.adapter.lifecycle.snapshotEnvironment).toBeUndefined();
        expect(litebox.sessionSandboxProvider).toBeUndefined();
      } finally { await litebox.database.stop?.(); }
    }

    const boxrun = await nodeDefaults(testConfig({
      OPENMA_TEST_SANDBOX_PROVIDER: undefined,
      SANDBOX_PROVIDER: "boxrun",
      BOXRUN_URL: "http://127.0.0.1:8080/v1/default",
    }));
    try {
      expect(boxrun.sessionSandboxAdapter?.adapter.name).toBe("boxrun");
      expect(boxrun.sessionSandboxAdapter?.image(undefined)).toBe("node:22-slim");
      expect(boxrun.sessionSandboxAdapter?.adapter.lifecycle.snapshotEnvironment).toBeUndefined();
      expect(boxrun.sessionSandboxProvider).toBeUndefined();
    } finally { await boxrun.database.stop?.(); }
  });

  it("composes the mabox factory and Sandbox SDK v2 Session adapter", async () => {
    const config = testConfig({
      OPENMA_TEST_SANDBOX_PROVIDER: undefined,
      SANDBOX_PROVIDER: "mabox",
      MABOX_ENDPOINT: "http://127.0.0.1:8080",
    });
    const components = await nodeDefaults(config);
    try {
      expect(typeof components.sandbox).toBe("function");
      expect(components.sessionSandboxAdapter?.adapter.name).toBe("mabox");
      expect(typeof components.sessionSandboxAdapter?.adapter.lifecycle.acquire).toBe("function");
      expect(typeof components.sessionSandboxAdapter?.adapter.lifecycle.attach).toBe("function");
      expect(typeof components.sessionSandboxAdapter?.adapter.lifecycle.pause).toBe("function");
      expect(typeof components.sessionSandboxAdapter?.adapter.lifecycle.checkpoint).toBe("function");
      expect(typeof components.sessionSandboxAdapter?.adapter.lifecycle.resume).toBe("function");
      expect(typeof components.sessionSandboxAdapter?.adapter.lifecycle.snapshotEnvironment).toBe("function");
      expect(typeof components.sessionSandboxAdapter?.adapter.lifecycle.list).toBe("function");
      expect(components.sessionSandboxProvider).toBeUndefined();
    } finally { await components.database.stop?.(); }
  });

  it("composes SandboxPlease through its Sandbox SDK v2 Session adapter", async () => {
    const config = testConfig({
      OPENMA_TEST_SANDBOX_PROVIDER: undefined,
      SANDBOX_PROVIDER: "sandboxplease",
      SANDBOXPLEASE_API_KEY: "test-key",
    });
    const components = await nodeDefaults(config);
    try {
      expect(typeof components.sandbox).toBe("function");
      expect(components.sessionSandboxAdapter?.adapter.name).toBe("sandboxplease");
      expect(components.sessionSandboxAdapter?.image(undefined)).toBe("sandboxplease/base");
      expect(typeof components.sessionSandboxAdapter?.adapter.lifecycle.snapshotEnvironment).toBe("function");
      expect(components.sessionSandboxProvider).toBeUndefined();
    } finally { await components.database.stop?.(); }
  });

  it("composes boxd through its Sandbox SDK v2 Session adapter", async () => {
    const config = testConfig({
      OPENMA_TEST_SANDBOX_PROVIDER: undefined,
      SANDBOX_PROVIDER: "boxd",
      BOXD_API_KEY: "test-key",
    });
    const components = await nodeDefaults(config);
    try {
      expect(typeof components.sandbox).toBe("function");
      const session = components.sessionSandboxAdapter;
      expect(session?.adapter.name).toBe("boxd");
      expect(session?.adapter.lifecycle.handle).toBe("changes");
      expect(session?.adapter.lifecycle.maxLifetimeMs).toBeNull();
      for (const method of ["acquire", "attach", "keepAlive", "checkpoint", "pause", "resume", "release", "discard", "list"] as const) {
        expect(typeof session?.adapter.lifecycle[method]).toBe("function");
      }
      // No environment snapshots: the core builds no environment cache.
      expect(session?.adapter.lifecycle.snapshotEnvironment).toBeUndefined();
      expect(session?.adapter.lifecycle.deleteEnvironmentSnapshot).toBeUndefined();
      // No native storage or egress: createSandboxPorts composes the defaults.
      expect(session?.adapter.native).toBeUndefined();
      expect(session?.image(undefined)).toBe("boxd-default");
      expect(session?.image({ alias: "py", reference: "my-snapshot" })).toBe("my-snapshot");
      expect(components.sessionSandboxProvider).toBeUndefined();
    } finally { await components.database.stop?.(); }
  });

  it("composes boxd with BOXD_SNAPSHOT as the default image", async () => {
    const config = testConfig({
      OPENMA_TEST_SANDBOX_PROVIDER: undefined,
      SANDBOX_PROVIDER: "boxd",
      BOXD_API_KEY: "test-key",
      BOXD_SNAPSHOT: "team-base",
    });
    const components = await nodeDefaults(config);
    try {
      expect(components.sessionSandboxAdapter?.image(undefined)).toBe("team-base");
    } finally { await components.database.stop?.(); }
  });

  it("keeps a component the caller already chose instead of building its own", async () => {
    const realtime = { hub: new InProcessEventStreamHub(), replicaSync: null, description: "mine" };
    const components = await nodeDefaults(testConfig(), { realtime, email: null });
    expect(components.realtime).toBe(realtime);
    await components.database.stop?.();
  });

  it("derives secrets from PLATFORM_ROOT_SECRET, one cipher per purpose", async () => {
    const components = await nodeDefaults(testConfig({ PLATFORM_ROOT_SECRET: "root-secret-0123456789" }));
    const a = components.secrets!.cipherFor("managed.vault.credentials");
    const b = components.secrets!.cipherFor("managed.deployments.resources");
    const sealed = await a.encrypt("hello");
    expect(await a.decrypt(sealed)).toBe("hello");
    await expect(b.decrypt(sealed)).rejects.toThrow(); // purposes are isolated
    await components.database.stop?.();
  });
});

describe("createNodeControlPlane(components)", () => {
  it("serves from whatever components it is handed", async () => {
    const cp = await boot(await nodeDefaults(testConfig()));
    const health = await cp.fetch(new Request("http://localhost/health"));
    expect(health.status).toBe(200);
    expect(await health.json()).toMatchObject({ status: "ok", backends: { hub: "in-process" } });
  });

  it("uses a caller-supplied store for a resource instead of the SQL one", async () => {
    const agents = new MemoryAgentStore();
    const config = testConfig();
    const cp = await boot(await nodeDefaults(config, { stores: { agents } }));

    const created = await cp.fetch(new Request("http://localhost/v1/agents", {
      method: "POST", headers: v1,
      body: JSON.stringify({ name: "composed", model: "claude-sonnet-4-6", system: "hi" }),
    }));
    expect(created.status).toBe(201);
    const { id } = await created.json() as { id: string };

    // The memory store has it; the SQL table does not.
    expect(await agents.findCurrent({ workspaceId: "default", agentId: id })).not.toBeNull();
    const row = await cp.components.database.sql.prepare("SELECT COUNT(*) AS n FROM managed_agents").first<{ n: number }>();
    expect(Number(row!.n)).toBe(0);
  });

  it("lets the realtime component decide whether /v1 streams tail the SQL projection", async () => {
    const config = testConfig();
    // Same in-process hub, but declared multi-replica: the control plane must
    // tail SQL for official streams, which is visible on /health.
    const cp = await boot(await nodeDefaults(config, {
      realtime: { hub: new InProcessEventStreamHub(), replicaSync: { pollIntervalMs: 50 }, description: "declared-multi" },
    }));
    const health = await (await cp.fetch(new Request("http://localhost/health"))).json() as {
      backends: { hub: string; v1_stream: string };
    };
    expect(health.backends.hub).toBe("declared-multi");
    expect(health.backends.v1_stream).toBe("sql-replicated");

    const single = await boot(await nodeDefaults(testConfig(), {
      realtime: { hub: new InProcessEventStreamHub(), replicaSync: null, description: "single" },
    }));
    const singleHealth = await (await single.fetch(new Request("http://localhost/health"))).json() as {
      backends: { v1_stream: string };
    };
    expect(singleHealth.backends.v1_stream).toBe("in-memory");
  });

  it("routes secret sealing through the caller-supplied secrets component", async () => {
    const purposes: string[] = [];
    const secrets: NodeSecrets = {
      cipherFor(purpose) {
        purposes.push(purpose);
        return {
          encrypt: async (plaintext) => `sealed:${purpose}:${plaintext}`,
          decrypt: async (ciphertext) => ciphertext.slice(`sealed:${purpose}:`.length),
        };
      },
    };
    const cp = await boot(await nodeDefaults(testConfig(), { secrets }));

    const vault = await cp.fetch(new Request("http://localhost/v1/vaults", {
      method: "POST", headers: v1, body: JSON.stringify({ display_name: "v" }),
    }));
    expect(vault.status).toBe(201);
    const { id } = await vault.json() as { id: string };
    const credential = await cp.fetch(new Request(`http://localhost/v1/vaults/${id}/credentials`, {
      method: "POST", headers: v1,
      body: JSON.stringify({
        display_name: "k",
        auth: { type: "static_bearer", token: "s3cret", mcp_server_url: "https://mcp.example.com" },
      }),
    }));
    expect(credential.status, await credential.text()).toBe(201);
    expect(purposes).toContain("managed.vault.credentials");
    const row = await cp.components.database.sql.prepare("SELECT sealed_document FROM managed_credentials").first<{ sealed_document: string }>();
    expect(row!.sealed_document).toMatch(/^sealed:managed\.vault\.credentials:/);
  });

  it("serves cap_cli Vault credentials and the device-flow extension on /v1/oma/vaults", async () => {
    const secrets: NodeSecrets = {
      cipherFor: (purpose) => ({
        encrypt: async (plaintext) => `sealed:${purpose}:${plaintext}`,
        decrypt: async (ciphertext) => ciphertext.slice(`sealed:${purpose}:`.length),
      }),
    };
    const cp = await boot(await nodeDefaults(testConfig(), { secrets }));
    const vault = await cp.fetch(new Request("http://localhost/v1/vaults", {
      method: "POST", headers: v1, body: JSON.stringify({ display_name: "cli" }),
    }));
    const { id } = await vault.json() as { id: string };

    const created = await cp.fetch(new Request(`http://localhost/v1/vaults/${id}/credentials`, {
      method: "POST", headers: v1,
      body: JSON.stringify({ auth: { type: "cap_cli", cli_id: "gh", token: "gho_secret_value" } }),
    }));
    const createdText = await created.text();
    expect(created.status, createdText).toBe(201);
    expect(JSON.parse(createdText).auth).toEqual({ type: "cap_cli", cli_id: "gh" });
    expect(createdText).not.toContain("gho_secret_value");

    const unknownCli = await cp.fetch(new Request(`http://localhost/v1/vaults/${id}/credentials`, {
      method: "POST", headers: v1,
      body: JSON.stringify({ auth: { type: "cap_cli", cli_id: "not-a-cli", token: "t" } }),
    }));
    expect(unknownCli.status).toBe(400);

    // Mounted ahead of the legacy /v1/oma/vaults router; neither shadows the other.
    const noDeviceFlow = await cp.fetch(new Request(`http://localhost/v1/oma/vaults/${id}/cap_cli_device_flow`, {
      method: "POST", headers: v1, body: JSON.stringify({ cli_id: "fly" }),
    }));
    expect(noDeviceFlow.status, await noDeviceFlow.text()).toBe(400);
    const missingVault = await cp.fetch(new Request("http://localhost/v1/oma/vaults/vlt_missing/cap_cli_device_flow", {
      method: "POST", headers: v1, body: JSON.stringify({ cli_id: "gh" }),
    }));
    expect(missingVault.status).toBe(404);
    const retrieved = await cp.fetch(new Request(`http://localhost/v1/vaults/${id}`, { headers: v1 }));
    expect(retrieved.status).toBe(200);

    // The official namespace no longer carries the extension.
    const official = await cp.fetch(new Request(`http://localhost/v1/vaults/${id}/cap_cli_device_flow`, {
      method: "POST", headers: v1, body: JSON.stringify({ cli_id: "gh" }),
    }));
    expect(official.status).toBe(404);

    // Legacy /v1/oma/vaults CRUD routes are retired; only the device-flow extension remains mounted.
    const legacy = await cp.fetch(new Request("http://localhost/v1/oma/vaults", {
      method: "POST", headers: v1, body: JSON.stringify({ name: "legacy vault" }),
    }));
    expect(legacy.status).toBe(404);
    const legacyList = await cp.fetch(new Request("http://localhost/v1/oma/vaults", { headers: v1 }));
    expect(legacyList.status).toBe(404);
  });

  it("authenticates through the caller-supplied auth component", async () => {
    const auth: NodeAuth = {
      description: "test-auth",
      handler: async () => new Response("custom-auth", { status: 200 }),
      resolveSession: async (headers) =>
        headers.get("x-test-user") === "alice"
          ? { userId: "user_alice", email: "alice@example.com", name: "Alice" }
          : null,
      findUser: async (id) => (id === "user_alice" ? { name: "Alice", email: "alice@example.com" } : null),
    };
    const cp = await boot(await nodeDefaults(testConfig({ AUTH_DISABLED: undefined }), { auth }));

    expect(await (await cp.fetch(new Request("http://localhost/auth/anything"))).text()).toBe("custom-auth");
    expect((await (await cp.fetch(new Request("http://localhost/health"))).json() as { auth: string }).auth).toBe("test-auth");
    const anonymous = await cp.fetch(new Request("http://localhost/v1/agents", { headers: v1 }));
    expect(anonymous.status).toBe(401);
    const alice = await cp.fetch(new Request("http://localhost/v1/agents", { headers: { ...v1, "x-test-user": "alice" } }));
    expect(alice.status).toBe(200);
  });
});
