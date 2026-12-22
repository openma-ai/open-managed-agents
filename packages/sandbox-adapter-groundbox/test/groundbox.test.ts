import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SandboxGoneError, supportsSessionOutputMount } from "@open-managed-agents/sandbox";

import {
  GroundboxSandbox,
  groundboxError,
  optionsFromEnvironment,
  setGroundboxSdkLoaderForTesting,
  type GroundboxClient,
} from "../src/groundbox";
import { createGroundboxV2Adapter, GROUNDBOX_DEFAULT_IMAGE } from "../src/v2";

// Errors shaped like `@groundbox/sdk`'s GroundboxError: code, status, details.
class ApiError extends Error {
  constructor(readonly code: string, readonly status: number, message = code, readonly details?: Record<string, unknown>) {
    super(message);
  }
}

const KEY = "gbx_test_key";
const ENV = { GROUNDBOX_API_KEY: KEY };
const CTX = { sessionId: "sess_1", workdir: "/workspace" };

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
    read_file: vi.fn(async () => new TextEncoder().encode("content")),
    write_file: vi.fn(async () => ({})),
    keep_snapshot: vi.fn(async () => ({ id: "snap_1" })),
    delete_snapshot: vi.fn(async () => ({})),
  };
}

let client: Fake;
let constructed: Array<Record<string, unknown>>;

beforeEach(() => {
  client = fakeClient();
  constructed = [];
  setGroundboxSdkLoaderForTesting(async () => ({
    Groundbox: class {
      constructor(options: Record<string, unknown>) {
        constructed.push(options);
        return client as unknown as GroundboxClient;
      }
    } as never,
  }));
});

afterEach(() => {
  setGroundboxSdkLoaderForTesting(undefined);
  vi.useRealTimers();
});

const SCOPE = { workspaceId: "ws_1", environmentId: "env_1", sessionId: "sess_1", workId: "work_1" };
const SIGNAL = new AbortController().signal;

function planFor(image = GROUNDBOX_DEFAULT_IMAGE) {
  return {
    from: { image },
    egress: null,
    stores: [],
    outputs: { bindingId: "outputs:sess_1", mountPath: "/mnt/session/outputs" as const },
    idleMs: 60_000,
    labels: { workspaceId: SCOPE.workspaceId, sessionId: SCOPE.sessionId },
  };
}

function adapterFor(env: Record<string, string> = ENV) {
  return createGroundboxV2Adapter({ connection: optionsFromEnvironment(env) });
}

async function created(env: Record<string, string> = ENV, image = GROUNDBOX_DEFAULT_IMAGE) {
  const res = await adapterFor(env).lifecycle.acquire({ scope: SCOPE, plan: planFor(image), signal: SIGNAL });
  if (res === "gone") throw new Error("unexpected gone");
  return res.runtime;
}

describe("options", () => {
  it("requires an API key and points to the sign-in", () => {
    expect(() => optionsFromEnvironment({})).toThrow(/GROUNDBOX_API_KEY \(run pnpm setup:groundbox to sign in, or create one at https:\/\/app\.groundbox\.dev\/keys\)/);
    expect(() => optionsFromEnvironment({ GROUNDBOX_API_KEY: "  " })).toThrow(/GROUNDBOX_API_KEY/);
  });

  it("reads sizes, lifetime and endpoint, and rejects bad numbers", () => {
    expect(optionsFromEnvironment({
      ...ENV, GROUNDBOX_API_URL: "https://api.example.test/v1", GROUNDBOX_CPUS: "4", GROUNDBOX_MEMORY_GB: "8",
      GROUNDBOX_TIMEOUT_MINUTES: "12.5", GROUNDBOX_READY_TIMEOUT_SECONDS: "60",
    })).toMatchObject({ apiUrl: "https://api.example.test/v1", cpus: 4, memoryGb: 8, timeoutMinutes: 13, readyTimeoutSeconds: 60 });
    expect(optionsFromEnvironment({ ...ENV, GROUNDBOX_CPUS: "" })).toMatchObject({ cpus: undefined, timeoutMinutes: 30, readyTimeoutSeconds: 600 });
    expect(() => optionsFromEnvironment({ ...ENV, GROUNDBOX_CPUS: "-1" })).toThrow(/GROUNDBOX_CPUS must be a positive number/);
    expect(() => optionsFromEnvironment({ ...ENV, GROUNDBOX_MEMORY_GB: "lots" })).toThrow(/GROUNDBOX_MEMORY_GB/);
  });

  it("prefers an Environment image, then a template, then SANDBOX_IMAGE", () => {
    const env = { ...ENV, GROUNDBOX_TEMPLATE: "py", SANDBOX_IMAGE: "node:22-slim" };
    expect(optionsFromEnvironment(env, { image: { alias: "a", reference: "python:3.12" } }))
      .toMatchObject({ image: "python:3.12", template: undefined });
    expect(optionsFromEnvironment(env)).toMatchObject({ image: undefined, template: "py" });
    expect(optionsFromEnvironment({ ...ENV, SANDBOX_IMAGE: "node:22-slim" })).toMatchObject({ image: "node:22-slim", template: undefined });
  });
});

describe("errors", () => {
  it("turns refusals into what an operator can do, without the API's message", () => {
    expect(groundboxError("create", new Error("boom")).message).toBe("Groundbox create failed");
    expect(groundboxError("create", "not an error").message).toBe("Groundbox create failed");
    expect(groundboxError("create", new ApiError("trial_credit_exhausted", 402, "secret echo")).message).toMatch(/free credit is used up/);
    expect(groundboxError("create", new ApiError("trial_limit", 402, "x", { limit: "sandbox_size" })).message).toMatch(/GROUNDBOX_CPUS/);
    expect(groundboxError("create", new ApiError("trial_limit", 402, "x", { limit: "sandbox_lifetime", max_sandbox_minutes: 60 })).message).toMatch(/at most 60 minutes/);
    expect(groundboxError("create", new ApiError("trial_limit", 402, "x", { limit: "sandbox_lifetime" })).message).toMatch(/a limited number of minutes/);
    expect(groundboxError("create", new ApiError("trial_limit", 402, "x", { limit: "live_sandboxes" })).message).toMatch(/\(live_sandboxes\)/);
    expect(groundboxError("create", new ApiError("trial_limit", 402)).message).toMatch(/\(unknown\)/);
    expect(groundboxError("exec", new ApiError("unauthorized", 401)).message).toMatch(/rejected GROUNDBOX_API_KEY \(HTTP 401\); run pnpm setup:groundbox or create a new key/);
    expect(groundboxError("exec", new ApiError("forbidden", 403)).message).toMatch(/HTTP 403/);
    const generic = groundboxError("exec", new ApiError("conflict", 409, "Bearer gbx_secret in request"));
    expect(generic.message).toBe("Groundbox exec failed (HTTP 409 conflict)");
    expect(generic.message).not.toContain("gbx_");
  });
});

describe("allocation", () => {
  it("creates a root sandbox that pauses on timeout, probes its working directory and prepares it", async () => {
    const sandbox = await created({ ...ENV, GROUNDBOX_API_URL: "https://api.example.test/v1", GROUNDBOX_CPUS: "4", GROUNDBOX_MEMORY_GB: "8" });
    expect(constructed).toEqual([{ apiKey: KEY, baseUrl: "https://api.example.test/v1", userAgent: "open-managed-agents" }]);
    expect(client.create_sandbox).toHaveBeenCalledWith({
      metadata: {
        "oma-managed": "true",
        "oma-workspace-id": "ws_1",
        "oma-session-id": "sess_1",
      },
      timeout_minutes: 30,
      on_timeout: "pause",
      wake_on_request: true,
      cpus: 4,
      memory_gb: 8,
      user: "root",
    }, { idempotencyKey: expect.any(String) });
    expect(client.run_command).toHaveBeenCalledWith("sbx_1", ["mkdir", "-p", "/home/runner", "/oma"], { timeout_s: 30 });
    expect(await sandbox.resolveWorkspaceRoot()).toBe("/home/runner");
    expect(sandbox.runtimeHandle()).toEqual({ provider: "groundbox", runtimeId: "sbx_1" });
    expect(sandbox.runtimeCapabilities()).toEqual({ lease: true, suspend: ["filesystem", "memory"], checkpoint: ["filesystem", "memory"] });
  });

  it("starts from a template or an image and waits for a queued image", async () => {
    await created({ ...ENV, GROUNDBOX_TEMPLATE: "python-ml" });
    expect(client.create_sandbox.mock.calls[0]![0]).toMatchObject({
      metadata: { "oma-managed": "true", "oma-workspace-id": "ws_1", "oma-session-id": "sess_1" },
      user: "root",
      template: "python-ml",
    });
    client.create_sandbox.mockResolvedValueOnce({ id: "sbx_2", status: "queued" });
    const sandbox = await created(ENV, "python:3.12-slim");
    const spec = client.create_sandbox.mock.calls[1]![0];
    expect(spec).toMatchObject({ image: "python:3.12-slim" });
    expect(spec).not.toHaveProperty("user");
    expect(client.wait_for_sandbox).toHaveBeenCalledWith("sbx_2", { timeout_s: 600 });
    expect(sandbox.id).toBe("sbx_2");
  });

  it("deletes a sandbox that never starts, and keeps the reason", async () => {
    client.create_sandbox.mockResolvedValueOnce({ id: "sbx_bad", status: "queued" });
    client.wait_for_sandbox.mockResolvedValueOnce({ id: "sbx_bad", status: "failed", error: "image not found" });
    await expect(created()).rejects.toThrow("Groundbox sandbox did not start (failed)");
    expect(client.delete_sandbox).toHaveBeenCalledWith("sbx_bad");
    client.create_sandbox.mockResolvedValueOnce({ id: "sbx_bad", status: "failed" });
    client.wait_for_sandbox.mockResolvedValueOnce({ id: "sbx_bad", status: "failed" });
    await expect(created()).rejects.toThrow("Groundbox sandbox did not start (failed)");
  });

  it("deletes the sandbox when the workspace cannot be prepared", async () => {
    client.run_command.mockResolvedValueOnce({ exit_code: 1, stdout: "", stderr: "" });
    await expect(created()).rejects.toThrow(/could not resolve the sandbox working directory/);
    client.run_command
      .mockResolvedValueOnce({ exit_code: 0, stdout: "/srv\n", stderr: "" })
      .mockResolvedValueOnce({ exit_code: 1, stdout: "", stderr: "" });
    await expect(created()).rejects.toThrow(/could not prepare the sandbox workspace/);
    client.run_command.mockResolvedValueOnce({ exit_code: 0, stdout: "relative\n", stderr: "" });
    await expect(created()).rejects.toThrow(/Sandbox reported an invalid working directory/);
    client.run_command.mockRejectedValueOnce(new ApiError("conflict", 409));
    await expect(created()).rejects.toThrow("Groundbox create failed (HTTP 409 conflict)");
    client.delete_sandbox.mockRejectedValueOnce(new Error("cleanup failed"));
    client.run_command.mockRejectedValueOnce(new ApiError("conflict", 409));
    await expect(created()).rejects.toThrow("Groundbox create failed (HTTP 409 conflict)");
    expect(client.delete_sandbox).toHaveBeenCalledTimes(5);
  });

  it("retries a free-trial create for as long as the trial allows", async () => {
    client.create_sandbox.mockRejectedValueOnce(new ApiError("trial_limit", 402, "x", { limit: "sandbox_lifetime", max_sandbox_minutes: 20 }));
    await created();
    expect(client.create_sandbox.mock.calls[1]![0]).toMatchObject({ timeout_minutes: 20 });
    client.create_sandbox.mockRejectedValueOnce(new ApiError("trial_limit", 402, "x", { limit: "sandbox_lifetime", max_sandbox_minutes: 600 }));
    await created();
    expect(client.create_sandbox.mock.calls[3]![0]).toMatchObject({ timeout_minutes: 30 });
  });

  it("explains refused creates", async () => {
    client.create_sandbox.mockRejectedValueOnce(new ApiError("trial_limit", 402, "x", { limit: "sandbox_size" }));
    await expect(created()).rejects.toThrow(/cannot be this size/);
    client.create_sandbox.mockRejectedValueOnce(new ApiError("trial_limit", 402, "x", { limit: "sandbox_lifetime", max_sandbox_minutes: "soon" }));
    await expect(created()).rejects.toThrow(/at most a limited number of minutes/);
    client.create_sandbox.mockRejectedValueOnce(new ApiError("trial_credit_exhausted", 402));
    await expect(created()).rejects.toThrow(/free credit is used up/);
  });

  it("retries rate limits with the API's Retry-After and the same idempotency key", async () => {
    vi.useFakeTimers();
    client.create_sandbox
      .mockRejectedValueOnce(new ApiError("rate_limited", 429, "slow down", { retry_after_s: 2 }))
      .mockRejectedValueOnce(new ApiError("unavailable", 503));
    const pending = created();
    await vi.advanceTimersByTimeAsync(3_000);
    await pending;
    const keys = client.create_sandbox.mock.calls.map((call) => (call[1] as { idempotencyKey: string }).idempotencyKey);
    expect(new Set(keys).size).toBe(1);
    expect(client.create_sandbox).toHaveBeenCalledTimes(3);
  });

  it("gives up after repeated rate limits", async () => {
    vi.useFakeTimers();
    client.create_sandbox.mockRejectedValue(new ApiError("rate_limited", 429, "x", { retry_after_s: 120 }));
    const pending = created();
    const settled = expect(pending).rejects.toThrow("Groundbox create failed (HTTP 429 rate_limited)");
    await vi.advanceTimersByTimeAsync(100_000);
    await settled;
    expect(client.create_sandbox).toHaveBeenCalledTimes(4);
  });

  it("loads the real SDK by default", async () => {
    setGroundboxSdkLoaderForTesting(undefined);
    // Nothing listens on port 1, so the real client fails with a network error.
    const ref = { provider: "groundbox", ref: "snap_1", kind: "snapshot" as const };
    await expect(adapterFor({ ...ENV, GROUNDBOX_API_URL: "http://127.0.0.1:1/v1" }).lifecycle.discard({ scope: SCOPE, ref }))
      .rejects.toThrow(/^Groundbox discard failed \(HTTP 0 network\)$/);
  });

  it("fails clearly without the SDK", async () => {
    setGroundboxSdkLoaderForTesting(async () => { throw new Error("Cannot find package"); });
    await expect(created()).rejects.toThrow(/requires '@groundbox\/sdk'/);
  });

  it("restores a portable snapshot into a new sandbox and discards it", async () => {
    const adapter = adapterFor({ ...ENV, SANDBOX_IMAGE: "ignored:1" });
    const ref = { provider: "groundbox", ref: "snap_1", kind: "snapshot" as const };
    await adapter.lifecycle.resume({ scope: SCOPE, ref, plan: planFor("ignored:1"), signal: SIGNAL });
    const spec = client.create_sandbox.mock.calls[0]![0];
    expect(spec).toMatchObject({ snapshot_id: "snap_1" });
    expect(spec).not.toHaveProperty("user");
    expect(spec).not.toHaveProperty("image");
    client.create_sandbox.mockRejectedValueOnce(new ApiError("not_found", 404));
    await expect(adapter.lifecycle.resume({ scope: SCOPE, ref, plan: planFor(), signal: SIGNAL })).resolves.toBe("gone");
    await expect(adapter.lifecycle.resume({ scope: SCOPE, ref: { ...ref, provider: "e2b" }, plan: planFor(), signal: SIGNAL })).rejects.toThrow(/received a e2b reference/);

    await adapter.lifecycle.discard({ scope: SCOPE, ref });
    expect(client.delete_snapshot).toHaveBeenCalledWith("snap_1");
    client.delete_snapshot.mockRejectedValueOnce(new ApiError("not_found", 404));
    await adapter.lifecycle.discard({ scope: SCOPE, ref });
    client.delete_snapshot.mockRejectedValueOnce(new ApiError("conflict", 409));
    await expect(adapter.lifecycle.discard({ scope: SCOPE, ref })).rejects.toThrow("Groundbox discard failed (HTTP 409 conflict)");
    await adapter.lifecycle.discard({ scope: SCOPE, ref: { ...ref, kind: "self" } });
    await expect(adapter.lifecycle.discard({ scope: SCOPE, ref: { ...ref, provider: "e2b" } })).rejects.toThrow(/received a e2b reference/);
    expect(client.delete_snapshot).toHaveBeenCalledTimes(3);
  });
});

describe("re-attach by handle", () => {
  const handle = { provider: "groundbox", runtimeId: "sbx_9" };

  it("attaches to a running sandbox and renews its lifetime", async () => {
    const attached = await adapterFor().lifecycle.attach({ scope: SCOPE, handle, signal: SIGNAL });
    if (attached === "gone") throw new Error("unexpected gone");
    expect(attached.runtime.id).toBe("sbx_9");
    expect(client.update_sandbox).toHaveBeenCalledWith("sbx_9", { timeout_minutes: 30 });
    expect(client.resume_sandbox).not.toHaveBeenCalled();
  });

  it("resumes a paused sandbox, waits for one still resuming, and boots a shut-down one", async () => {
    const adapter = adapterFor();
    client.get_sandbox.mockResolvedValueOnce({ id: "sbx_9", status: "paused" });
    client.resume_sandbox.mockResolvedValueOnce({ id: "sbx_9", status: "resuming" });
    await adapter.lifecycle.attach({ scope: SCOPE, handle, signal: SIGNAL });
    expect(client.wait_for_sandbox).toHaveBeenCalledWith("sbx_9", { timeout_s: 600 });

    // wait_for_sandbox returns at once for pausing/shutting_down (it only
    // waits through queued/starting/resuming), so the adapter polls.
    vi.useFakeTimers();
    client.get_sandbox
      .mockResolvedValueOnce({ id: "sbx_9", status: "pausing" })
      .mockResolvedValueOnce({ id: "sbx_9", status: "pausing" })
      .mockResolvedValueOnce({ id: "sbx_9", status: "paused" });
    const pausing = adapter.lifecycle.attach({ scope: SCOPE, handle, signal: SIGNAL });
    await vi.advanceTimersByTimeAsync(2_000);
    await pausing;
    expect(client.resume_sandbox).toHaveBeenCalledTimes(2);

    client.get_sandbox
      .mockResolvedValueOnce({ id: "sbx_9", status: "shutting_down" })
      .mockResolvedValueOnce({ id: "sbx_9", status: "shut_down" });
    const shutting = adapter.lifecycle.attach({ scope: SCOPE, handle, signal: SIGNAL });
    await vi.advanceTimersByTimeAsync(1_000);
    await shutting;
    expect(client.start_sandbox).toHaveBeenCalledWith("sbx_9");
  });

  it("reports a gone sandbox as gone", async () => {
    const adapter = adapterFor();
    for (const status of ["stopped", "failed", "stopping"]) {
      client.get_sandbox.mockResolvedValueOnce({ id: "sbx_9", status });
      await expect(adapter.lifecycle.attach({ scope: SCOPE, handle, signal: SIGNAL })).resolves.toBe("gone");
    }
    client.get_sandbox.mockRejectedValueOnce(new ApiError("not_found", 404));
    await expect(adapter.lifecycle.attach({ scope: SCOPE, handle, signal: SIGNAL })).resolves.toBe("gone");
  });

  it("explains failures to wake it", async () => {
    const adapter = adapterFor();
    client.get_sandbox.mockResolvedValueOnce({ id: "sbx_9", status: "paused" });
    client.resume_sandbox.mockResolvedValueOnce({ id: "sbx_9", status: "resuming" });
    client.wait_for_sandbox.mockResolvedValueOnce({ id: "sbx_9", status: "failed" });
    await expect(adapter.lifecycle.attach({ scope: SCOPE, handle, signal: SIGNAL })).rejects.toThrow("Groundbox sandbox sbx_9 did not start (failed)");
    vi.useFakeTimers();
    client.get_sandbox.mockResolvedValue({ id: "sbx_9", status: "pausing" });
    client.wait_for_sandbox.mockResolvedValueOnce({ id: "sbx_9", status: "pausing" });
    const stuck = expect(adapter.lifecycle.attach({ scope: SCOPE, handle, signal: SIGNAL })).rejects.toThrow("Groundbox sandbox sbx_9 did not start (pausing)");
    await vi.advanceTimersByTimeAsync(601_000);
    await stuck;
    client.get_sandbox.mockReset();
    client.get_sandbox.mockImplementation(async (id: string) => ({ id, status: "running" }));
    vi.useRealTimers();
    client.get_sandbox.mockResolvedValueOnce({ id: "sbx_9", status: "paused" });
    client.resume_sandbox.mockRejectedValueOnce(new ApiError("trial_credit_exhausted", 402));
    await expect(adapter.lifecycle.attach({ scope: SCOPE, handle, signal: SIGNAL })).rejects.toThrow(/free credit/);
    await expect(adapter.lifecycle.attach({ scope: SCOPE, handle: { provider: "e2b", runtimeId: "x" }, signal: SIGNAL })).rejects.toThrow(/received a e2b reference/);
  });
});

describe("GroundboxSandbox", () => {
  it("runs commands in the workspace with session env and prefix-scoped secrets", async () => {
    const sandbox = await created();
    await sandbox.setEnvVars({ A: "1" });
    sandbox.registerCommandSecrets("gh ", { GH_TOKEN: "t" });
    client.run_command.mockResolvedValueOnce({ exit_code: 0, stdout: "out", stderr: "err\n" });
    expect(await sandbox.exec("gh pr list", 1_500)).toBe("out\nerr");
    expect(client.run_command).toHaveBeenLastCalledWith("sbx_1", "gh pr list", {
      cwd: "/home/runner", env: { A: "1", GH_TOKEN: "t" }, timeout_s: 2, signal: expect.any(AbortSignal),
    });
    client.run_command.mockResolvedValueOnce({ exit_code: 3, stdout: "line\n", stderr: "" });
    expect(await sandbox.exec("ls")).toBe("line\n[exit 3]");
    expect(client.run_command.mock.calls.at(-1)![2]).toMatchObject({ env: { A: "1" }, timeout_s: 120 });
    client.run_command.mockResolvedValueOnce({ exit_code: 124, stdout: "", stderr: "", timed_out: true });
    expect(await sandbox.exec("sleep 99999", 99_999_999)).toBe("\n[exit 124]\n[timed out after 3600s]");
  });

  it("tells a missing file from a lost sandbox", async () => {
    const sandbox = await created();
    client.read_file.mockRejectedValueOnce(new ApiError("not_found", 404, "No such file or folder: /x"));
    await expect(sandbox.readFile("/x")).rejects.toThrow("No such file in the Groundbox sandbox (read)");
    client.read_file.mockRejectedValueOnce(new ApiError("not_found", 404, "No such sandbox"));
    await expect(sandbox.readFile("/x")).rejects.toBeInstanceOf(SandboxGoneError);
    client.read_file.mockRejectedValueOnce(new ApiError("conflict", 409));
    await expect(sandbox.readFile("/x")).rejects.toThrow("Groundbox read failed (HTTP 409 conflict)");
  });

  it("reads and writes text and bytes, relative to the workspace", async () => {
    const sandbox = await created();
    expect(await sandbox.readFile("notes.txt")).toBe("content");
    expect(client.read_file).toHaveBeenLastCalledWith("sbx_1", "/home/runner/notes.txt");
    expect(await sandbox.readFileBytes("/etc/hosts")).toEqual(new TextEncoder().encode("content"));
    expect(await sandbox.writeFile("a/b.txt", "hé")).toBe("/home/runner/a/b.txt");
    expect(Buffer.from(client.write_file.mock.calls[0]![2] as Uint8Array).toString("utf8")).toBe("hé");
    expect(await sandbox.writeFileBytes("/tmp/x.bin", Uint8Array.of(0, 255))).toBe("/tmp/x.bin");
  });

  it("runs background processes it can read, poll and kill", async () => {
    const sandbox = await created();
    const process = await sandbox.startProcess("npm run dev");
    expect(process).toMatchObject({ id: "ex_1", pid: 42 });
    client.get_command_output
      .mockResolvedValueOnce({ stdout: "a", stderr: "x", seq: 5, more: true })
      .mockResolvedValueOnce({ stdout: "b", stderr: "", seq: 5, more: true });
    expect(await process.getLogs()).toEqual({ stdout: "ab", stderr: "x" });
    expect(client.get_command_output).toHaveBeenLastCalledWith("sbx_1", "ex_1", { seq: 5 });
    expect(await process.getLogs()).toEqual({ stdout: "", stderr: "" });
    expect(await process.getStatus()).toBe("running");
    client.get_command.mockResolvedValueOnce({ id: "ex_1", state: "exited", exit_code: 0 });
    expect(await process.getStatus()).toBe("completed");
    client.get_command.mockResolvedValueOnce({ id: "ex_1", state: "exited", exit_code: 2 });
    expect(await process.getStatus()).toBe("error");
    client.get_command.mockResolvedValueOnce({ id: "ex_1", state: "lost", exit_code: null });
    expect(await process.getStatus()).toBe("killed");
    await process.kill("SIGKILL");
    await process.kill("");
    expect(client.kill_command.mock.calls).toEqual([["sbx_1", "ex_1", "SIGKILL"], ["sbx_1", "ex_1", "SIGTERM"]]);
    client.start_command.mockResolvedValueOnce({ id: "ex_2", state: "running", exit_code: null });
    expect((await sandbox.startProcess("sleep 1")).pid).toBe(0);
  });

  it("maps provider status, renews the lease and pauses and resumes in place", async () => {
    const sandbox = await created();
    const cases: Array<[string, string]> = [
      ["queued", "running"], ["starting", "running"], ["running", "running"], ["resuming", "running"],
      ["pausing", "suspended"], ["paused", "suspended"],
      ["shutting_down", "stopped"], ["shut_down", "stopped"], ["stopping", "stopped"], ["stopped", "stopped"], ["failed", "stopped"],
    ];
    for (const [provider, runtime] of cases) {
      client.get_sandbox.mockResolvedValueOnce({ id: "sbx_1", status: provider });
      expect(await sandbox.status()).toBe(runtime);
    }
    client.get_sandbox.mockRejectedValueOnce(new ApiError("not_found", 404));
    expect(await sandbox.status()).toBe("stopped");
    client.get_sandbox.mockRejectedValueOnce(new ApiError("internal", 500));
    await expect(sandbox.status()).rejects.toThrow("Groundbox status failed (HTTP 500 internal)");

    await sandbox.renewLease({ ttlMs: 90_000 });
    expect(client.update_sandbox).toHaveBeenLastCalledWith("sbx_1", { timeout_minutes: 2 });
    await sandbox.renewLease({ ttlMs: 1 });
    expect(client.update_sandbox).toHaveBeenLastCalledWith("sbx_1", { timeout_minutes: 1 });
    await expect(sandbox.renewLease({ ttlMs: 0 })).rejects.toThrow(/positive integer/);
    await expect(sandbox.renewLease({ ttlMs: 1.5 })).rejects.toThrow(/positive integer/);

    const checkpoint = await sandbox.suspend({ kind: "memory" });
    expect(client.pause_sandbox).toHaveBeenCalledWith("sbx_1", { wake_on_request: true });
    expect(checkpoint).toEqual({ provider: "groundbox", checkpointId: "sbx_1", sourceRuntimeId: "sbx_1", kind: "memory", scope: "runtime" });
    expect((await sandbox.suspend({ kind: "filesystem" })).kind).toBe("filesystem");
    await expect(sandbox.suspend({ kind: "disk" as never })).rejects.toThrow(/Unsupported Groundbox suspend kind/);

    client.get_sandbox.mockResolvedValueOnce({ id: "sbx_1", status: "paused" });
    await sandbox.resume(checkpoint);
    expect(client.resume_sandbox).toHaveBeenCalledWith("sbx_1");
    for (const bad of [{ provider: "e2b" }, { scope: "portable" }, { checkpointId: "other" }, { sourceRuntimeId: "other" }]) {
      await expect(sandbox.resume({ ...checkpoint, ...bad } as never)).rejects.toThrow(/only resume its own/);
    }
    client.get_sandbox.mockResolvedValueOnce({ id: "sbx_1", status: "stopped" });
    await expect(sandbox.resume(checkpoint)).rejects.toBeInstanceOf(SandboxGoneError);
  });

  it("takes portable memory snapshots", async () => {
    const sandbox = await created();
    expect(await sandbox.checkpoint({ kind: "memory", name: "x".repeat(300) })).toEqual({
      provider: "groundbox", checkpointId: "snap_1", sourceRuntimeId: "sbx_1", kind: "memory", scope: "portable",
    });
    expect(client.keep_snapshot).toHaveBeenLastCalledWith({ sandbox_id: "sbx_1", label: "x".repeat(200) });
    await sandbox.checkpoint({ kind: "filesystem" });
    expect(client.keep_snapshot).toHaveBeenLastCalledWith({ sandbox_id: "sbx_1" });
    await expect(sandbox.checkpoint({ kind: "disk" as never })).rejects.toThrow(/Unsupported Groundbox checkpoint kind/);
  });

  it("keeps Session outputs on its disk for the host to collect", async () => {
    const sandbox = await created();
    expect(supportsSessionOutputMount(sandbox)).toBe(true);
    expect(sandbox.sessionOutputMountCapabilities()).toEqual({ durability: "best_effort" });
    await sandbox.mountSessionOutputs({ tenantId: "t", sessionId: "s" });
    expect(client.run_command).toHaveBeenLastCalledWith("sbx_1", ["mkdir", "-p", "/mnt/session/outputs"], { timeout_s: 30 });
    client.run_command.mockResolvedValueOnce({ exit_code: 1, stdout: "", stderr: "" });
    await expect(sandbox.mountSessionOutputs({ tenantId: "t", sessionId: "s" })).rejects.toThrow(
      "Groundbox could not prepare the Session output directory",
    );
  });

  it("destroys once, tolerating a sandbox that is already gone", async () => {
    const sandbox = await created();
    await sandbox.destroy();
    await sandbox.destroy();
    expect(client.delete_sandbox).toHaveBeenCalledTimes(1);
    expect(await sandbox.status()).toBe("stopped");
    await expect(sandbox.exec("true")).rejects.toThrow(/has been destroyed/);
    await expect(sandbox.spawnDuplexProcess({ command: "true" })).rejects.toThrow(/has been destroyed/);
    await expect(sandbox.startManagedProcess({ command: "/bin/true", env: {} })).rejects.toThrow(/has been destroyed/);

    const gone = await created();
    client.delete_sandbox.mockRejectedValueOnce(new ApiError("not_found", 404));
    await gone.destroy();
    const stuck = await created();
    client.delete_sandbox.mockRejectedValueOnce(new ApiError("conflict", 409));
    await expect(stuck.destroy()).rejects.toThrow("Groundbox delete failed (HTTP 409 conflict)");
  });
});

describe("live stdio", () => {
  function fakeStream() {
    let finish!: (value: { exit_code: number; duration_ms: number; timed_out: boolean }) => void;
    let fail!: (error: unknown) => void;
    const done = new Promise<{ exit_code: number; duration_ms: number; timed_out: boolean }>((resolve, reject) => { finish = resolve; fail = reject; });
    const stream = { write: vi.fn(), end: vi.fn(), kill: vi.fn(), done };
    return { stream, finish, fail };
  }

  it("bridges stdin, stdout and stderr as bytes and reports the exit code", async () => {
    const sandbox = await created();
    await sandbox.setEnvVars({ A: "1" });
    const { stream, finish } = fakeStream();
    let handlers!: { onStdout(text: string): void; onStderr(text: string): void };
    client.stream_command.mockImplementationOnce((_id, _cmd, _options, h) => { handlers = h; return stream; });
    const child = await sandbox.spawnDuplexProcess({ command: "node", args: ["agent.js"], env: { B: "2", C: undefined } });
    expect(client.stream_command).toHaveBeenCalledWith("sbx_1", ["node", "agent.js"], {
      stdin: true, resumable: true, encoding: "base64", cwd: "/home/runner",
      env: { A: "1", B: "2" }, timeout_s: 86_400, hangup_s: 300,
    }, expect.any(Object));
    const stdout = new Response(child.stdout).arrayBuffer();
    const stderr = new Response(child.stderr).arrayBuffer();
    const writer = child.stdin.getWriter();
    await writer.write(Uint8Array.of(1, 2));
    await writer.close();
    expect(stream.write).toHaveBeenCalledWith(Uint8Array.of(1, 2));
    expect(stream.end).toHaveBeenCalled();
    handlers.onStdout(Buffer.from([0, 255]).toString("base64"));
    handlers.onStderr(Buffer.from("e").toString("base64"));
    finish({ exit_code: 7, duration_ms: 1, timed_out: false });
    expect(new Uint8Array(await stdout)).toEqual(Uint8Array.of(0, 255));
    expect(Buffer.from(await stderr).toString()).toBe("e");
    expect(await child.exited).toEqual({ code: 7, signal: null });
    await child.kill();
    expect(stream.kill).toHaveBeenCalled();
  });

  it("errors the output streams when the stream fails, and runs in the given folder", async () => {
    const sandbox = await created();
    const { stream, fail } = fakeStream();
    client.stream_command.mockReturnValueOnce(stream);
    const child = await sandbox.spawnDuplexProcess({ command: "acp", cwd: "/srv" });
    expect(client.stream_command.mock.calls[0]![2]).toMatchObject({ cwd: "/srv" });
    const stdout = new Response(child.stdout).arrayBuffer();
    const stderr = new Response(child.stderr).arrayBuffer();
    fail(new ApiError("conflict", 409));
    expect(await child.exited).toEqual({ code: null, signal: "SIGKILL" });
    await expect(stdout).rejects.toThrow("Groundbox stream failed (HTTP 409 conflict)");
    await expect(stderr).rejects.toThrow("Groundbox stream failed");
  });

  it("explains a stream that cannot start and confirms whether the sandbox is gone", async () => {
    const sandbox = await created();
    client.stream_command.mockImplementationOnce(() => { throw new ApiError("conflict", 409); });
    await expect(sandbox.spawnDuplexProcess({ command: "acp" })).rejects.toThrow("Groundbox spawn failed (HTTP 409 conflict)");

    const { stream } = fakeStream();
    client.stream_command.mockReturnValueOnce(stream);
    const child = await sandbox.spawnDuplexProcess({ command: "acp" });
    expect(await child.confirmSandboxGone!()).toBe(false);
    client.get_sandbox.mockResolvedValueOnce({ id: "sbx_1", status: "stopped" });
    expect(await child.confirmSandboxGone!()).toBe(true);
    client.get_sandbox.mockRejectedValueOnce(new ApiError("not_found", 404));
    expect(await child.confirmSandboxGone!()).toBe(true);
    client.get_sandbox.mockRejectedValueOnce(new ApiError("internal", 500));
    await expect(child.confirmSandboxGone!()).rejects.toThrow("Groundbox status failed (HTTP 500 internal)");
  });

  it("launches clean-env managed processes via startManagedProcess and runs execRaw with optional stdin", async () => {
    const sandbox = await created();
    await sandbox.setEnvVars({ SESSION_VAR: "leaked" });
    const { stream, finish } = fakeStream();
    client.stream_command.mockReturnValueOnce(stream);

    const managed = await sandbox.startManagedProcess({
      command: "/usr/local/bin/worker",
      args: ["--once"],
      env: { WORK_ID: "w1" },
    });
    expect(managed.id).toMatch(/^groundbox_/);
    expect(client.stream_command).toHaveBeenCalledWith(
      "sbx_1",
      ["/usr/bin/env", "-i", "--", "WORK_ID=w1", "/usr/local/bin/worker", "--once"],
      expect.objectContaining({ cwd: "/home/runner", stdin: true }),
      expect.any(Object),
    );
    expect(await managed.getStatus()).toBe("running");
    finish({ exit_code: 0, duration_ms: 1, timed_out: false });
    await vi.waitFor(async () => expect(await managed.getStatus()).toBe("completed"));

    client.run_command.mockResolvedValueOnce({ exit_code: 2, stdout: "o", stderr: "e" });
    expect(await sandbox.execRaw("cat", { stdin: "hi's", timeoutMs: 5_000 })).toEqual({ exitCode: 2, stdout: "o", stderr: "e" });
    expect(client.run_command).toHaveBeenLastCalledWith(
      "sbx_1",
      expect.stringContaining("base64 -d | /bin/sh -c 'cat'"),
      expect.objectContaining({ timeout_s: 5 }),
    );
    client.run_command.mockResolvedValueOnce({ exit_code: 0, stdout: "ok", stderr: "" });
    expect(await sandbox.execRaw("echo ok")).toEqual({ exitCode: 0, stdout: "ok", stderr: "" });
  });
});
