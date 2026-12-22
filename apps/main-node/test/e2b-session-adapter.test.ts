// SANDBOX_PROVIDER=e2b on Node: Session sandboxes run through the native
// Sandbox SDK v2 E2B adapter, with the `e2b` SDK loaded from main-node's own
// dependencies (src/e2b-session-adapter.ts, src/components.ts). The adapter
// declares `e2b` only as an optional peer and the workspace does not
// auto-install peers, so main-node's install is the one that must resolve.

import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { nodeDefaults } from "../src/components";
import { loadNodeConfig } from "../src/config";
import { createNodeE2BSessionAdapter, defaultE2BLeaseMs } from "../src/e2b-session-adapter";

const IDLE_MS = 5 * 60_000;

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

describe("Node E2B Session sandbox adapter", () => {
  it("uses oma-worker for ordinary operations and root-private v2 management without shell fallback", async () => {
    const users: unknown[] = [];
    const reads: string[] = [];
    const sandbox = { sandboxId: "sb", kill: async () => {},
      commands: { run: async (_cmd: string, opts?: {user?: string}) => { users.push(opts?.user); return {stdout: "", stderr: "", exitCode: 0}; } },
      files: { read: async (path: string, opts?: {user?: string}) => { reads.push(path); users.push(opts?.user); return path.endsWith("/ready") ? "oma-managed-v1" : "ordinary"; }, write: async () => {} },
    };
    const sdk = { Sandbox: { connect: async () => sandbox } };
    const composition = await createNodeE2BSessionAdapter({E2B_MAX_LIFETIME_MS: "3600000"}, IDLE_MS, async () => sdk);
    const attached = await composition.adapter.lifecycle.attach({handle: {provider: "e2b", runtimeId: "sb"}, signal: new AbortController().signal} as Parameters<typeof composition.adapter.lifecycle.attach>[0]);
    if (attached === "gone") throw Error("unexpected gone");
    await attached.runtime.readFile("/workspace/file");
    // Both the attach-time WORKDIR probe (`pwd`) and ordinary file reads run as `oma-worker`.
    expect(users).toEqual(["oma-worker", "oma-worker"]);
    await expect(attached.runtime.startManagedProcess({command: "/usr/local/bin/node", env: {}})).rejects.toThrow(/not ready/);
    expect(reads).toEqual(["/workspace/file", "/run/oma-managed/ready"]);
    expect(users).toEqual(["oma-worker", "oma-worker", "root"]);
  });
  it.each([
    ["Work runner configured", { OPENMA_WORK_RUNNER_COMMAND: "/usr/local/bin/node" }, false],
    ["no Work runner", {}, true],
  ] as const)("creates sandboxes whose implicit auto-resume matches cold Work finalization (%s)", async (_label, extra, autoResume) => {
    const created: Array<{ lifecycle?: { autoResume?: boolean } }> = [];
    const commands: string[] = [];
    // A trusted-template create returns only after the template start command
    // wrote the launcher ready marker (template.mjs waitForFile).
    const sandbox = { sandboxId: "sb", kill: async () => {},
      commands: { run: async (cmd: string) => {
        commands.push(cmd);
        return cmd === "id -u; id -g"
          ? { stdout: "1000\n1000\n", stderr: "", exitCode: 0 }
          : { stdout: "", stderr: "", exitCode: 0 };
      } },
      files: { read: async (path: string) => path === "/run/oma-managed/ready" ? "oma-managed-v2" : "", write: async () => {} } };
    const sdk = { Sandbox: { create: async (_template: string, options: { lifecycle?: { autoResume?: boolean } }) => { created.push(options); return sandbox; } } };
    const composition = await createNodeE2BSessionAdapter({ E2B_MAX_LIFETIME_MS: "3600000", ...extra }, IDLE_MS, async () => sdk);
    const acquired = await composition.adapter.lifecycle.acquire({ plan: { from: { image: "tpl" }, idleMs: IDLE_MS, labels: {} }, signal: new AbortController().signal } as never);
    expect(acquired).not.toBe("gone");
    expect(created[0]?.lifecycle?.autoResume).toBe(autoResume);
    // The template launcher is already running: no snapshot-style restart.
    expect(commands.some(cmd => cmd.includes("/opt/oma-managed/launcher.py"))).toBe(false);
  });
  it("loads the e2b SDK and builds the v2 adapter with the account's lifetime cap", async () => {
    let loaded: { Sandbox?: { create?: unknown } } | undefined;
    const adapter = await createNodeE2BSessionAdapter(
      { E2B_MAX_LIFETIME_MS: "3600000", SANDBOX_IMAGE: "oma-base" },
      IDLE_MS,
      async () => (loaded = await import("e2b")),
    );
    expect(typeof loaded?.Sandbox?.create).toBe("function");
    expect(adapter.adapter.name).toBe("e2b");
    expect(adapter.adapter.lifecycle.maxLifetimeMs).toBe(3_600_000);
    expect(adapter.keepAliveMs).toBe(Math.floor(defaultE2BLeaseMs(IDLE_MS) / 3));
    expect(adapter.image(undefined)).toBe("oma-base");
    expect(adapter.image({ alias: "py", reference: "tpl-python" })).toBe("tpl-python");
  });

  it("requires E2B_MAX_LIFETIME_MS", async () => {
    await expect(createNodeE2BSessionAdapter({}, IDLE_MS)).rejects.toThrow(/E2B_MAX_LIFETIME_MS is required/);
    await expect(createNodeE2BSessionAdapter({ E2B_MAX_LIFETIME_MS: "1h" }, IDLE_MS)).rejects.toThrow(/positive integer/);
  });

  it("refuses a lease shorter than idlePauseMs + the margin (design §0.0b A.10)", async () => {
    await expect(createNodeE2BSessionAdapter({ E2B_MAX_LIFETIME_MS: "3600000", E2B_SANDBOX_TIMEOUT_MS: String(IDLE_MS) }, IDLE_MS, async () => ({})))
      .rejects.toThrow(/must be at least idlePauseMs/);
  });

  it("nodeDefaults composes it directly through sessionSandboxAdapter for a standalone SANDBOX_PROVIDER=e2b deployment", async () => {
    const dir = mkdtempSync(join(tmpdir(), "oma-node-e2b-"));
    dirs.push(dir);
    const config = loadNodeConfig({
      NODE_ENV: "test",
      AUTH_DISABLED: "1",
      SANDBOX_PROVIDER: "e2b",
      E2B_MAX_LIFETIME_MS: "3600000",
      MEMORY_QUEUE: "disabled",
      DATABASE_PATH: join(dir, "oma.db"),
      AUTH_DATABASE_PATH: join(dir, "auth.db"),
      SANDBOX_WORKDIR: join(dir, "sandboxes"),
      MEMORY_BLOB_DIR: join(dir, "memories"),
      FILES_BLOB_DIR: join(dir, "files"),
      SESSION_OUTPUTS_DIR: join(dir, "outputs"),
    });
    const components = await nodeDefaults(config);
    try {
      expect(config.processMode).toBe("standalone");
      expect(components.sessionSandboxAdapter?.adapter.name).toBe("e2b");
      expect(components).not.toHaveProperty("sandbox");
      expect(components).not.toHaveProperty("sessionSandboxProvider");
      const adapterModule = await import("@open-managed-agents/sandbox-adapter-e2b");
      expect(adapterModule).not.toHaveProperty("sandboxFactory");
      expect(adapterModule).not.toHaveProperty("sandboxProvider");
    } finally {
      await components.realtime.stop?.();
      await components.database.stop?.();
    }
  });
});
