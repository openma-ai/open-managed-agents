import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import type {
  NodeSessionSandboxAdapter,
  SandboxAdapterPort,
} from "@open-managed-agents/control-plane-node";
import type {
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
  const dir = mkdtempSync(join(tmpdir(), "oma-v2-composition-"));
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
    return `${this.#label}:${command}`;
  }
  async readFile() { return ""; }
  async readFileBytes() { return new Uint8Array(); }
  async writeFile() { return ""; }
  async writeFileBytes() { return ""; }
  async setEnvVars() {}
  async startProcess() { return null; }
  async resolveWorkspaceRoot() { return "/workspace"; }
  async destroy() { this.destroyedCount += 1; }
  runtimeHandle() { return { provider: "acme-v2", runtimeId: "rt_1" }; }
  runtimeCapabilities() { return { lease: false, suspend: [], checkpoint: [] }; }
  async status() { return "running" as const; }
  async renewLease() {}
  async suspend(): Promise<never> { throw new Error("unsupported"); }
  async resume(): Promise<never> { throw new Error("unsupported"); }
  async checkpoint(): Promise<never> { throw new Error("unsupported"); }
}

function makeFakeV2SessionAdapter(opts: { gone?: boolean } = {}) {
  const acquireCalls: Array<{ scope: unknown; image: string }> = [];
  const releaseCalls: Array<{ scope: unknown; handle: SandboxHandle }> = [];
  const runtime = new PrivateFieldRuntime("acme");
  const handle: SandboxHandle = { provider: "acme-v2", runtimeId: "rt_1" };

  const adapter: SandboxAdapterPort<SandboxPort> = {
    name: "acme-v2",
    lifecycle: {
      handle: "changes",
      maxLifetimeMs: null,
      acquire: async (input) => {
        acquireCalls.push({
          scope: input.scope,
          image: "image" in input.plan.from ? input.plan.from.image : input.plan.from.snapshot.ref,
        });
        if (opts.gone) return "gone";
        return { runtime, handle };
      },
      attach: async () => "gone",
      keepAlive: async () => "gone",
      checkpoint: async ({ handle: h }) => ({ provider: h.provider, ref: h.runtimeId, kind: "self" }),
      pause: async ({ handle: h }) => ({ provider: h.provider, ref: h.runtimeId, kind: "self" }),
      resume: async () => "gone",
      release: async (input) => {
        releaseCalls.push({ scope: input.scope, handle: input.handle });
      },
      discard: async () => {},
      list: async () => [],
    },
    vendor: {
      sandboxIdentity: () => "acme-v2:rt_1",
      exec: async (r, cmd) => ({ stdout: await r.exec(cmd), stderr: "", exitCode: 0 }),
      readFile: async () => null,
      writeFile: async () => {},
      setEnv: async () => {},
      asSandboxPort: (r) => r,
    },
  };

  const sessionAdapter: NodeSessionSandboxAdapter = {
    adapter,
    image: (catalogImage) => catalogImage?.reference ?? "acme/default:latest",
    keepAliveMs: 20_000,
  };

  return { sessionAdapter, runtime, handle, acquireCalls, releaseCalls };
}

describe("pure-v2 Node control-plane composition", () => {
  it("boots createNodeControlPlane with ONLY sessionSandboxAdapter and no legacy v1 sandbox properties", async () => {
    const { sessionAdapter } = makeFakeV2SessionAdapter();
    const defaults = await nodeDefaults(testConfig(), { sessionSandboxAdapter: sessionAdapter });
    expect(defaults.sessionSandboxAdapter).toBe(sessionAdapter);
    expect(defaults).not.toHaveProperty("sandbox");
    expect(defaults).not.toHaveProperty("sessionSandboxProvider");

    const cp = await createNodeControlPlane(defaults);
    created.push(cp);

    const health = await cp.fetch(new Request("http://localhost/health"));
    expect(health.status).toBe(200);
    expect(await health.json()).toMatchObject({ status: "ok" });
  });

  it("fails closed in standalone mode when sessionSandboxAdapter is omitted", async () => {
    const defaults = await nodeDefaults(testConfig());
    try {
      const { sessionSandboxAdapter: _omitted, ...missingAdapter } = defaults;
      await expect(createNodeControlPlane(missingAdapter)).rejects.toThrow(
        /requires components\.sessionSandboxAdapter \(Sandbox SDK v2\)/,
      );
    } finally {
      await defaults.realtime.stop?.();
      await defaults.database.stop?.();
    }
  });

  it("allows serverless mode to boot without sessionSandboxAdapter", async () => {
    const defaults = await nodeDefaults(testConfig());
    const serverlessComponents = {
      ...defaults,
      config: { ...defaults.config, processMode: "serverless" as const },
      sessionSandboxAdapter: undefined,
    };
    const cp = await createNodeControlPlane(serverlessComponents);
    created.push(cp);

    const health = await cp.fetch(new Request("http://localhost/health"));
    expect(health.status).toBe(200);
    expect(await health.json()).toMatchObject({ status: "ok" });
  });
});
