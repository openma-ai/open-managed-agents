import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const sdk = vi.hoisted(() => ({
  instances: [] as FakeBox[],
  options: [] as Array<Record<string, unknown>>,
}));

vi.mock("@boxlite-ai/boxlite", () => ({
  SimpleBox: class {
    constructor(options: Record<string, unknown>) {
      sdk.options.push(options);
      const box = sdk.instances.shift();
      if (!box) throw new Error("fake box missing");
      return box;
    }
  },
}));

import { LiteBoxSandbox, sandboxFactory } from "../src/litebox";

function fakeBox() {
  return {
    exec: vi.fn(async () => ({ exitCode: 0, stdout: "ok\n", stderr: "" })),
    copyIn: vi.fn(async () => {}),
    copyOut: vi.fn(async (_source: string, destination: string) => { await fs.writeFile(destination, "content"); }),
    stop: vi.fn(async () => {}),
  };
}

type FakeBox = ReturnType<typeof fakeBox>;

function queueBox() {
  const box = fakeBox();
  sdk.instances.push(box);
  return box;
}

const originalEnv = {
  memory: process.env.MEMORY_BLOB_DIR,
  outputs: process.env.FILES_BLOB_DIR,
};

function restore(name: string, value: string | undefined) {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

beforeEach(() => {
  sdk.instances.length = 0;
  sdk.options.length = 0;
  delete process.env.MEMORY_BLOB_DIR;
  delete process.env.FILES_BLOB_DIR;
  delete process.env.LITEBOX_JAILER;
});

afterEach(() => {
  restore("MEMORY_BLOB_DIR", originalEnv.memory);
  restore("FILES_BLOB_DIR", originalEnv.outputs);
  vi.restoreAllMocks();
});

describe("LiteBoxSandbox", () => {
  it("isolates factory allocation names and late stop while preserving legacy Session naming", async () => {
    const root = await fs.mkdtemp(join(tmpdir(), "oma-litebox-allocation-"));
    let finishStop!: () => void;
    const oldBox = queueBox(); const freshBox = queueBox(); const legacyBox = queueBox();
    oldBox.stop.mockImplementation(() => new Promise<void>(resolve => { finishStop = resolve; }));
    const context = { sessionId: "same-logical-session", workspaceId: "workspace", environmentId: "env", workdir: root };
    const a = await sandboxFactory({ ...context, allocationId: "runtime_shared_prefix_a" }, {});
    const b = await sandboxFactory({ ...context, allocationId: "runtime_shared_prefix_b" }, {});
    const legacy = await sandboxFactory(context, {});
    try {
      await a.exec("initial"); await b.exec("initial"); await legacy.exec("initial");
      expect(sdk.options[0]!.name).not.toBe(sdk.options[1]!.name);
      expect(sdk.options[0]!.name).toMatch(/^oma-[a-f0-9]{30,32}$/);
      expect(sdk.options[2]!.name).toBe("oma-same-logical-session");
      expect(sandboxFactory.capabilities?.allocationIsolation).toBe(true);
      const deleting = a.destroy!();
      await vi.waitFor(() => expect(oldBox.stop).toHaveBeenCalledOnce());
      expect(await b.exec("while old stop is pending")).toBe("ok");
      finishStop(); await deleting;
      expect(freshBox.stop).not.toHaveBeenCalled();
      expect(legacyBox.stop).not.toHaveBeenCalled();
      expect(await b.exec("after old stop")).toBe("ok");
    } finally {
      finishStop?.();
      await b.destroy?.(); await legacy.destroy?.();
      await fs.rm(root, { recursive: true, force: true });
    }
  });
  it("creates lazily once with default options and executes commands", async () => {
    const box = queueBox();
    const sandbox = new LiteBoxSandbox();
    await expect(sandbox.exec("one")).resolves.toBe("ok");
    await expect(sandbox.exec("two")).resolves.toBe("ok");
    expect(sdk.options).toEqual([{
      image: "node:22-bookworm",
      memoryMib: undefined,
      cpus: undefined,
      name: undefined,
      volumes: [],
      network: { mode: "enabled" },
    }]);
    expect(box.exec).toHaveBeenNthCalledWith(1, "mkdir", ["-p", "/workspace"]);
    expect(box.exec).toHaveBeenNthCalledWith(2, "sh", ["-c", "one"], {}, {
      cwd: "/workspace",
      timeoutSecs: 120,
    });
    expect(box.exec).toHaveBeenNthCalledWith(3, "sh", ["-c", "two"], {}, {
      cwd: "/workspace",
      timeoutSecs: 120,
    });
    await expect(sandbox.startProcess("ignored")).resolves.toBeNull();
    await sandbox.destroy();
  });

  it("disables the jailer when LITEBOX_JAILER=0 and keeps it by default", async () => {
    const original = process.env.LITEBOX_JAILER;
    try {
      process.env.LITEBOX_JAILER = "0";
      queueBox();
      const off = new LiteBoxSandbox({ name: "jailer-off" });
      await expect(off.exec("one")).resolves.toBe("ok");
      await off.destroy();
      expect(sdk.options[0]).toMatchObject({ security: { jailerEnabled: false } });

      sdk.options.length = 0;
      sdk.instances.length = 0;
      delete process.env.LITEBOX_JAILER;
      queueBox();
      const def = new LiteBoxSandbox({ name: "jailer-default" });
      await expect(def.exec("one")).resolves.toBe("ok");
      await def.destroy();
      expect(sdk.options[0]).not.toHaveProperty("security");
    } finally {
      restore("LITEBOX_JAILER", original);
    }
  });

  it("maps output, minimum/default timeouts, env, secrets, and failures", async () => {
    const box = queueBox();
    box.exec
      .mockResolvedValueOnce({ exitCode: 0, stdout: "", stderr: "" })
      .mockResolvedValueOnce({ exitCode: 4, stdout: "out\n", stderr: "err\n" })
      .mockResolvedValueOnce({ exitCode: 0, stdout: "out", stderr: "err" })
      .mockRejectedValueOnce(new Error("offline"));
    const sandbox = new LiteBoxSandbox({ image: "image:1", memoryMib: 512, cpus: 2, name: "named", defaultTimeoutMs: 100 });
    await sandbox.setEnvVars({ A: "1" });
    await sandbox.setEnvVars({ B: "2" });
    sandbox.registerCommandSecrets("git ", { TOKEN: "secret" });
    sandbox.registerCommandSecrets("npm ", { NPM: "secret" });
    await expect(sandbox.exec("git clone", 1)).resolves.toBe("out\nerr\n[exit 4]");
    await expect(sandbox.exec("echo clean")).resolves.toBe("out\nerr");
    await expect(sandbox.exec("npm install")).resolves.toBe("[error: offline]");
    expect(box.exec.mock.calls[1]?.[2]).toEqual({ A: "1", B: "2", TOKEN: "secret" });
    expect(box.exec.mock.calls[2]?.[2]).toEqual({ A: "1", B: "2" });
    expect(box.exec.mock.calls[1]?.[3]).toEqual({ cwd: "/workspace", timeoutSecs: 1 });
    expect(sdk.options[0]).toMatchObject({ image: "image:1", memoryMib: 512, cpus: 2, name: "named" });
    await sandbox.destroy();
  });

  it("injects command secrets into compound shell commands", async () => {
    const box = queueBox();
    const sandbox = new LiteBoxSandbox();
    sandbox.registerCommandSecrets("git", { GIT_CONFIG_COUNT: "1" });
    await sandbox.exec(
      "(git -C 'repo' fetch origin 'main:refs/remotes/origin/main' 2>/dev/null && git -C 'repo' checkout 'main') || git -C 'repo' checkout -b 'main'",
    );
    const compoundCall = box.exec.mock.calls.find(([, args]) => String(args[1]).includes("checkout"));
    expect(compoundCall?.[2]).toMatchObject({ GIT_CONFIG_COUNT: "1" });
    await sandbox.destroy();
  });

  it("explains a missing optional SDK", async () => {
    vi.resetModules();
    vi.doMock("@boxlite-ai/boxlite", () => { throw new Error("not installed"); });
    const fresh = await import("../src/litebox");
    const missing = new fresh.LiteBoxSandbox({ logger: { warn: vi.fn(), log: vi.fn() } });
    await expect(missing.exec("x")).rejects.toThrow("failed to load '@boxlite-ai/boxlite'");
    await missing.destroy();
    vi.doUnmock("@boxlite-ai/boxlite");
    vi.doMock("@boxlite-ai/boxlite", () => ({
      SimpleBox: class {
        constructor(options: Record<string, unknown>) {
          sdk.options.push(options);
          const box = sdk.instances.shift();
          if (!box) throw new Error("fake box missing");
          return box as never;
        }
      },
    }));
  });

  it("mounts memory and outputs from explicit roots before construction", async () => {
    const root = await fs.mkdtemp(join(tmpdir(), "openma-litebox-roots-"));
    queueBox();
    const warn = vi.fn();
    const sandbox = new LiteBoxSandbox({ memoryRoot: join(root, "memory"), outputsRoot: join(root, "outputs"), logger: { warn, log: vi.fn() } });
    expect(sandbox.sessionOutputMountCapabilities()).toEqual({ durability: "durable" });
    await sandbox.mountMemoryStore({ storeName: "memory", storeId: "store", readOnly: true });
    await sandbox.mountSessionOutputs({ tenantId: "tenant", sessionId: "session" });
    await sandbox.exec("x");
    expect(sdk.options[0]?.volumes).toEqual([
      { hostPath: join(root, "memory", "store"), guestPath: "/mnt/memory/memory", readOnly: true },
      { hostPath: join(root, "outputs", "tenant", "session"), guestPath: "/mnt/session/outputs", readOnly: false },
    ]);
    expect(warn).not.toHaveBeenCalled();
    await sandbox.destroy();
    await fs.rm(root, { recursive: true, force: true });
  });

  it("supports legacy env roots with warnings and reports missing/late mount configuration", async () => {
    const root = await fs.mkdtemp(join(tmpdir(), "openma-litebox-env-"));
    process.env.MEMORY_BLOB_DIR = join(root, "memory");
    process.env.FILES_BLOB_DIR = join(root, "outputs");
    const warn = vi.fn();
    queueBox();
    const sandbox = new LiteBoxSandbox({ logger: { warn, log: vi.fn() } });
    expect(sandbox.sessionOutputMountCapabilities()).toEqual({ durability: "durable" });
    await sandbox.mountMemoryStore({ storeName: "m", storeId: "s", readOnly: false });
    await sandbox.mountSessionOutputs({ tenantId: "t", sessionId: "s" });
    expect(warn).toHaveBeenCalledTimes(2);
    await sandbox.exec("x");
    await expect(sandbox.mountMemoryStore({ storeName: "late", storeId: "s", readOnly: false })).rejects.toThrow("box already created");
    await expect(sandbox.mountSessionOutputs({ tenantId: "late", sessionId: "s" })).rejects.toThrow("box already created");
    // The same outputs again (mounted at create, then attached on open) is already in place.
    await expect(sandbox.mountSessionOutputs({ tenantId: "t", sessionId: "s" })).resolves.toBeUndefined();
    expect(sdk.options[0]?.volumes).toHaveLength(2);
    expect(sandboxFactory.capabilities).toEqual({ allocationIsolation: true, mountsFixedAtCreate: true });
    await sandbox.destroy();

    delete process.env.MEMORY_BLOB_DIR;
    delete process.env.FILES_BLOB_DIR;
    const missing = new LiteBoxSandbox();
    expect(missing.sessionOutputMountCapabilities()).toBeNull();
    await expect(missing.mountMemoryStore({ storeName: "m", storeId: "s", readOnly: false })).rejects.toThrow("memoryRoot not provided");
    await expect(missing.mountSessionOutputs({ tenantId: "t", sessionId: "s" })).rejects.toThrow("outputsRoot not provided");
    await missing.destroy();
    await fs.rm(root, { recursive: true, force: true });
  });

  it("copies text and bytes in both directions with relative and absolute paths", async () => {
    const box = queueBox();
    box.copyOut
      .mockImplementationOnce(async (_source, destination) => { await fs.writeFile(destination, "text"); })
      .mockImplementationOnce(async (_source, destination) => { await fs.writeFile(destination, new Uint8Array([1, 2, 3])); });
    const sandbox = new LiteBoxSandbox();
    await expect(sandbox.readFile("relative.txt")).resolves.toBe("text");
    await expect(sandbox.readFileBytes("/absolute.bin")).resolves.toEqual(new Uint8Array([1, 2, 3]));
    await expect(sandbox.writeFile("relative.txt", "hello")).resolves.toBe("/workspace/relative.txt");
    await expect(sandbox.writeFileBytes("/absolute.bin", new Uint8Array([4, 5]))).resolves.toBe("/absolute.bin");
    expect(box.copyOut.mock.calls[0]?.[0]).toBe("/workspace/relative.txt");
    expect(box.copyOut.mock.calls[1]?.[0]).toBe("/absolute.bin");
    expect(box.copyIn.mock.calls[0]?.[1]).toBe("/workspace/relative.txt");
    expect(box.copyIn.mock.calls[1]?.[1]).toBe("/absolute.bin");
    expect(box.exec).toHaveBeenCalledWith("mkdir", ["-p", "/workspace"]);
    expect(box.exec).toHaveBeenCalledWith("mkdir", ["-p", "/"]);
    await sandbox.destroy();
  });

  it("cleans staging paths even when copy operations or cleanup fail", async () => {
    const box = queueBox();
    box.copyOut.mockRejectedValueOnce(new Error("copy out"));
    box.copyIn.mockRejectedValueOnce(new Error("copy in"));
    const sandbox = new LiteBoxSandbox();
    await expect(sandbox.readFile("a")).rejects.toThrow("copy out");
    await expect(sandbox.writeFile("b", "x")).rejects.toThrow("copy in");
    box.exec
      .mockResolvedValueOnce({ exitCode: 1, stdout: "", stderr: "mkdir-stderr" })
      .mockResolvedValueOnce({ exitCode: 1, stdout: "mkdir-stdout", stderr: "" });
    await expect(sandbox.writeFile("dir/c", "x")).rejects.toThrow("could not create /workspace/dir: mkdir-stderr");
    await expect(sandbox.writeFile("dir/d", "x")).rejects.toThrow("could not create /workspace/dir: mkdir-stdout");
    await sandbox.destroy();

    const cleanup = queueBox();
    const rm = vi.spyOn(fs, "rm").mockRejectedValueOnce(new Error("cleanup"));
    const cleanupFailure = new LiteBoxSandbox();
    await expect(cleanupFailure.readFile("a")).resolves.toBe("content");
    expect(rm).toHaveBeenCalled();
    rm.mockRestore();
    await cleanupFailure.destroy();
    expect(cleanup.copyOut).toHaveBeenCalled();
  });

  it("stops the box and rolls back to idle on post-create mkdir failure so retries succeed", async () => {
    const warn = vi.fn();
    const failedStderr = queueBox();
    failedStderr.exec.mockResolvedValueOnce({ exitCode: 1, stdout: "", stderr: "ro-fs" });

    const failedStdout = queueBox();
    failedStdout.exec.mockResolvedValueOnce({ exitCode: 1, stdout: "disk-full", stderr: "" });
    failedStdout.stop.mockRejectedValueOnce(new Error("stop rollback failed"));

    const failedThrow = queueBox();
    failedThrow.exec.mockRejectedValueOnce(new Error("vm crashed"));

    const healthy = queueBox();

    const sandbox = new LiteBoxSandbox({ logger: { warn, log: vi.fn() } });
    await expect(sandbox.exec("echo 1")).rejects.toThrow("could not initialize /workspace: ro-fs");
    expect(failedStderr.stop).toHaveBeenCalledOnce();

    // Even if rollback stop() throws, the original mkdir error propagates and rollback still resets to idle.
    await expect(sandbox.exec("echo 2")).rejects.toThrow("could not initialize /workspace: disk-full");
    expect(failedStdout.stop).toHaveBeenCalledOnce();
    expect(warn).toHaveBeenCalledWith("create rollback stop failed: stop rollback failed");

    await expect(sandbox.exec("echo 3")).rejects.toThrow("vm crashed");
    expect(failedThrow.stop).toHaveBeenCalledOnce();

    // Retry succeeds cleanly without permanent poisoning.
    await expect(sandbox.exec("echo 4")).resolves.toBe("ok");
    expect(healthy.stop).not.toHaveBeenCalled();
    await sandbox.destroy();
    expect(healthy.stop).toHaveBeenCalledOnce();
  });

  it("fails closed after destroy(), resets outputsMount and volumes, and never resurrects or hits ENOENT", async () => {
    const root = await fs.mkdtemp(join(tmpdir(), "openma-litebox-destroy-"));
    try {
      const box = queueBox();
      const sandbox = new LiteBoxSandbox({
        memoryRoot: join(root, "memory"),
        outputsRoot: join(root, "outputs"),
        scratchRoot: join(root, "scratch"),
        logger: { warn: vi.fn(), log: vi.fn() },
      });

      await sandbox.mountMemoryStore({ storeName: "mem", storeId: "store-1", readOnly: false });
      await sandbox.mountSessionOutputs({ tenantId: "tenant-1", sessionId: "session-1" });
      await expect(sandbox.exec("echo ready")).resolves.toBe("ok");

      await sandbox.destroy();
      await sandbox.destroy();
      expect(box.stop).toHaveBeenCalledOnce();
      expect((sandbox as unknown as { outputsMount: unknown }).outputsMount).toBeNull();
      expect((sandbox as unknown as { volumes: unknown[] }).volumes).toEqual([]);

      // Queue another box to prove no operation silently constructs it after destroy.
      const extraBox = queueBox();
      await expect(sandbox.exec("echo zombie")).rejects.toThrow("LiteBoxSandbox has been destroyed");
      await expect(sandbox.readFile("a.txt")).rejects.toThrow("LiteBoxSandbox has been destroyed");
      await expect(sandbox.readFileBytes("a.txt")).rejects.toThrow("LiteBoxSandbox has been destroyed");
      await expect(sandbox.writeFile("a.txt", "hello")).rejects.toThrow("LiteBoxSandbox has been destroyed");
      await expect(sandbox.writeFileBytes("a.txt", new Uint8Array([1]))).rejects.toThrow(
        "LiteBoxSandbox has been destroyed",
      );
      await expect(sandbox.mountMemoryStore({ storeName: "m2", storeId: "s2", readOnly: false })).rejects.toThrow(
        "LiteBoxSandbox has been destroyed",
      );
      await expect(sandbox.mountSessionOutputs({ tenantId: "tenant-1", sessionId: "session-1" })).rejects.toThrow(
        "LiteBoxSandbox has been destroyed",
      );
      expect(extraBox.exec).not.toHaveBeenCalled();
      expect(extraBox.stop).not.toHaveBeenCalled();
      expect(sdk.options).toHaveLength(1);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("destroys a newly created box if destroy() races an in-flight creation without leaking", async () => {
    const workdir = await fs.mkdtemp(join(tmpdir(), "openma-litebox-race-"));
    try {
      const box = queueBox();
      let finishWorkspace!: (res: { exitCode: number; stdout: string; stderr: string }) => void;
      let mkdirStarted!: () => void;
      const started = new Promise<void>((resolve) => { mkdirStarted = resolve; });
      box.exec.mockImplementationOnce(() => {
        mkdirStarted();
        return new Promise((resolve) => { finishWorkspace = resolve; });
      });

      const sandbox = new LiteBoxSandbox({ scratchRoot: workdir, logger: { warn: vi.fn(), log: vi.fn() } });
      const pendingExec = sandbox.exec("echo race");
      await started;

      const d1 = sandbox.destroy();
      const d2 = sandbox.destroy();
      await expect(sandbox.readFile("during-destroy")).rejects.toThrow("LiteBoxSandbox has been destroyed");

      finishWorkspace({ exitCode: 0, stdout: "", stderr: "" });
      await expect(pendingExec).rejects.toThrow("LiteBoxSandbox has been destroyed");
      await Promise.all([d1, d2]);

      expect(box.stop).toHaveBeenCalledOnce();
      await expect(fs.readdir(join(workdir, ".openma"))).resolves.toEqual([]);
      await expect(sandbox.exec("echo after")).rejects.toThrow("LiteBoxSandbox has been destroyed");
    } finally {
      await fs.rm(workdir, { recursive: true, force: true });
    }
  });

  it("destroy is repeatable and absorbs stop, create, and scratch cleanup failures", async () => {
    const warn = vi.fn();
    const stopped = queueBox();
    stopped.stop.mockRejectedValueOnce(new Error("stop failed"));
    const sandbox = new LiteBoxSandbox({ logger: { warn, log: vi.fn() } });
    await sandbox.exec("x");
    await sandbox.destroy();
    await sandbox.destroy();
    expect(warn).toHaveBeenCalledWith("destroy stop failed: stop failed");

    const rejected = queueBox();
    rejected.exec
      .mockResolvedValueOnce({ exitCode: 0, stdout: "", stderr: "" })
      .mockRejectedValueOnce(new Error("exec"));
    const createPromise = new LiteBoxSandbox({ logger: { warn, log: vi.fn() } });
    await createPromise.exec("x");
    await createPromise.destroy();

    const scratchRoot = await fs.mkdtemp(join(tmpdir(), "openma-litebox-cleanup-failure-"));
    const rm = vi.spyOn(fs, "rm").mockRejectedValueOnce(new Error("rm"));
    const scratch = new LiteBoxSandbox({ scratchRoot });
    await expect(scratch.destroy()).resolves.toBeUndefined();
    rm.mockRestore();
    await fs.rm(scratchRoot, { recursive: true, force: true });
  });

  it("factory maps optional provider construction settings", async () => {
    const configured = await sandboxFactory(
      { sessionId: "session", memoryRoot: "/memory", outputsRoot: "/outputs" } as never,
      { SANDBOX_IMAGE: "image", LITEBOX_MEMORY_MIB: "1024", LITEBOX_CPUS: "4" },
    );
    const defaults = await sandboxFactory({ sessionId: "session" } as never, {});
    expect(configured).toBeInstanceOf(LiteBoxSandbox);
    expect(defaults).toBeInstanceOf(LiteBoxSandbox);
    await configured.destroy();
    await defaults.destroy();
  });

  it("factory prefers an Environment-selected catalog image over SANDBOX_IMAGE", async () => {
    const selected = await sandboxFactory(
      { sessionId: "session", image: { alias: "analytics", reference: "registry.example/analytics:1" } } as never,
      { SANDBOX_IMAGE: "image" },
    );
    expect((selected as unknown as { opts: { image?: string } }).opts.image).toBe("registry.example/analytics:1");
    const fallback = await sandboxFactory({ sessionId: "session" } as never, { SANDBOX_IMAGE: "image" });
    expect((fallback as unknown as { opts: { image?: string } }).opts.image).toBe("image");
    await selected.destroy();
    await fallback.destroy();
  });

  it("factory scopes copy staging to the session workdir lifecycle", async () => {
    const workdir = await fs.mkdtemp(join(tmpdir(), "openma-litebox-session-"));
    const sandbox = await sandboxFactory({ sessionId: "session", workdir }, {});

    const scratchEntries = await fs.readdir(join(workdir, ".openma"));
    expect(scratchEntries).toHaveLength(1);
    expect(scratchEntries[0]).toMatch(/^litebox-scratch-/);

    await sandbox.destroy();
    await expect(fs.readdir(join(workdir, ".openma"))).resolves.toEqual([]);
    await fs.rm(workdir, { recursive: true, force: true });
  });

  it("default logger callbacks remain usable", async () => {
    const box = queueBox();
    box.stop.mockRejectedValueOnce(new Error("stop"));
    const sandbox = new LiteBoxSandbox();
    await sandbox.exec("x");
    await sandbox.destroy();
  });
});
