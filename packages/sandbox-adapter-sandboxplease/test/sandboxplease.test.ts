import type { SandboxPlan } from "@open-managed-agents/sandbox";
import type { Sandbox, SandboxPlease } from "sandboxplease";
import { describe, expect, it } from "vitest";
import { optionsFromEnvironment } from "../src/index";
import { createSandboxPleaseV2Adapter, SANDBOXPLEASE_BASE_IMAGE } from "../src/v2";

const scope = { workspaceId: "ws", environmentId: "env", sessionId: "sess", workId: "work" };
const plan = (from: SandboxPlan["from"] = { image: SANDBOXPLEASE_BASE_IMAGE }): SandboxPlan => ({
  from,
  egress: null,
  stores: [],
  outputs: { bindingId: "out", mountPath: "/mnt/session/outputs" },
  idleMs: 60_000,
  labels: { workspaceId: "ws", sessionId: "sess" },
});
const signal = new AbortController().signal;
const connection = { apiKey: "key", sandbox: "e2b", size: "small" };

function apiError(code: string, status = 409) {
  return Object.assign(new Error(code), { code, status });
}

function fakeService(options: { pause?: Error; snapshot?: Error; create?: Error; onCreate?: () => void } = {}) {
  const calls: string[] = [];
  const created: Record<string, unknown>[] = [];
  const sandboxes = new Map<string, Sandbox>();
  const make = (id: string, status: "running" | "paused" | "killed" = "running") => {
    const sandbox = {
      id,
      provider: "e2b",
      pricePerHour: 0.08,
      status,
      exec: async (cmd: string) => ({ stdout: cmd === "pwd" ? "/home/user\n" : "", stderr: "", exitCode: 0 }),
      pause: async () => { calls.push(`pause ${id}`); if (options.pause) throw options.pause; },
      resume: async () => { calls.push(`resume ${id}`); },
      snapshot: async () => { calls.push(`snapshot ${id}`); if (options.snapshot) throw options.snapshot; return { id: `snap_${id}` }; },
      kill: async () => { calls.push(`kill ${id}`); },
    } as unknown as Sandbox;
    sandboxes.set(id, sandbox);
    return sandbox;
  };
  const client = {
    sandboxes: {
      create: async (params: Record<string, unknown>) => {
        created.push(params);
        if (options.create) throw options.create;
        options.onCreate?.();
        return make(`sbx_${created.length}`);
      },
      get: async (id: string) => {
        const sandbox = sandboxes.get(id);
        if (!sandbox) throw apiError("not_found", 404);
        return sandbox;
      },
    },
    snapshots: {
      delete: async (id: string) => {
        calls.push(`delete ${id}`);
        if (id === "snap_missing") throw apiError("not_found", 404);
      },
    },
  } as unknown as SandboxPlease;
  return { client, calls, created, make };
}

describe("SandboxPlease adapter", () => {
  it("requires a key", () => {
    expect(() => optionsFromEnvironment({ SANDBOXPLEASE_API_KEY: " " })).toThrow("SANDBOXPLEASE_API_KEY");
    expect(optionsFromEnvironment({ SANDBOXPLEASE_API_KEY: "k", SANDBOXPLEASE_SANDBOX: "e2b" }))
      .toEqual({ apiKey: "k", sandbox: "e2b", size: "small" });
  });

  it("creates with the lease as idle timeout and the lifetime as timeout", async () => {
    const service = fakeService();
    const adapter = createSandboxPleaseV2Adapter({ connection, leaseMs: 960_000, maxLifetimeMs: 3_600_000, client: service.client });
    const acquired = await adapter.lifecycle.acquire({ scope, plan: plan(), signal });
    expect(acquired).not.toBe("gone");
    if (acquired === "gone") return;
    expect(service.created).toEqual([{ sandbox: "e2b", size: "small", timeout: 3600, idleTimeout: 960 }]);
    expect(acquired.handle).toEqual({ provider: "sandboxplease", runtimeId: "sbx_1", metadata: { provider: "e2b" } });
    expect(await acquired.runtime.resolveWorkspaceRoot()).toBe("/home/user");
    expect(acquired.runtime).toHaveProperty("spawnDuplexProcess");
    expect(acquired.runtime).toHaveProperty("startManagedProcess");
  });

  it("refuses a custom image on E2B before allocating", async () => {
    const service = fakeService();
    const adapter = createSandboxPleaseV2Adapter({ connection, leaseMs: 960_000, client: service.client });
    await expect(adapter.lifecycle.acquire({ scope, plan: plan({ image: "node:22-slim" }), signal }))
      .rejects.toThrow("cannot use a custom OpenMA container image on E2B");
    expect(service.created).toEqual([]);
  });

  it("refuses a lease that does not cover the idle pause", async () => {
    const service = fakeService();
    const adapter = createSandboxPleaseV2Adapter({ connection, leaseMs: 30_000, client: service.client });
    await expect(adapter.lifecycle.acquire({ scope, plan: plan(), signal })).rejects.toThrow("must exceed the plan idleMs");
  });

  it("resumes a paused sandbox on attach and reports killed or unknown ones as gone", async () => {
    const service = fakeService();
    const adapter = createSandboxPleaseV2Adapter({ connection, leaseMs: 960_000, client: service.client });
    service.make("sbx_paused", "paused");
    service.make("sbx_killed", "killed");
    const attached = await adapter.lifecycle.attach({ scope, handle: { provider: "sandboxplease", runtimeId: "sbx_paused" }, signal });
    expect(attached).not.toBe("gone");
    expect(service.calls).toEqual(["resume sbx_paused"]);
    expect(await adapter.lifecycle.attach({ scope, handle: { provider: "sandboxplease", runtimeId: "sbx_killed" }, signal })).toBe("gone");
    expect(await adapter.lifecycle.attach({ scope, handle: { provider: "sandboxplease", runtimeId: "sbx_none" }, signal })).toBe("gone");
    await expect(adapter.lifecycle.attach({ scope, handle: { provider: "e2b", runtimeId: "x" }, signal }))
      .rejects.toThrow("received a e2b reference");
  });

  it("pauses in place, snapshots, and starts a new sandbox from a snapshot", async () => {
    const service = fakeService();
    const adapter = createSandboxPleaseV2Adapter({ connection, leaseMs: 960_000, client: service.client });
    const acquired = await adapter.lifecycle.acquire({ scope, plan: plan(), signal });
    if (acquired === "gone") throw new Error("gone");
    const input = { scope, runtime: acquired.runtime, handle: acquired.handle, signal };
    expect(await adapter.lifecycle.pause(input)).toEqual({ provider: "sandboxplease", ref: "sbx_1", kind: "self" });
    const ref = await adapter.lifecycle.checkpoint(input);
    expect(ref).toMatchObject({ provider: "sandboxplease", ref: "snap_sbx_1", kind: "snapshot" });
    const restored = await adapter.lifecycle.resume({ scope, ref, plan: plan(), signal });
    expect(restored).not.toBe("gone");
    expect(service.created[1]).toEqual({ fromSnapshot: "snap_sbx_1", timeout: 3600, idleTimeout: 960 });
    expect(await adapter.lifecycle.snapshotEnvironment!(input)).toEqual({ adapter: "sandboxplease", ref: "snap_sbx_1" });
    await adapter.lifecycle.discard({ scope, ref });
    await adapter.lifecycle.deleteEnvironmentSnapshot!({ ref: { adapter: "sandboxplease", ref: "snap_missing" } });
    expect(service.calls).toEqual([
      "pause sbx_1", "snapshot sbx_1", "snapshot sbx_1", "delete snap_sbx_1", "delete snap_missing",
    ]);
  });

  it("degrades to kind self where the provider has no pause or snapshot", async () => {
    const unsupported = apiError("feature_not_supported", 400);
    const service = fakeService({ pause: unsupported, snapshot: unsupported });
    const adapter = createSandboxPleaseV2Adapter({ connection, leaseMs: 960_000, client: service.client });
    const acquired = await adapter.lifecycle.acquire({ scope, plan: plan(), signal });
    if (acquired === "gone") throw new Error("gone");
    const input = { scope, runtime: acquired.runtime, handle: acquired.handle, signal };
    expect(await adapter.lifecycle.pause(input)).toEqual({ provider: "sandboxplease", ref: "sbx_1", kind: "self" });
    expect(await adapter.lifecycle.checkpoint(input)).toEqual({ provider: "sandboxplease", ref: "sbx_1", kind: "self" });
  });

  it("reports an expired snapshot as gone and maps throttling to a retry", async () => {
    const gone = fakeService({ create: apiError("not_found", 404) });
    const adapter = createSandboxPleaseV2Adapter({ connection, leaseMs: 960_000, client: gone.client });
    expect(await adapter.lifecycle.acquire({
      scope, plan: plan({ environmentSnapshot: { adapter: "sandboxplease", ref: "snap_old" } }), signal,
    })).toBe("gone");
    const busy = fakeService({ create: Object.assign(apiError("rate_limited", 429), { retryAfter: 3 }) });
    const throttled = createSandboxPleaseV2Adapter({ connection, leaseMs: 960_000, client: busy.client });
    await expect(throttled.lifecycle.acquire({ scope, plan: plan(), signal }))
      .rejects.toMatchObject({ name: "RetryableSandboxError", retryAfterMs: 3000 });
  });

  it("kills the sandbox and aborts when the signal fires while it is being created", async () => {
    const controller = new AbortController();
    const service = fakeService({ onCreate: () => controller.abort(new Error("caller gave up")) });
    const adapter = createSandboxPleaseV2Adapter({ connection, leaseMs: 960_000, client: service.client });
    await expect(adapter.lifecycle.acquire({ scope, plan: plan(), signal: controller.signal })).rejects.toThrow("caller gave up");
    expect(service.calls).toEqual(["kill sbx_1"]);
  });

  it("reports a sandbox that disappeared before a checkpoint, pause or snapshot as gone", async () => {
    const service = fakeService();
    const adapter = createSandboxPleaseV2Adapter({ connection, leaseMs: 960_000, client: service.client });
    const acquired = await adapter.lifecycle.acquire({ scope, plan: plan(), signal });
    if (acquired === "gone") throw new Error("gone");
    const input = { scope, runtime: acquired.runtime, handle: { provider: "sandboxplease", runtimeId: "sbx_none" }, signal };
    await expect(adapter.lifecycle.checkpoint(input)).rejects.toMatchObject({ name: "SandboxGoneError" });
    await expect(adapter.lifecycle.pause(input)).rejects.toMatchObject({ name: "SandboxGoneError" });
    await expect(adapter.lifecycle.snapshotEnvironment!(input)).rejects.toMatchObject({ name: "SandboxGoneError" });
  });

  it("releases idempotently and lists nothing without provider labels", async () => {
    const service = fakeService();
    const adapter = createSandboxPleaseV2Adapter({ connection, leaseMs: 960_000, client: service.client });
    service.make("sbx_live");
    await adapter.lifecycle.release({ scope, handle: { provider: "sandboxplease", runtimeId: "sbx_live" } });
    await adapter.lifecycle.release({ scope, handle: { provider: "sandboxplease", runtimeId: "sbx_none" } });
    expect(service.calls).toEqual(["kill sbx_live"]);
    expect(await adapter.lifecycle.list({ labels: { sessionId: "sess" }, signal })).toEqual([]);
  });
});
