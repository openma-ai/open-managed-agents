import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { nodeDefaults } from "../src/components";
import { loadNodeConfig } from "../src/config";
import {
  createNodeOpenSandboxSessionAdapter,
  defaultOpenSandboxLeaseMs,
} from "../src/opensandbox-session-adapter";

const IDLE_MS = 5 * 60_000;

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("Node OpenSandbox Session sandbox adapter", () => {
  it("requires explicit OPENSANDBOX_RUNTIME and enforces lease coverage over idlePauseMs", () => {
    expect(() => createNodeOpenSandboxSessionAdapter({}, IDLE_MS)).toThrow(/OPENSANDBOX_RUNTIME is required/);
    expect(() => createNodeOpenSandboxSessionAdapter(
      { OPENSANDBOX_RUNTIME: "docker", OPENSANDBOX_TIMEOUT_SECONDS: "300" },
      IDLE_MS,
    )).toThrow(/must be at least idlePauseMs/);
    expect(() => createNodeOpenSandboxSessionAdapter(
      { OPENSANDBOX_RUNTIME: "fast" },
      IDLE_MS,
    )).toThrow(/OPENSANDBOX_TEMPLATE_ID/);
    expect(() => createNodeOpenSandboxSessionAdapter(
      { OPENSANDBOX_RUNTIME: "docker", OPENSANDBOX_DEPLOYMENT_ID: "   " },
      IDLE_MS,
    )).toThrow(/OPENSANDBOX_DEPLOYMENT_ID/);
    expect(() => createNodeOpenSandboxSessionAdapter(
      { OPENSANDBOX_RUNTIME: "docker", OPENSANDBOX_EGRESS_MODE: "invalid" },
      IDLE_MS,
    )).toThrow(/OPENSANDBOX_EGRESS_MODE must be gateway or native/);
  });

  it("composes Docker and Kubernetes backends with gateway egress by default and environment snapshots enabled", () => {
    const docker = createNodeOpenSandboxSessionAdapter(
      {
        OPENSANDBOX_DOMAIN: "opensandbox.local:8080",
        OPENSANDBOX_RUNTIME: "docker",
        OPENSANDBOX_DEPLOYMENT_ID: "staging-1",
        SANDBOX_IMAGE: "oma-node:22",
      },
      IDLE_MS,
    );
    expect(docker.adapter.name).toBe("opensandbox");
    expect(docker.adapter.native).toBeUndefined();
    expect(docker.adapter.lifecycle.handle).toBe("changes");
    expect(docker.adapter.lifecycle.snapshotEnvironment).toBeTypeOf("function");
    expect(docker.image(undefined)).toBe("oma-node:22");
    expect(docker.image({ alias: "py", reference: "oma-python:3.12" })).toBe("oma-python:3.12");
    expect(docker.keepAliveMs).toBe(Math.floor(1_800_000 / 3));

    const longIdle = 30 * 60_000;
    const extended = createNodeOpenSandboxSessionAdapter(
      { OPENSANDBOX_RUNTIME: "kubernetes" },
      longIdle,
    );
    expect(extended.keepAliveMs).toBe(Math.floor(defaultOpenSandboxLeaseMs(longIdle) / 3));
  });

  it("composes Fast backend with templateId, omits environment snapshots, and refuses per-environment catalog images", () => {
    const fast = createNodeOpenSandboxSessionAdapter(
      { OPENSANDBOX_RUNTIME: "fast", OPENSANDBOX_TEMPLATE_ID: "tpl-fast-node" },
      IDLE_MS,
    );
    expect(fast.adapter.lifecycle.snapshotEnvironment).toBeUndefined();
    expect(fast.adapter.lifecycle.deleteEnvironmentSnapshot).toBeUndefined();
    expect(fast.image(undefined)).toBe("tpl-fast-node");
    expect(() => fast.image({ alias: "py", reference: "python:3.12" })).toThrow(/cannot honour a per-environment sandbox image/);
    expect(() => createNodeOpenSandboxSessionAdapter(
      { OPENSANDBOX_RUNTIME: "fast", OPENSANDBOX_TEMPLATE_ID: "tpl-fast-node", OPENSANDBOX_ENVIRONMENT_SNAPSHOTS: "true" },
      IDLE_MS,
    )).toThrow(/Fast backend does not support environment snapshots/);
  });

  it("fails closed when OPENSANDBOX_EGRESS_MODE=native is requested on main-node without secrets wiring", () => {
    expect(() => createNodeOpenSandboxSessionAdapter(
      { OPENSANDBOX_RUNTIME: "docker", OPENSANDBOX_EGRESS_MODE: "native" },
      IDLE_MS,
    )).toThrow(/OPENSANDBOX_EGRESS_MODE=native requires/);
  });

  it("nodeDefaults wires SANDBOX_PROVIDER=opensandbox directly through sessionSandboxAdapter", async () => {
    const dir = mkdtempSync(join(tmpdir(), "oma-node-opensandbox-"));
    dirs.push(dir);
    const config = loadNodeConfig({
      NODE_ENV: "test",
      AUTH_DISABLED: "1",
      SANDBOX_PROVIDER: "opensandbox",
      OPENSANDBOX_RUNTIME: "docker",
      OPENSANDBOX_DOMAIN: "localhost:8080",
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
      expect(components.sessionSandboxAdapter?.adapter.name).toBe("opensandbox");
      expect(components).not.toHaveProperty("sandbox");
      expect(components).not.toHaveProperty("sessionSandboxProvider");
      const adapterModule = await import("@open-managed-agents/sandbox-adapter-opensandbox");
      expect(adapterModule).not.toHaveProperty("sandboxFactory");
      expect(adapterModule).not.toHaveProperty("sandboxProvider");
    } finally {
      await components.realtime.stop?.();
      await components.database.stop?.();
    }
  });
});
