import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import {
  createSandboxFactoryFromV2Adapter,
  type NodeSessionSandboxAdapter,
} from "@open-managed-agents/control-plane-node";
import type {
  SandboxAdapterPort,
  SandboxHandle,
  SandboxPort,
  SandboxRuntimePort,
} from "@open-managed-agents/sandbox";

import { nodeDefaults } from "../src/components.js";
import { loadNodeConfig, type NodeConfig } from "../src/config.js";
import { createNodeControlPlane, type NodeControlPlane } from "../src/control-plane.js";

const created: NodeControlPlane[] = [];
const dirs: string[] = [];

afterEach(async () => {
  await Promise.all(created.splice(0).map((cp) => cp.stop("test")));
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function testConfig(overrides: Record<string, string | undefined> = {}): NodeConfig {
  const dir = mkdtempSync(join(tmpdir(), "oma-v2-factory-"));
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

/** Class using an ES `#private` field to verify Proxy method binding works. */
class PrivateFieldRuntime implements SandboxPort, SandboxRuntimePort {
  #label: string;
  destroyedCount = 0;

  constructor(label: string) {
    this.#label = label;
  }

  async exec(command: string) {
    return { stdout: `${this.#label}:${command}`, stderr: "", exitCode: 0 };
  }
  async readFile() { return ""; }
  async readFileBytes() { return new Uint8Array(); }
  async writeFile() {}
  async writeFileBytes() {}
  async setEnvVars() {}
  async registerCommandSecrets() {}
  async startProcess() { return { pid: 1 }; }
  resolveWorkspaceRoot() { return "/workspace"; }
  async destroy() { this.destroyedCount += 1; }
  runtimeHandle() { return { provider: "acme-v2", runtimeId: "rt_1" }; }
  async renewLease() {}
  async suspend() { return { status: "unsupported" as const, reason: "n/a" }; }
  async checkpoint() { return { status: "unsupported" as const, reason: "n/a" }; }
  async discard() {}
}

function makeFakeV2SessionAdapter(opts: { gone?: boolean } = {}) {
  const acquireCalls: Array<{ scope: unknown; image: string }> = [];
  const releaseCalls: Array<{ scope: unknown; handle: SandboxHandle }> = [];
  const runtime = new PrivateFieldRuntime("acme");
  const handle: SandboxHandle = { provider: "acme-v2", id: "rt_1", epoch: 1 };

  const adapter: SandboxAdapterPort = {
    name: "acme-v2",
    lifecycle: {
      acquire: async (input) => {
        acquireCalls.push({
          scope: input.scope,
          image: "image" in input.plan.from ? input.plan.from.image : input.plan.from.snapshot.id,
        });
        if (opts.gone) return "gone";
        return { runtime, handle, ports: {} as never, leaseMs: 60_000, maxLifetimeMs: null };
      },
      attach: async () => "gone",
      keepAlive: async () => "gone",
      checkpoint: async () => ({ kind: "self" }),
      pause: async () => ({ kind: "self" }),
      resume: async () => "gone",
      release: async (input) => {
        releaseCalls.push({ scope: input.scope, handle: input.handle });
      },
      discard: async () => {},
      list: async () => [],
    },
    vendor: {
      classifyError: () => "transient",
    },
  };

  const sessionAdapter: NodeSessionSandboxAdapter = {
    adapter,
    image: (catalogImage) => catalogImage?.reference ?? "acme/default:latest",
    keepAliveMs: 20_000,
  };

  return { sessionAdapter, runtime, handle, acquireCalls, releaseCalls };
}

describe("createSandboxFactoryFromV2Adapter & pure-v2 Node composition", () => {
  it("creates an allocation-isolated SandboxFactory backed by v2 lifecycle.acquire/release", async () => {
    const { sessionAdapter, runtime, handle, acquireCalls, releaseCalls } = makeFakeV2SessionAdapter();
    const factory = createSandboxFactoryFromV2Adapter(sessionAdapter);
    expect(factory.capabilities).toEqual({ allocationIsolation: true });

    const sandbox = await factory(
      {
        sessionId: "sess_1",
        workspaceId: "ws_1",
        environmentId: "env_1",
        allocationId: "alloc_1",
        workdir: "/workspace",
        image: { alias: "custom", reference: "acme/custom:v2" },
      },
      {},
    );

    expect(acquireCalls).toEqual([
      {
        scope: {
          workspaceId: "ws_1",
          environmentId: "env_1",
          sessionId: "sess_1",
          workId: "alloc_1",
        },
        image: "acme/custom:v2",
      },
    ]);

    // Proxy binds methods to the underlying instance so ES #private fields work.
    expect(await sandbox.exec("echo hi")).toEqual({ stdout: "acme:echo hi", stderr: "", exitCode: 0 });
    expect("runtimeHandle" in sandbox).toBe(true);

    // destroy() releases via v2 lifecycle idempotently without touching raw runtime.destroy().
    await sandbox.destroy();
    await sandbox.destroy();
    expect(releaseCalls).toHaveLength(1);
    expect(releaseCalls[0]?.handle).toEqual(handle);
    expect(runtime.destroyedCount).toBe(0);
  });

  it("throws when v2 lifecycle.acquire returns gone", async () => {
    const { sessionAdapter } = makeFakeV2SessionAdapter({ gone: true });
    const factory = createSandboxFactoryFromV2Adapter(sessionAdapter);
    await expect(factory({ sessionId: "sess_gone", workdir: "/workspace" }, {})).rejects.toThrow(/returned "gone" on acquire/);
  });

  it("boots createNodeControlPlane with ONLY sessionSandboxAdapter and no legacy v1 sandbox factory", async () => {
    const { sessionAdapter } = makeFakeV2SessionAdapter();
    const defaults = await nodeDefaults(testConfig(), { sessionSandboxAdapter: sessionAdapter });
    expect(defaults.sessionSandboxAdapter).toBe(sessionAdapter);
    expect(defaults.sessionSandboxProvider).toBeUndefined();
    expect(defaults.sandbox.capabilities).toEqual({ allocationIsolation: true });

    // Also verify createNodeControlPlane accepts pure-v2 components with `sandbox` omitted completely.
    const { sandbox: _omitted, ...pureV2Components } = defaults;
    const cp = await createNodeControlPlane(pureV2Components);
    created.push(cp);

    const health = await cp.fetch(new Request("http://localhost/health"));
    expect(health.status).toBe(200);
    expect(await health.json()).toMatchObject({ status: "ok" });
  });

  it("fails closed if both sandbox and sessionSandboxAdapter are omitted", async () => {
    const defaults = await nodeDefaults(testConfig());
    try {
      const { sandbox: _s, sessionSandboxAdapter: _a, ...missingBoth } = defaults;
      await expect(createNodeControlPlane(missingBoth)).rejects.toThrow(
        /requires components\.sessionSandboxAdapter \(Sandbox SDK v2\) or components\.sandbox \(legacy v1\)/,
      );
    } finally {
      await defaults.realtime.stop?.();
      await defaults.database.stop?.();
    }
  });
});
