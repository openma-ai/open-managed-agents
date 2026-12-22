import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  RetryableSandboxError,
  SandboxGoneError,
  type SandboxPlan,
} from "@open-managed-agents/sandbox";
import { SandboxAssemblyError } from "@open-managed-agents/sandbox-port-kit/ports";

import {
  GroundboxSandbox,
  optionsFromEnvironment,
  setGroundboxSdkLoaderForTesting,
  type GroundboxClient,
} from "../src/groundbox";
import {
  GROUNDBOX_DEFAULT_IMAGE,
  GROUNDBOX_MANAGED_LABEL,
  GROUNDBOX_SESSION_LABEL,
  GROUNDBOX_WORKSPACE_LABEL,
  createGroundboxV2Adapter,
} from "../src/v2";

class ApiError extends Error {
  constructor(
    readonly code: string,
    readonly status: number,
    message = code,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
  }
}

type Fake = { [K in keyof GroundboxClient]: ReturnType<typeof vi.fn> };

function fakeClient(): Fake {
  return {
    create_sandbox: vi.fn(async () => ({ id: "sbx_1", status: "running" })),
    wait_for_sandbox: vi.fn(async (id: string) => ({ id, status: "running" })),
    get_sandbox: vi.fn(async (id: string) => ({ id, status: "running" })),
    list_sandboxes: vi.fn(async () => ({ data: [], next_cursor: null })),
    update_sandbox: vi.fn(async (id: string) => ({ id, status: "running" })),
    set_egress: vi.fn(async (id: string) => ({ id, status: "running" })),
    delete_sandbox: vi.fn(async (id: string) => ({ id, status: "stopped" })),
    pause_sandbox: vi.fn(async (id: string) => ({ id, status: "paused" })),
    resume_sandbox: vi.fn(async (id: string) => ({ id, status: "running" })),
    start_sandbox: vi.fn(async (id: string) => ({ id, status: "running" })),
    run_command: vi.fn(async (_id: string, cmd: unknown) => (
      cmd === "pwd"
        ? { exit_code: 0, stdout: "/home/runner\n", stderr: "" }
        : { exit_code: 0, stdout: "", stderr: "" }
    )),
    start_command: vi.fn(async () => ({ id: "ex_1", pid: 42, state: "running", exit_code: null })),
    get_command: vi.fn(async () => ({ id: "ex_1", state: "running", exit_code: null })),
    get_command_output: vi.fn(async () => ({ stdout: "", stderr: "", seq: 0, more: false })),
    kill_command: vi.fn(async () => ({ id: "ex_1", state: "exited", exit_code: 137 })),
    stream_command: vi.fn(),
    read_file: vi.fn(async () => new TextEncoder().encode("hello")),
    write_file: vi.fn(async () => ({})),
    keep_snapshot: vi.fn(async () => ({ id: "snap_1" })),
    delete_snapshot: vi.fn(async () => ({})),
  };
}

const scope = { workspaceId: "ws_1", environmentId: "env_1", sessionId: "sess_1", workId: "work_1" };
const plan = (overrides: Partial<SandboxPlan> = {}): SandboxPlan => ({
  from: { image: GROUNDBOX_DEFAULT_IMAGE },
  egress: null,
  stores: [],
  outputs: { bindingId: "out_1", mountPath: "/mnt/session/outputs" },
  idleMs: 60_000,
  labels: { workspaceId: "ws_1", sessionId: "sess_1" },
  ...overrides,
});

const connection = optionsFromEnvironment({ GROUNDBOX_API_KEY: "gbx_test" });

let client: Fake;

beforeEach(() => {
  client = fakeClient();
  setGroundboxSdkLoaderForTesting(async () => ({
    Groundbox: class {
      constructor() {
        return client as unknown as GroundboxClient;
      }
    } as never,
  }));
});

afterEach(() => {
  setGroundboxSdkLoaderForTesting(undefined);
  vi.useRealTimers();
});

describe("createGroundboxV2Adapter", () => {
  it("validates leaseMs and rejects invalid adapter configuration", () => {
    expect(() => createGroundboxV2Adapter({ connection, leaseMs: 1_000 })).toThrow(SandboxAssemblyError);
    expect(() => createGroundboxV2Adapter({ connection, leaseMs: 60_000.5 })).toThrow(SandboxAssemblyError);
  });

  it("acquires from default template, custom OCI image, or environment snapshot with egress policy", async () => {
    const adapter = createGroundboxV2Adapter({
      connection: { ...connection, template: "py-base", cpus: 2, memoryGb: 4 },
      channels: ["github.com"],
    });
    expect(adapter.name).toBe("groundbox");
    expect(adapter.lifecycle.handle).toBe("changes");
    expect(adapter.lifecycle.maxLifetimeMs).toBeNull();

    // Default image uses template + root user + limited egress allow_hosts
    const limited = await adapter.lifecycle.acquire({
      scope,
      plan: plan({
        egress: {
          scope: { workspaceId: "ws_1", sessionId: "sess_1", generation: 1 },
          networking: { type: "limited", hosts: ["api.example.com"], packageSources: [], mcpHosts: [] },
          substitutions: [],
        },
      }),
      signal: new AbortController().signal,
    });
    expect(limited).not.toBe("gone");
    if (limited === "gone") throw new Error("unexpected gone");
    expect(limited.runtime).toBeInstanceOf(GroundboxSandbox);
    expect(limited.handle).toEqual({ provider: "groundbox", runtimeId: "sbx_1" });
    expect(client.create_sandbox).toHaveBeenLastCalledWith(
      expect.objectContaining({
        metadata: {
          [GROUNDBOX_MANAGED_LABEL]: "true",
          [GROUNDBOX_WORKSPACE_LABEL]: "ws_1",
          [GROUNDBOX_SESSION_LABEL]: "sess_1",
        },
        template: "py-base",
        user: "root",
        cpus: 2,
        memory_gb: 4,
        allow_hosts: ["api.example.com", "github.com"],
      }),
      expect.any(Object),
    );

    // Custom OCI image + unrestricted egress (no allow_hosts) + queued wait
    client.create_sandbox.mockResolvedValueOnce({ id: "sbx_2", status: "queued" });
    const custom = await adapter.lifecycle.acquire({
      scope,
      plan: plan({
        from: { image: "node:22-slim" },
        egress: {
          scope: { workspaceId: "ws_1", sessionId: "sess_1", generation: 1 },
          networking: { type: "unrestricted" },
          substitutions: [],
        },
      }),
      signal: new AbortController().signal,
    });
    expect(custom).not.toBe("gone");
    expect(client.create_sandbox.mock.calls[1]![0]).toMatchObject({ image: "node:22-slim" });
    expect(client.create_sandbox.mock.calls[1]![0]).not.toHaveProperty("allow_hosts");
    expect(client.wait_for_sandbox).toHaveBeenCalledWith("sbx_2", { timeout_s: 600 });

    // Environment snapshot acquire + gone on 404 + foreign adapter rejection
    const fromSnap = await adapter.lifecycle.acquire({
      scope,
      plan: plan({ from: { environmentSnapshot: { adapter: "groundbox", ref: "snap_env" } } }),
      signal: new AbortController().signal,
    });
    expect(fromSnap).not.toBe("gone");
    expect(client.create_sandbox.mock.calls[2]![0]).toMatchObject({ snapshot_id: "snap_env" });

    client.create_sandbox.mockRejectedValueOnce(new ApiError("not_found", 404));
    expect(await adapter.lifecycle.acquire({
      scope,
      plan: plan({ from: { environmentSnapshot: { adapter: "groundbox", ref: "snap_missing" } } }),
      signal: new AbortController().signal,
    })).toBe("gone");

    client.create_sandbox.mockRejectedValueOnce(new ApiError("conflict", 409));
    await expect(adapter.lifecycle.acquire({
      scope,
      plan: plan({ from: { environmentSnapshot: { adapter: "groundbox", ref: "snap_conflict" } } }),
      signal: new AbortController().signal,
    })).rejects.toThrow("Groundbox restore failed");

    await expect(adapter.lifecycle.acquire({
      scope,
      plan: plan({ from: { environmentSnapshot: { adapter: "e2b", ref: "snap_other" } } }),
      signal: new AbortController().signal,
    })).rejects.toThrow("environment snapshot of adapter e2b");

    // Without template configured
    const bare = createGroundboxV2Adapter({ connection, client: client as unknown as GroundboxClient });
    await bare.lifecycle.acquire({ scope, plan: plan(), signal: new AbortController().signal });
    expect(client.create_sandbox.mock.calls.at(-1)![0]).not.toHaveProperty("template");
  });

  it("enforces idleMs < leaseMs, handles trial limits, aborts cleanly, and cleans up failed starts", async () => {
    const adapter = createGroundboxV2Adapter({ connection, leaseMs: 120_000, client: client as unknown as GroundboxClient });
    await expect(adapter.lifecycle.acquire({
      scope, plan: plan({ idleMs: 120_000 }), signal: new AbortController().signal,
    })).rejects.toThrow(/must exceed plan idleMs/);

    // Trial lifetime cap retry
    client.create_sandbox.mockRejectedValueOnce(new ApiError("trial_limit", 402, "limit", { limit: "sandbox_lifetime", max_sandbox_minutes: 1 }));
    await adapter.lifecycle.acquire({ scope, plan: plan(), signal: new AbortController().signal });
    expect(client.create_sandbox.mock.calls[1]![0]).toMatchObject({ timeout_minutes: 1 });

    // Non-lifetime create error
    client.create_sandbox.mockRejectedValueOnce(new ApiError("trial_limit", 402, "limit", { limit: "sandbox_size" }));
    await expect(adapter.lifecycle.acquire({ scope, plan: plan(), signal: new AbortController().signal }))
      .rejects.toThrow(/sandbox_size|cannot be this size/);

    // Abort right after create deletes the sandbox
    const abortImmediate = new AbortController();
    client.create_sandbox.mockImplementationOnce(async () => {
      abortImmediate.abort(new Error("aborted-create"));
      return { id: "sbx_abort1", status: "running" };
    });
    await expect(adapter.lifecycle.acquire({ scope, plan: plan(), signal: abortImmediate.signal }))
      .rejects.toThrow("aborted-create");
    expect(client.delete_sandbox).toHaveBeenCalledWith("sbx_abort1");

    // Abort after prepareWorkspace deletes the sandbox
    const abortLate = new AbortController();
    client.run_command
      .mockResolvedValueOnce({ exit_code: 0, stdout: "/home/runner\n", stderr: "" })
      .mockResolvedValueOnce({ exit_code: 0, stdout: "", stderr: "" })
      .mockImplementationOnce(async () => {
        abortLate.abort(new Error("aborted-late"));
        return { exit_code: 0, stdout: "", stderr: "" };
      });
    await expect(adapter.lifecycle.acquire({ scope, plan: plan(), signal: abortLate.signal }))
      .rejects.toThrow("aborted-late");
    expect(client.delete_sandbox).toHaveBeenCalledWith("sbx_1");

    // Failed start status & mkdir failure clean up
    client.create_sandbox.mockResolvedValueOnce({ id: "sbx_fail", status: "queued" });
    client.wait_for_sandbox.mockResolvedValueOnce({ id: "sbx_fail", status: "failed" });
    await expect(adapter.lifecycle.acquire({ scope, plan: plan(), signal: new AbortController().signal }))
      .rejects.toThrow("Groundbox sandbox did not start (failed)");
    expect(client.delete_sandbox).toHaveBeenCalledWith("sbx_fail");

    client.run_command
      .mockResolvedValueOnce({ exit_code: 0, stdout: "/home/runner\n", stderr: "" })
      .mockResolvedValueOnce({ exit_code: 0, stdout: "", stderr: "" })
      .mockResolvedValueOnce({ exit_code: 1, stdout: "", stderr: "no perms" });
    client.delete_sandbox.mockRejectedValueOnce(new Error("cleanup fail"));
    await expect(adapter.lifecycle.acquire({ scope, plan: plan(), signal: new AbortController().signal }))
      .rejects.toThrow("Groundbox could not prepare platform directories");

    // Failed SDK load resets cached client promise so retries work
    setGroundboxSdkLoaderForTesting(async () => { throw new Error("missing"); });
    const lazy = createGroundboxV2Adapter({ connection });
    await expect(lazy.lifecycle.release({ scope, handle: { provider: "groundbox", runtimeId: "x" } }))
      .rejects.toThrow(/requires '@groundbox\/sdk'/);
    setGroundboxSdkLoaderForTesting(async () => ({
      Groundbox: class { constructor() { return client as unknown as GroundboxClient; } } as never,
    }));
    await expect(lazy.lifecycle.release({ scope, handle: { provider: "groundbox", runtimeId: "x" } }))
      .resolves.toBeUndefined();
  });

  it("supports attach, keepAlive, pause, checkpoint, resume, release, discard, and environment snapshots", async () => {
    const adapter = createGroundboxV2Adapter({ connection, client: client as unknown as GroundboxClient });
    const signal = new AbortController().signal;

    // attach
    const attached = await adapter.lifecycle.attach({ scope, handle: { provider: "groundbox", runtimeId: "sbx_1" }, signal });
    expect(attached).not.toBe("gone");
    if (attached === "gone") throw new Error("unexpected gone");
    await expect(adapter.lifecycle.attach({ scope, handle: { provider: "e2b", runtimeId: "x" }, signal }))
      .rejects.toThrow("received a e2b reference");

    client.get_sandbox.mockRejectedValueOnce(new ApiError("not_found", 404));
    expect(await adapter.lifecycle.attach({ scope, handle: { provider: "groundbox", runtimeId: "sbx_missing" }, signal })).toBe("gone");
    client.get_sandbox.mockResolvedValueOnce({ id: "sbx_stopped", status: "stopped" });
    expect(await adapter.lifecycle.attach({ scope, handle: { provider: "groundbox", runtimeId: "sbx_stopped" }, signal })).toBe("gone");
    client.get_sandbox.mockRejectedValueOnce(new ApiError("internal", 500));
    await expect(adapter.lifecycle.attach({ scope, handle: { provider: "groundbox", runtimeId: "sbx_err" }, signal }))
      .rejects.toThrow("Groundbox attach failed");
    client.run_command.mockRejectedValueOnce(new ApiError("conflict", 409));
    await expect(adapter.lifecycle.attach({ scope, handle: { provider: "groundbox", runtimeId: "sbx_wake_err" }, signal }))
      .rejects.toThrow("Groundbox attach failed");

    // keepAlive
    expect(await adapter.lifecycle.keepAlive({ runtime: attached.runtime, handle: attached.handle })).toBe("alive");
    expect(await adapter.lifecycle.keepAlive({ runtime: attached.runtime, handle: attached.handle, ttlMs: 120_000 })).toBe("alive");
    client.update_sandbox.mockRejectedValueOnce(new ApiError("not_found", 404));
    expect(await adapter.lifecycle.keepAlive({ runtime: attached.runtime, handle: attached.handle })).toBe("gone");
    client.update_sandbox.mockRejectedValueOnce(new ApiError("conflict", 409));
    await expect(adapter.lifecycle.keepAlive({ runtime: attached.runtime, handle: attached.handle }))
      .rejects.toThrow("Groundbox renew failed");

    // pause + resume(self)
    const paused = await adapter.lifecycle.pause({ scope, runtime: attached.runtime, handle: attached.handle, signal });
    expect(paused).toEqual({ provider: "groundbox", ref: "sbx_1", kind: "self" });
    const resumedSelf = await adapter.lifecycle.resume({ scope, ref: paused, plan: plan(), signal });
    expect(resumedSelf).not.toBe("gone");
    client.pause_sandbox.mockRejectedValueOnce(new ApiError("not_found", 404));
    await expect(adapter.lifecycle.pause({ scope, runtime: attached.runtime, handle: attached.handle, signal }))
      .rejects.toBeInstanceOf(SandboxGoneError);

    // checkpoint + resume(snapshot) + discard
    const cp = await adapter.lifecycle.checkpoint({ scope, runtime: attached.runtime, handle: attached.handle, signal });
    expect(cp).toEqual({ provider: "groundbox", ref: "snap_1", kind: "snapshot", metadata: { source: "sbx_1" } });
    const resumedSnap = await adapter.lifecycle.resume({ scope, ref: cp, plan: plan(), signal });
    expect(resumedSnap).not.toBe("gone");
    client.keep_snapshot.mockRejectedValueOnce(new ApiError("not_found", 404));
    await expect(adapter.lifecycle.checkpoint({ scope, runtime: attached.runtime, handle: attached.handle, signal }))
      .rejects.toBeInstanceOf(SandboxGoneError);

    await adapter.lifecycle.discard({ scope, ref: paused });
    expect(client.delete_snapshot).not.toHaveBeenCalled();
    await adapter.lifecycle.discard({ scope, ref: cp });
    expect(client.delete_snapshot).toHaveBeenCalledWith("snap_1");
    client.delete_snapshot.mockRejectedValueOnce(new ApiError("not_found", 404));
    await adapter.lifecycle.discard({ scope, ref: cp });
    client.delete_snapshot.mockRejectedValueOnce(new ApiError("conflict", 409));
    await expect(adapter.lifecycle.discard({ scope, ref: cp })).rejects.toThrow("Groundbox discard failed");

    // snapshotEnvironment / deleteEnvironmentSnapshot
    const envSnap = await adapter.lifecycle.snapshotEnvironment!({ runtime: attached.runtime, handle: attached.handle, signal });
    expect(envSnap).toEqual({ adapter: "groundbox", ref: "snap_1" });
    client.keep_snapshot.mockRejectedValueOnce(new ApiError("conflict", 409));
    await expect(adapter.lifecycle.snapshotEnvironment!({ runtime: attached.runtime, handle: attached.handle, signal }))
      .rejects.toThrow("Groundbox snapshotEnvironment failed");

    await adapter.lifecycle.deleteEnvironmentSnapshot!({ ref: envSnap });
    client.delete_snapshot.mockRejectedValueOnce(new ApiError("not_found", 404));
    await adapter.lifecycle.deleteEnvironmentSnapshot!({ ref: envSnap });
    client.delete_snapshot.mockRejectedValueOnce(new ApiError("conflict", 409));
    await expect(adapter.lifecycle.deleteEnvironmentSnapshot!({ ref: envSnap }))
      .rejects.toThrow("Groundbox deleteEnvironmentSnapshot failed");
    await expect(adapter.lifecycle.deleteEnvironmentSnapshot!({ ref: { adapter: "e2b", ref: "x" } }))
      .rejects.toThrow("environment snapshot of adapter e2b");

    // release (idempotent on 404, throws on other errors)
    await adapter.lifecycle.release({ scope, handle: attached.handle });
    client.delete_sandbox.mockRejectedValueOnce(new ApiError("not_found", 404));
    await adapter.lifecycle.release({ scope, handle: attached.handle });
    client.delete_sandbox.mockRejectedValueOnce(new ApiError("conflict", 409));
    await expect(adapter.lifecycle.release({ scope, handle: attached.handle })).rejects.toThrow("Groundbox release failed");
  });

  it("paginates list, filters metadata strictly, maps rate limits to RetryableSandboxError, and wires vendor primitives", async () => {
    const adapter = createGroundboxV2Adapter({ connection, client: client as unknown as GroundboxClient });
    const signal = new AbortController().signal;

    client.list_sandboxes
      .mockResolvedValueOnce({
        data: [
          { id: "sbx_a", status: "running", metadata: { [GROUNDBOX_MANAGED_LABEL]: "true", [GROUNDBOX_WORKSPACE_LABEL]: "ws_1", [GROUNDBOX_SESSION_LABEL]: "sess_1" }, created_at: "2026-01-01T00:00:00Z" },
          { id: "sbx_wrong", status: "running", metadata: { [GROUNDBOX_MANAGED_LABEL]: "false" } },
          { id: "sbx_missing_sess", status: "running", metadata: { [GROUNDBOX_MANAGED_LABEL]: "true", [GROUNDBOX_WORKSPACE_LABEL]: "ws_1" } },
          { id: "sbx_no_meta", status: "running" },
        ],
        next_cursor: "cur_2",
      })
      .mockResolvedValueOnce({
        data: [
          { id: "sbx_b", status: "paused", metadata: { [GROUNDBOX_MANAGED_LABEL]: "true", [GROUNDBOX_WORKSPACE_LABEL]: "ws_1", [GROUNDBOX_SESSION_LABEL]: "sess_2" } },
        ],
        next_cursor: null,
      });

    const listed = await adapter.lifecycle.list({ labels: { workspaceId: "ws_1" }, signal });
    expect(listed).toHaveLength(2);
    expect(listed[0]).toEqual({
      handle: { provider: "groundbox", runtimeId: "sbx_a" },
      labels: { workspaceId: "ws_1", sessionId: "sess_1" },
      createdAt: "2026-01-01T00:00:00Z",
    });
    expect(listed[1]!.handle.runtimeId).toBe("sbx_b");

    // Filter with sessionId too
    client.list_sandboxes.mockResolvedValueOnce({ data: [], next_cursor: null });
    expect(await adapter.lifecycle.list({ labels: { sessionId: "sess_1" }, signal })).toEqual([]);

    // Rate limit maps to RetryableSandboxError
    vi.useFakeTimers();
    client.list_sandboxes.mockRejectedValue(new ApiError("rate_limited", 429, "slow", { retry_after_s: 3 }));
    const listing = adapter.lifecycle.list({ labels: {}, signal });
    const expectation = expect(listing).rejects.toBeInstanceOf(RetryableSandboxError);
    await vi.advanceTimersByTimeAsync(20_000);
    await expectation;
    vi.useRealTimers();

    // Vendor primitives
    const acquired = await adapter.lifecycle.acquire({ scope, plan: plan(), signal });
    if (acquired === "gone") throw new Error("unexpected gone");
    const runtime = acquired.runtime;
    expect(adapter.vendor.sandboxIdentity!(runtime)).toBe("sbx_1");
    expect(adapter.vendor.asSandboxPort!(runtime)).toBe(runtime);

    await adapter.vendor.setEnv(runtime, { FOO: "bar" });
    client.run_command.mockResolvedValueOnce({ exit_code: 0, stdout: "bar", stderr: "" });
    expect(await adapter.vendor.exec(runtime, "echo $FOO")).toEqual({ exitCode: 0, stdout: "bar", stderr: "" });

    await adapter.vendor.writeFile(runtime, "/workspace/a.txt", new TextEncoder().encode("abc"));
    expect(await adapter.vendor.readFile(runtime, "/workspace/a.txt")).toEqual(new TextEncoder().encode("hello"));

    client.read_file.mockRejectedValueOnce(new ApiError("not_found", 404, "No such file: /missing"));
    expect(await adapter.vendor.readFile(runtime, "/missing")).toBeNull();
    client.read_file.mockRejectedValueOnce(new ApiError("not_found", 404, "No such sandbox"));
    await expect(adapter.vendor.readFile(runtime, "/missing")).rejects.toBeInstanceOf(SandboxGoneError);

    await adapter.vendor.applyFirewall!(runtime, { mode: "open", allowHosts: [], allowCidrs: [], denyAlways: [], includesGateway: false });
    expect(client.set_egress).toHaveBeenLastCalledWith("sbx_1", { allow_hosts: null });
    await adapter.vendor.applyFirewall!(runtime, { mode: "allowlist", allowHosts: ["api.github.com"], allowCidrs: [], denyAlways: [], includesGateway: true });
    expect(client.set_egress).toHaveBeenLastCalledWith("sbx_1", { allow_hosts: ["api.github.com"] });
    client.set_egress.mockRejectedValueOnce(new ApiError("not_found", 404));
    await expect(adapter.vendor.applyFirewall!(runtime, { mode: "open", allowHosts: [], allowCidrs: [], denyAlways: [], includesGateway: false }))
      .rejects.toBeInstanceOf(SandboxGoneError);

    // Direct error passthrough for already-classified RetryableSandboxError
    client.delete_sandbox.mockRejectedValueOnce(new RetryableSandboxError("retry", 500));
    await expect(adapter.lifecycle.release({ scope, handle: acquired.handle })).rejects.toBeInstanceOf(RetryableSandboxError);
  });
});
