import { describe, expect, it, vi } from "vitest";
import { RetryableSandboxError, SandboxGoneError, type SandboxPlan } from "@open-managed-agents/sandbox";
import { BoxdSandbox, optionsFromEnvironment } from "../src/boxd";
import { BOXD_DEFAULT_IMAGE, createBoxdV2Adapter, planLabels } from "../src/v2";
import { fakeBoxd, FakeConflictError, FakeNotFoundError, FakeRateLimitError, type FakeBoxd } from "./fake-sdk";

const scope = { workspaceId: "ws_1", environmentId: "env_1", sessionId: "sess_1", workId: "work_1" };
const signal = () => new AbortController().signal;

function plan(from: SandboxPlan["from"] = { image: BOXD_DEFAULT_IMAGE }): SandboxPlan {
  return {
    from,
    egress: null,
    stores: [],
    outputs: { bindingId: "outputs_sess_1", mountPath: "/mnt/session/outputs" },
    idleMs: 60_000,
    labels: { workspaceId: "ws_1", sessionId: "sess_1" },
  };
}

function adapter(env: Record<string, string> = {}, boxd: FakeBoxd = fakeBoxd()) {
  const load = vi.fn(async () => boxd.sdk);
  const port = createBoxdV2Adapter({
    connection: optionsFromEnvironment({ BOXD_API_KEY: "test-key", BOXD_READY_TIMEOUT_MS: "3000", ...env }),
    load,
  });
  return { boxd, port, load, lifecycle: port.lifecycle, vendor: port.vendor };
}

const calls = (boxd: FakeBoxd, method: string) => boxd.calls.filter((call) => call.method === method);

async function acquired(env: Record<string, string> = {}) {
  const ctx = adapter(env);
  const result = await ctx.lifecycle.acquire({ scope, plan: plan(), signal: signal() });
  if (result === "gone") throw new Error("unexpected gone");
  ctx.boxd.calls.length = 0;
  return { ...ctx, runtime: result.runtime, handle: result.handle };
}

describe("boxd v2 adapter: declarations", () => {
  it("declares changing handles, no lifetime cap, no environment snapshots and no native ports", () => {
    const { port, load } = adapter();
    expect(port.name).toBe("boxd");
    expect(port.lifecycle.handle).toBe("changes");
    expect(port.lifecycle.maxLifetimeMs).toBeNull();
    expect(port.lifecycle.snapshotEnvironment).toBeUndefined();
    expect(port.lifecycle.deleteEnvironmentSnapshot).toBeUndefined();
    expect(port.native).toBeUndefined();
    // Nothing loads or connects until the first call.
    expect(load).not.toHaveBeenCalled();
  });

  it("labels machines with the marker and the Session, trimmed to label shape", () => {
    expect(planLabels({ labels: { workspaceId: "ws/1", sessionId: "sess_1" } })).toEqual({
      "oma-managed": "true", "oma-workspace-id": "ws-1", "oma-session-id": "sess_1",
    });
  });
});

describe("boxd v2 adapter: acquire", () => {
  it("creates one isolated machine from the default image, labelled for the Session, on one shared client", async () => {
    const { boxd, lifecycle, load } = adapter({ BOXD_ORG: "acme", BOXD_REGION: "fra", BOXD_LABELS: "team=agents" });
    const first = await lifecycle.acquire({ scope, plan: plan(), signal: signal() });
    const second = await lifecycle.acquire({ scope, plan: plan({ image: "python-base" }), signal: signal() });
    expect(first).not.toBe("gone");
    expect(second).not.toBe("gone");
    const [a, b] = calls(boxd, "create").map((call) => call.params as Record<string, unknown>);
    expect(a).toEqual({
      name: expect.stringMatching(/^oma-[0-9a-f]{12}$/u),
      org: "acme",
      isolated: true,
      labels: {
        team: "agents", "oma-managed": "true", "oma-workspace-id": "ws_1", "oma-session-id": "sess_1",
        "oma-machine": expect.stringMatching(/^oma-[0-9a-f]{12}$/u),
      },
      config: { autoSuspendTimeout: 0, ssh: false },
    });
    expect(a).not.toHaveProperty("fromSnapshot");
    expect(b).toMatchObject({ fromSnapshot: "python-base" });
    expect(boxd.constructed).toEqual([{ apiKey: "test-key", region: "fra" }]);
    expect(load).toHaveBeenCalledTimes(1);
    if (first === "gone") return;
    expect(first.handle).toEqual({ provider: "boxd", runtimeId: "machine-1", metadata: { name: a!.name } });
    expect(first.runtime).toBeInstanceOf(BoxdSandbox);
    expect(await first.runtime.resolveWorkspaceRoot()).toBe("/workspace");
    // Preparation ran before the sandbox was handed out.
    expect(calls(boxd, "exec")[0]!.params).toMatchObject({ cwd: "/", command: expect.stringContaining("sudo -n mkdir -p") });
  });

  it("returns gone for an environment snapshot, which it never issues", async () => {
    const { boxd, lifecycle } = adapter();
    expect(await lifecycle.acquire({ scope, plan: plan({ environmentSnapshot: { adapter: "boxd", ref: "x" } }), signal: signal() })).toBe("gone");
    expect(boxd.calls).toEqual([]);
  });

  it("honours an aborted signal before creating anything", async () => {
    const { boxd, lifecycle } = adapter();
    const controller = new AbortController();
    controller.abort();
    await expect(lifecycle.acquire({ scope, plan: plan(), signal: controller.signal })).rejects.toThrow();
    expect(boxd.calls).toEqual([]);
  });

  it("deletes the machine it made when the signal aborts while it is being made", async () => {
    const { boxd, lifecycle } = adapter();
    const controller = new AbortController();
    boxd.onReady = () => controller.abort(new Error("session ended"));
    await expect(lifecycle.acquire({ scope, plan: plan(), signal: controller.signal })).rejects.toThrow("session ended");
    expect(calls(boxd, "delete")).toEqual([{ method: "delete", id: "machine-1" }]);
    expect(boxd.machines.size).toBe(0);
    expect(boxd.closed).toBe(0);
  });

  it("creates nothing when the signal aborts while the SDK loads", async () => {
    const boxd = fakeBoxd();
    const controller = new AbortController();
    const port = createBoxdV2Adapter({
      connection: optionsFromEnvironment({ BOXD_API_KEY: "test-key" }),
      load: async () => { controller.abort(new Error("session ended")); return boxd.sdk; },
    });
    await expect(port.lifecycle.acquire({ scope, plan: plan(), signal: controller.signal })).rejects.toThrow("session ended");
    expect(boxd.calls).toEqual([]);
  });

  it("names the machine when the delete after an abort fails", async () => {
    const { boxd, lifecycle } = adapter();
    const controller = new AbortController();
    boxd.onReady = () => controller.abort(new Error("session ended"));
    boxd.failDelete = new Error("service unavailable");
    const error = await lifecycle.acquire({ scope, plan: plan(), signal: controller.signal }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe(
      "boxd acquire was aborted; deleting machine machine-1 failed (boxd delete failed: service unavailable), delete it by hand",
    );
    expect(((error as Error).cause as Error).message).toBe("session ended");
    expect(calls(boxd, "delete")).toEqual([{ method: "delete", id: "machine-1" }]);
  });

  it("deletes the machine but keeps the shared client when preparation fails", async () => {
    const { boxd, lifecycle } = adapter();
    boxd.execResults.push({ stdout: "", stderr: "no sudo", exitCode: 1 });
    await expect(lifecycle.acquire({ scope, plan: plan(), signal: signal() })).rejects.toThrow("could not prepare /workspace");
    expect(calls(boxd, "delete")).toEqual([{ method: "delete", id: "machine-1" }]);
    expect(boxd.closed).toBe(0);
  });

  it("keeps the shared client open when create fails or a size meets a snapshot", async () => {
    const { boxd, lifecycle } = adapter({ BOXD_VCPU: "2" });
    await expect(lifecycle.acquire({ scope, plan: plan({ image: "base" }), signal: signal() })).rejects.toThrow("BOXD_VCPU cannot be combined");
    expect(boxd.closed).toBe(0);
  });

  it("maps a rate limit to a retryable error", async () => {
    const boxd = fakeBoxd();
    boxd.sdk.Boxd = class {
      machines = { create: async () => { throw new FakeRateLimitError("slow down"); } };
      async close() { boxd.closed += 1; }
    } as never;
    const { lifecycle } = adapter({}, boxd);
    const error = await lifecycle.acquire({ scope, plan: plan(), signal: signal() }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(RetryableSandboxError);
    expect((error as RetryableSandboxError).retryAfterMs).toBe(1000);
    expect(boxd.closed).toBe(0);
  });

  it("passes other errors through unchanged", async () => {
    const boxd = fakeBoxd();
    boxd.sdk.Boxd = class {
      machines = { create: async () => { throw new Error("invalid API key"); } };
      async close() { boxd.closed += 1; }
    } as never;
    const { lifecycle } = adapter({}, boxd);
    await expect(lifecycle.acquire({ scope, plan: plan(), signal: signal() })).rejects.toThrow("boxd create failed: invalid API key");
  });

  it("loads the SDK again after a failed load", async () => {
    const boxd = fakeBoxd();
    const load = vi.fn()
      .mockRejectedValueOnce(new Error("boxd provider requires '@boxd-sh/sdk'"))
      .mockResolvedValue(boxd.sdk);
    const port = createBoxdV2Adapter({ connection: optionsFromEnvironment({ BOXD_API_KEY: "k" }), load });
    await expect(port.lifecycle.acquire({ scope, plan: plan(), signal: signal() })).rejects.toThrow("requires '@boxd-sh/sdk'");
    expect(await port.lifecycle.acquire({ scope, plan: plan(), signal: signal() })).not.toBe("gone");
    expect(load).toHaveBeenCalledTimes(2);
  });
});

describe("boxd v2 adapter: attach, keepAlive, pause and resume", () => {
  it("attaches to a running machine without waking it", async () => {
    const { boxd, lifecycle, handle } = await acquired();
    const result = await lifecycle.attach({ scope, handle, signal: signal() });
    expect(result).not.toBe("gone");
    if (result === "gone") return;
    expect(result.handle).toEqual(handle);
    expect(result.runtime.id).toBe("machine-1");
    expect(boxd.calls.map((call) => call.method)).toEqual(["get"]);
  });

  it("pause hibernates in place (kind self) and attach wakes the same machine", async () => {
    const { boxd, lifecycle, runtime, handle } = await acquired();
    const ref = await lifecycle.pause({ scope, runtime, handle, signal: signal() });
    expect(ref).toEqual({ provider: "boxd", ref: "machine-1", kind: "self" });
    // Right after hibernate the machine reads "suspended"; a second pause
    // then, or once it reads "hibernated", does not hibernate again.
    expect(boxd.machines.get("machine-1")!.status).toBe("suspended");
    await lifecycle.pause({ scope, runtime, handle, signal: signal() });
    boxd.machines.get("machine-1")!.status = "hibernated";
    await lifecycle.pause({ scope, runtime, handle, signal: signal() });
    expect(calls(boxd, "hibernate")).toHaveLength(1);
    const woken = await lifecycle.resume({ scope, ref, plan: plan(), signal: signal() });
    expect(woken).not.toBe("gone");
    expect(boxd.machines.get("machine-1")!.status).toBe("running");
    expect(calls(boxd, "wake")).toEqual([{ method: "wake", id: "machine-1" }]);
  });

  it("reports a machine that disappears during pause as gone", async () => {
    const { boxd, lifecycle, runtime, handle } = await acquired();
    boxd.machines.delete("machine-1");
    await expect(lifecycle.pause({ scope, runtime, handle, signal: signal() })).rejects.toBeInstanceOf(SandboxGoneError);
  });

  it("checkpoint declares no snapshots (kind self) and discard is a no-op", async () => {
    const { boxd, lifecycle, runtime, handle } = await acquired();
    const ref = await lifecycle.checkpoint({ scope, runtime, handle, signal: signal() });
    expect(ref).toEqual({ provider: "boxd", ref: "machine-1", kind: "self" });
    await lifecycle.discard({ scope, ref });
    expect(boxd.calls).toEqual([]);
    expect(await lifecycle.resume({ scope, ref: { ...ref, kind: "snapshot" }, plan: plan(), signal: signal() })).toBe("gone");
  });

  it("returns gone for a missing, failed or destroyed machine", async () => {
    const { boxd, lifecycle, runtime, handle } = await acquired();
    boxd.machines.get("machine-1")!.status = "failed";
    expect(await lifecycle.attach({ scope, handle, signal: signal() })).toBe("gone");
    expect(await lifecycle.keepAlive({ runtime, handle })).toBe("gone");
    boxd.machines.delete("machine-1");
    expect(await lifecycle.attach({ scope, handle, signal: signal() })).toBe("gone");
    expect(await lifecycle.keepAlive({ runtime, handle })).toBe("gone");
  });

  it("keepAlive is alive while the machine exists, asleep or not, and ignores ttlMs", async () => {
    const { boxd, lifecycle, runtime, handle } = await acquired();
    expect(await lifecycle.keepAlive({ runtime, handle, ttlMs: 1 })).toBe("alive");
    boxd.machines.get("machine-1")!.status = "hibernated";
    expect(await lifecycle.keepAlive({ runtime, handle })).toBe("alive");
    boxd.failGet = new FakeRateLimitError("slow down");
    await expect(lifecycle.keepAlive({ runtime, handle })).rejects.toBeInstanceOf(RetryableSandboxError);
  });

  it("surfaces lookup and wake failures other than not found", async () => {
    const { boxd, lifecycle, handle } = await acquired();
    boxd.failGet = new Error("unavailable");
    await expect(lifecycle.attach({ scope, handle, signal: signal() })).rejects.toThrow("unavailable");
    boxd.failGet = undefined;
    boxd.machines.get("machine-1")!.status = "hibernated";
    boxd.failWake = new Error("capacity");
    await expect(lifecycle.attach({ scope, handle, signal: signal() })).rejects.toThrow("did not wake: capacity");
    boxd.failWake = new FakeNotFoundError("machine not found");
    expect(await lifecycle.attach({ scope, handle, signal: signal() })).toBe("gone");
  });

  it("refuses another provider's handle or ref", async () => {
    const { lifecycle } = adapter();
    await expect(lifecycle.attach({ scope, handle: { provider: "e2b", runtimeId: "x" }, signal: signal() })).rejects.toThrow("received a e2b reference");
    await expect(lifecycle.resume({ scope, ref: { provider: "e2b", ref: "x", kind: "self" }, plan: plan(), signal: signal() })).rejects.toThrow("e2b");
    await expect(lifecycle.release({ scope, handle: { provider: "e2b", runtimeId: "x" } })).rejects.toThrow("e2b");
    await expect(lifecycle.discard({ scope, ref: { provider: "e2b", ref: "x", kind: "self" } })).rejects.toThrow("e2b");
  });
});

describe("boxd v2 adapter: release and list", () => {
  it("release deletes by the handle's id and is idempotent", async () => {
    const { boxd, lifecycle, handle } = await acquired();
    await lifecycle.release({ scope, handle });
    await lifecycle.release({ scope, handle });
    expect(calls(boxd, "delete")).toEqual([{ method: "delete", id: "machine-1" }, { method: "delete", id: "machine-1" }]);
    expect(boxd.machines.has("machine-1")).toBe(false);
    expect(boxd.closed).toBe(0);
  });

  it("release surfaces other delete failures", async () => {
    const { boxd, lifecycle, handle } = await acquired();
    boxd.failDelete = new Error("unavailable");
    await expect(lifecycle.release({ scope, handle })).rejects.toThrow("unavailable");
  });

  it("lists only this deployment's own sandboxes, never a fork or a restore of one", async () => {
    const { boxd, lifecycle } = await acquired({ BOXD_ORG: "acme", BOXD_LABELS: "deploy=prod" });
    const own = boxd.machines.get("machine-1")!;
    const add = (id: string, name: string, status: string, labels: Record<string, string>, createdAt: Date | null = null) =>
      boxd.machines.set(id, { id, name, status, labels, createdAt });
    const session = (sessionId: string, name: string) => ({
      deploy: "prod", "oma-managed": "true", "oma-workspace-id": "ws_1", "oma-session-id": sessionId, "oma-machine": name,
    });
    add("other-session", "oma-000000000002", "hibernated", session("sess_2", "oma-000000000002"), new Date("2026-12-09T09:00:00Z"));
    add("failed", "oma-000000000003", "failed", session("sess_3", "oma-000000000003"), new Date("2026-12-09T09:00:00Z"));
    add("destroyed", "oma-000000000004", "destroyed", session("sess_4", "oma-000000000004"));
    // A fork of the Session's machine: same labels, new name.
    add("fork", "debug-copy", "running", { ...own.labels });
    // A restore under a prefixed name still carries the source's oma-machine.
    add("restore", "oma-999999999999", "running", { ...own.labels });
    add("other-prefix", "x-000000000005", "running", session("sess_5", "x-000000000005"));
    add("other-deploy", "oma-000000000006", "running", { ...session("sess_6", "oma-000000000006"), deploy: "staging" });
    add("v1-machine", "oma-000000000007", "running", { deploy: "prod", "oma-managed": "true", "oma-session-id": "sess_7", "oma-machine": "oma-000000000007" });
    const before = Date.now();
    const all = await lifecycle.list({ labels: {}, signal: signal() });
    expect(all.map((item) => item.handle.runtimeId)).toEqual(["machine-1", "other-session", "failed"]);
    expect(all[0]).toEqual({
      handle: { provider: "boxd", runtimeId: "machine-1", metadata: { name: own.name } },
      labels: { workspaceId: "ws_1", sessionId: "sess_1" },
      createdAt: "2026-12-09T10:01:00.000Z",
    });
    expect(calls(boxd, "list")[0]!.params).toEqual({ org: "acme", labels: { deploy: "prod", "oma-managed": "true" } });
    // A machine of unknown age counts as new, so it is never reaped on a guess.
    boxd.machines.get("other-session")!.createdAt = null;
    const again = await lifecycle.list({ labels: { workspaceId: "ws_1", sessionId: "sess_2" }, signal: signal() });
    expect(again.map((item) => item.handle.runtimeId)).toEqual(["other-session"]);
    expect(Date.parse(again[0]!.createdAt)).toBeGreaterThanOrEqual(before);
    expect(calls(boxd, "list")[1]!.params).toEqual({
      org: "acme", labels: { deploy: "prod", "oma-managed": "true", "oma-workspace-id": "ws_1", "oma-session-id": "sess_2" },
    });
  });

  it("drops a machine the server returned that does not match every label", async () => {
    const boxd = fakeBoxd();
    const { lifecycle } = adapter({}, boxd);
    boxd.machines.set("loose", { id: "loose", name: "loose", status: "running", labels: { "oma-managed": "true", "oma-workspace-id": "ws_1", "oma-session-id": "sess_9" }, createdAt: null });
    const client = new boxd.sdk.Boxd({ apiKey: "k" });
    client.machines.list = async () => [...boxd.machines.values()];
    expect(await lifecycle.list({ labels: { sessionId: "sess_1" }, signal: signal() })).toEqual([]);
    expect(calls(boxd, "list")).toEqual([]);
  });

  it("surfaces list failures and honours an aborted signal", async () => {
    const { boxd, lifecycle } = adapter();
    boxd.failList = new FakeRateLimitError("slow down");
    await expect(lifecycle.list({ labels: {}, signal: signal() })).rejects.toBeInstanceOf(RetryableSandboxError);
    const controller = new AbortController();
    controller.abort();
    await expect(lifecycle.list({ labels: {}, signal: controller.signal })).rejects.toThrow();
  });
});

describe("boxd v2 adapter: vendor primitives", () => {
  it("exec returns the exit code and separate output, with stdin when given", async () => {
    const { boxd, vendor, runtime } = await acquired();
    boxd.execResults.push({ stdout: "out", stderr: "err", exitCode: 2 });
    expect(await vendor.exec(runtime, "false", { timeoutMs: 5000 })).toEqual({ stdout: "out", stderr: "err", exitCode: 2 });
    expect(calls(boxd, "exec")[0]!.params).toMatchObject({ command: "false", timeout: 5000 });
    await vendor.exec(runtime, "true");
    const piped = vendor.exec(runtime, "cat", { stdin: "abc" });
    await vi.waitFor(() => expect(boxd.streams).toHaveLength(1));
    boxd.streams[0]!.stdout.push(new TextEncoder().encode("abc"));
    boxd.streams[0]!.exit(0);
    expect(await piped).toEqual({ stdout: "abc", stderr: "", exitCode: 0 });
  });

  it("reads and writes bytes, and a missing file is null only while the machine exists", async () => {
    const { boxd, vendor, runtime } = await acquired();
    await vendor.writeFile(runtime, "/workspace/a.bin", Uint8Array.of(1, 2));
    expect(await vendor.readFile(runtime, "/workspace/a.bin")).toEqual(Uint8Array.of(1, 2));
    expect(await vendor.readFile(runtime, "/workspace/missing")).toBeNull();
    boxd.machines.get("machine-1")!.status = "destroyed";
    await expect(vendor.readFile(runtime, "/workspace/missing")).rejects.toBeInstanceOf(SandboxGoneError);
    boxd.machines.delete("machine-1");
    await expect(vendor.readFile(runtime, "/workspace/missing")).rejects.toBeInstanceOf(SandboxGoneError);
  });

  it("surfaces read failures other than a missing file", async () => {
    const { boxd, vendor, runtime } = await acquired();
    const client = new boxd.sdk.Boxd({ apiKey: "k" });
    const download = client.machines.files.download;
    client.machines.files.download = async () => { throw new Error("unavailable"); };
    await expect(vendor.readFile(runtime, "/x")).rejects.toThrow("unavailable");
    client.machines.files.download = download;
    boxd.failGet = new Error("lookup down");
    await expect(vendor.readFile(runtime, "/missing")).rejects.toThrow("lookup down");
  });

  it("sets Session env, names the sandbox by machine id and is its own SandboxPort", async () => {
    const { boxd, vendor, runtime } = await acquired();
    await vendor.setEnv(runtime, { A: "1" });
    await vendor.exec(runtime, "env");
    expect(calls(boxd, "exec")[0]!.params).toMatchObject({ env: { A: "1" } });
    expect(await vendor.sandboxIdentity!(runtime)).toBe("machine-1");
    expect(vendor.asSandboxPort!(runtime)).toBe(runtime);
  });
});

describe("boxd v2 adapter: error mapping", () => {
  it("loads the real SDK lazily by default", () => {
    const port = createBoxdV2Adapter({ connection: optionsFromEnvironment({ BOXD_API_KEY: "k" }) });
    expect(port.name).toBe("boxd");
  });

  it("passes the core's own errors through and wraps non-Error failures", async () => {
    const { boxd, lifecycle, runtime, handle } = await acquired();
    const retry = new RetryableSandboxError("busy", 5);
    boxd.failGet = retry;
    await expect(lifecycle.keepAlive({ runtime, handle })).rejects.toBe(retry);
    boxd.failGet = "plain failure" as unknown as Error;
    await expect(lifecycle.keepAlive({ runtime, handle })).rejects.toThrow("plain failure");
  });
});

describe("boxd v2 adapter: review fixes", () => {
  it("keeps a missing snapshot at acquire a plain error, not a lost sandbox", async () => {
    const boxd = fakeBoxd();
    boxd.sdk.Boxd = class {
      machines = { create: async () => { throw new FakeNotFoundError("snapshot base not found"); } };
      async close() { boxd.closed += 1; }
    } as never;
    const { lifecycle } = adapter({}, boxd);
    const error = await lifecycle.acquire({ scope, plan: plan({ image: "base" }), signal: signal() }).catch((e: unknown) => e);
    expect(error).not.toBeInstanceOf(SandboxGoneError);
    expect((error as Error).message).toBe("boxd create failed: snapshot base not found");
  });

  it("maps a conflicting state to a retryable error", async () => {
    const { boxd, lifecycle, runtime, handle } = await acquired();
    boxd.failHibernate = new FakeConflictError("machine is busy");
    await expect(lifecycle.pause({ scope, runtime, handle, signal: signal() })).rejects.toBeInstanceOf(RetryableSandboxError);
  });

  it("keepAlive reports a stopped machine as gone, and attach starts it again", async () => {
    const { boxd, lifecycle, runtime, handle } = await acquired();
    boxd.machines.get("machine-1")!.status = "stopped";
    expect(await lifecycle.keepAlive({ runtime, handle })).toBe("gone");
    const attached = await lifecycle.attach({ scope, handle, signal: signal() });
    expect(attached).not.toBe("gone");
    expect(boxd.calls.map((call) => call.method)).toEqual(["get", "get", "start", "waitUntilReady"]);
    expect(boxd.machines.get("machine-1")!.status).toBe("running");
  });

  it("vendor exec and writeFile report a gone machine and a rate limit in the core's terms", async () => {
    const { boxd, vendor, runtime } = await acquired();
    boxd.execResults.push(new FakeNotFoundError("machine not found"));
    await expect(vendor.exec(runtime, "true")).rejects.toBeInstanceOf(SandboxGoneError);
    boxd.execResults.push(new FakeRateLimitError("slow down"));
    await expect(vendor.exec(runtime, "true")).rejects.toBeInstanceOf(RetryableSandboxError);
    const client = new boxd.sdk.Boxd({ apiKey: "k" });
    client.machines.files.upload = async () => { throw new FakeNotFoundError("machine not found"); };
    await expect(vendor.writeFile(runtime, "/x", Uint8Array.of(1))).rejects.toBeInstanceOf(SandboxGoneError);
  });

  it("keeps files apart per machine", async () => {
    const { vendor, lifecycle, runtime } = await acquired();
    const second = await lifecycle.acquire({ scope, plan: plan(), signal: signal() });
    if (second === "gone") throw new Error("unexpected gone");
    await vendor.writeFile(runtime, "/workspace/a.txt", Uint8Array.of(1));
    expect(await vendor.readFile(second.runtime, "/workspace/a.txt")).toBeNull();
  });
});
