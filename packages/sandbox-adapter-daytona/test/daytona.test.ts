import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const sdk = vi.hoisted(() => ({
  client: undefined as FakeClient | undefined,
  configs: [] as Array<Record<string, unknown>>,
}));

vi.mock("@daytonaio/sdk", () => ({
  Daytona: class {
    constructor(config: Record<string, unknown>) {
      sdk.configs.push(config);
      if (!sdk.client) throw new Error("fake Daytona client missing");
      return sdk.client;
    }
  },
}));

import { DaytonaSandbox, optionsFromEnvironment } from "../src/daytona";

type Result = { exitCode: number; result: string; artifacts?: { stdout?: string; stderr?: string } };

function fixture() {
  const process = {
    executeCommand: vi.fn(async (command: string): Promise<Result> => ({
      exitCode: 0,
      result: "",
      artifacts: { stdout: command === "pwd" ? "/workspace\n" : "ok\n" },
    })),
  };
  const fileSystem = {
    uploadFile: vi.fn(async () => {}),
    downloadFile: vi.fn(async () => Buffer.from("content")),
    createFolder: vi.fn(async () => {}),
  };
  const sandbox = { id: "sandbox-1", process, fs: fileSystem };
  const client = {
    create: vi.fn(async () => sandbox),
    delete: vi.fn(async () => {}),
  };
  sdk.client = client;
  return { process, fileSystem, sandbox, client };
}

type FakeClient = ReturnType<typeof fixture>["client"];

const originalEnv = {
  key: process.env.DAYTONA_API_KEY,
  url: process.env.DAYTONA_API_URL,
};

function restore(name: string, value: string | undefined) {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

beforeEach(() => {
  sdk.configs.length = 0;
  fixture();
  delete process.env.DAYTONA_API_KEY;
  delete process.env.DAYTONA_API_URL;
});

afterEach(() => {
  restore("DAYTONA_API_KEY", originalEnv.key);
  restore("DAYTONA_API_URL", originalEnv.url);
  vi.restoreAllMocks();
});

const bucket = {
  endpoint: "https://s3.example.test",
  accessKey: "access'key",
  secretKey: "secret",
  bucketName: "bucket",
};

describe("DaytonaSandbox", () => {
  it("provides isolated allocations whose delayed cleanup targets only their SDK instance", async () => {
    const first = fixture();
    const a = new DaytonaSandbox({ sessionId: "session", apiKey: "fake-key" }); await a.exec("initial");
    const second = fixture();
    const b = new DaytonaSandbox({ sessionId: "session", apiKey: "fake-key" }); await b.exec("initial");
    await a.destroy();
    expect(first.client.delete).toHaveBeenCalledWith(first.sandbox);
    expect(second.client.delete).not.toHaveBeenCalled();
    expect(await b.exec("still running")).toBe("ok");
    await b.destroy();
  });
  it("loads the SDK lazily, uses stable labels/defaults, and only creates once", async () => {
    const { client, process: { executeCommand: remote } } = fixture();
    process.env.DAYTONA_API_KEY = "env-key";
    process.env.DAYTONA_API_URL = "https://env.daytona";
    const sandbox = new DaytonaSandbox({ sessionId: "session-1" });
    await expect(sandbox.exec("one")).resolves.toBe("ok");
    await expect(sandbox.exec("two")).resolves.toBe("ok");
    expect(sdk.configs).toEqual([{ apiKey: "env-key", apiUrl: "https://env.daytona" }]);
    expect(client.create).toHaveBeenCalledOnce();
    expect(client.create).toHaveBeenCalledWith({ image: "node:22-slim", labels: { "oma-session-id": "session-1" } });
    expect(remote).toHaveBeenCalledWith("one", "/workspace", {}, 120);
    expect(remote).toHaveBeenCalledWith("two", "/workspace", {}, 120);
  });

  it("maps output, timeouts, env, scoped secrets, and execution errors", async () => {
    const { process: { executeCommand: remote } } = fixture();
    const responses: Array<() => Promise<Result>> = [
      async () => ({ exitCode: 7, result: "", artifacts: { stdout: "out\n", stderr: "err\n" } }),
      async () => ({ exitCode: 0, result: "", artifacts: { stdout: "out", stderr: "err" } }),
      async () => ({ exitCode: 0, result: "" }),
      async () => { throw new Error("offline"); },
    ];
    remote.mockImplementation(async (command: string) => {
      if (command === "pwd") return { exitCode: 0, result: "", artifacts: { stdout: "/workspace\n" } };
      if (command.includes("mkdir -p")) return { exitCode: 0, result: "", artifacts: { stdout: "" } };
      return responses.shift()!();
    });
    const sandbox = new DaytonaSandbox({ sessionId: "s", apiKey: "key", apiUrl: "https://explicit", image: "image:1", defaultTimeoutMs: 100 });
    await sandbox.setEnvVars({ BASE: "yes" });
    await sandbox.setEnvVars({ NEXT: "yes" });
    sandbox.registerCommandSecrets("git ", { TOKEN: "secret" });
    sandbox.registerCommandSecrets("npm ", { NPM: "secret" });
    await expect(sandbox.exec("git clone", 1)).resolves.toBe("out\nerr\n[exit 7]");
    await expect(sandbox.exec("echo clean")).resolves.toBe("out\nerr");
    await expect(sandbox.exec("echo empty")).resolves.toBe("");
    await expect(sandbox.exec("npm install")).resolves.toBe("[error: offline]");
    const userCalls = remote.mock.calls.filter(([cmd]) => cmd !== "pwd" && !String(cmd).includes("mkdir -p"));
    expect(userCalls[0]?.[2]).toEqual({ BASE: "yes", NEXT: "yes", TOKEN: "secret" });
    expect(userCalls[0]?.[3]).toBe(1);
    expect(userCalls[1]?.[2]).toEqual({ BASE: "yes", NEXT: "yes" });
    expect(sdk.configs).toEqual([{ apiKey: "key", apiUrl: "https://explicit" }]);
    await expect(sandbox.startProcess("ignored")).resolves.toBeNull();
  });

  it("requires a key and explains a missing SDK", async () => {
    await expect(new DaytonaSandbox({ sessionId: "s" }).exec("x")).rejects.toThrow("apiKey not provided");

    vi.resetModules();
    vi.doMock("@daytonaio/sdk", () => { throw new Error("not installed"); });
    const fresh = await import("../src/daytona");
    await expect(new fresh.DaytonaSandbox({ sessionId: "s", apiKey: "key" }).exec("x")).rejects.toThrow("failed to load '@daytonaio/sdk'");
    vi.doUnmock("@daytonaio/sdk");
    vi.doMock("@daytonaio/sdk", () => ({
      Daytona: class {
        constructor(config: Record<string, unknown>) {
          sdk.configs.push(config);
          if (!sdk.client) throw new Error("fake Daytona client missing");
          return sdk.client as never;
        }
      },
    }));
  });

  it("reads/writes text and bytes, normalises relative paths, and tolerates mkdir failures", async () => {
    const { fileSystem } = fixture();
    fileSystem.downloadFile
      .mockResolvedValueOnce(Buffer.from("text"))
      .mockResolvedValueOnce(Buffer.from([1, 2, 3]));
    fileSystem.createFolder.mockRejectedValueOnce(new Error("exists"));
    const sandbox = new DaytonaSandbox({ sessionId: "s", apiKey: "key" });
    await expect(sandbox.readFile("relative.txt")).resolves.toBe("text");
    await expect(sandbox.readFileBytes("/absolute.bin")).resolves.toEqual(new Uint8Array([1, 2, 3]));
    await expect(sandbox.writeFile("dir/file.txt", "hello")).resolves.toBe("/workspace/dir/file.txt");
    await expect(sandbox.writeFileBytes("/", new Uint8Array([4]))).resolves.toBe("/");
    expect(fileSystem.downloadFile).toHaveBeenNthCalledWith(1, "/workspace/relative.txt");
    expect(fileSystem.downloadFile).toHaveBeenNthCalledWith(2, "/absolute.bin");
    expect(fileSystem.uploadFile.mock.calls[0]?.[0].toString()).toBe("hello");
    expect(fileSystem.uploadFile.mock.calls[1]?.[0]).toEqual(Buffer.from([4]));
  });

  it("mounts a shared bucket once for memory and outputs, with writable and read-only links", async () => {
    const { process: { executeCommand: remote } } = fixture();
    remote.mockResolvedValue({ exitCode: 0, result: "" });
    const log = vi.fn();
    const sandbox = new DaytonaSandbox({ sessionId: "s", apiKey: "key", memoryBucket: bucket, logger: { warn: vi.fn(), log } });
    expect(sandbox.sessionOutputMountCapabilities()).toEqual({ durability: "durable" });
    await sandbox.mountMemoryStore({ storeName: "memory's", storeId: "id-1", readOnly: false });
    await sandbox.mountMemoryStore({ storeName: "ro", storeId: "id-2", readOnly: true });
    await sandbox.mountSessionOutputs({ tenantId: "tenant", sessionId: "session" });
    const mountCalls = remote.mock.calls.filter(([cmd]) => cmd !== "pwd" && !String(cmd).includes("'/oma'"));
    expect(mountCalls).toHaveLength(4);
    expect(mountCalls[0]?.[0]).toContain("s3fs 'bucket'");
    expect(mountCalls[1]?.[0]).toContain("memory'\\''s");
    expect(mountCalls[2]?.[0]).toContain("chmod -R a-w");
    expect(mountCalls[3]?.[0]).toContain("/session-outputs/tenant/session");
    expect(log).toHaveBeenCalledWith(expect.stringContaining("s3fs mounted bucket"));
    expect(log).toHaveBeenCalledWith(expect.stringContaining("(ro)"));

    const fresh = fixture();
    fresh.process.executeCommand.mockResolvedValue({ exitCode: 0, result: "" });
    const outputFirst = new DaytonaSandbox({ sessionId: "output", apiKey: "key", memoryBucket: bucket });
    await outputFirst.mountSessionOutputs({ tenantId: "tenant", sessionId: "session" });
    expect(fresh.process.executeCommand.mock.calls.filter(([cmd]) => cmd !== "pwd" && !String(cmd).includes("'/oma'"))).toHaveLength(2);
  });

  it("rejects unsupported mounts and reports both s3fs failure payload shapes", async () => {
    const noBucket = new DaytonaSandbox({ sessionId: "s", apiKey: "key" });
    expect(noBucket.sessionOutputMountCapabilities()).toBeNull();
    await expect(noBucket.mountMemoryStore({ storeName: "m", storeId: "i", readOnly: false })).rejects.toThrow("no memoryBucket config");
    await expect(noBucket.mountSessionOutputs({ tenantId: "t", sessionId: "s" })).rejects.toThrow("no s3 bucket config");

    const { process: { executeCommand: remote } } = fixture();
    remote.mockImplementation(async (command: string) => {
      if (command === "pwd") return { exitCode: 0, result: "/workspace\n" };
      if (command.includes("'/oma'")) return { exitCode: 0, result: "" };
      return { exitCode: 1, result: "fallback", artifacts: { stderr: "stderr" } };
    });
    await expect(new DaytonaSandbox({ sessionId: "s", apiKey: "key", memoryBucket: bucket }).mountMemoryStore({ storeName: "m", storeId: "i", readOnly: false })).rejects.toThrow("stderr");

    fixture().process.executeCommand.mockImplementation(async (command: string) => {
      if (command === "pwd") return { exitCode: 0, result: "/workspace\n" };
      if (command.includes("'/oma'")) return { exitCode: 0, result: "" };
      return { exitCode: 2, result: "result" };
    });
    await expect(new DaytonaSandbox({ sessionId: "s", apiKey: "key", memoryBucket: bucket }).mountSessionOutputs({ tenantId: "t", sessionId: "s" })).rejects.toThrow("result");
  });

  it("destroys idempotently and absorbs deletion failures without replaying prior create errors", async () => {
    const warn = vi.fn();

    const idleSandbox = new DaytonaSandbox({ sessionId: "s", apiKey: "key", logger: { warn, log: vi.fn() } });
    await idleSandbox.destroy();
    await idleSandbox.destroy();
    expect(warn).not.toHaveBeenCalled();

    const deleteErr = fixture();
    deleteErr.client.delete.mockRejectedValueOnce(new Error("delete failed"));
    const failingDelete = new DaytonaSandbox({ sessionId: "s", apiKey: "key", logger: { warn, log: vi.fn() } });
    await failingDelete.exec("x");
    await failingDelete.destroy();
    await failingDelete.destroy();
    expect(warn).toHaveBeenCalledWith("destroy failed: delete failed");
    expect(deleteErr.client.delete).toHaveBeenCalledOnce();

    const okDelete = fixture();
    const clean = new DaytonaSandbox({ sessionId: "s", apiKey: "key", logger: { warn, log: vi.fn() } });
    await clean.exec("x");
    await clean.destroy();
    expect(okDelete.client.delete).toHaveBeenCalledOnce();

    const failed = fixture();
    failed.client.create.mockRejectedValueOnce(new Error("create failed"));
    const createFailure = new DaytonaSandbox({ sessionId: "s", apiKey: "key", logger: { warn, log: vi.fn() } });
    await expect(createFailure.exec("x")).rejects.toThrow("create failed");
    warn.mockClear();
    await createFailure.destroy();
    expect(failed.client.delete).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
  });

  it("retries cleanly after initial config or client.create() failure without poisoning", async () => {
    const { client } = fixture();
    const missingKeyFirst = new DaytonaSandbox({ sessionId: "s-retry-key" });
    await expect(missingKeyFirst.exec("x")).rejects.toThrow("apiKey not provided");

    process.env.DAYTONA_API_KEY = "env-key-fixed";
    await expect(missingKeyFirst.exec("x")).resolves.toBe("ok");
    expect(client.create).toHaveBeenCalledOnce();
    await missingKeyFirst.destroy();

    const transient = fixture();
    transient.client.create
      .mockRejectedValueOnce(new Error("transient 503"))
      .mockResolvedValueOnce(transient.sandbox);
    const injected = new DaytonaSandbox({
      sessionId: "s-retry-create",
      client: transient.client,
      logger: { warn: vi.fn(), log: vi.fn() },
    });
    await expect(injected.exec("first")).rejects.toThrow("transient 503");
    await expect(injected.exec("second")).resolves.toBe("ok");
    expect(transient.client.create).toHaveBeenCalledTimes(2);
    await injected.destroy();
  });

  it("fails closed after destroy() instead of resurrecting and resets memoryBucketMounted", async () => {
    const { client, process: { executeCommand: remote } } = fixture();
    remote.mockResolvedValue({ exitCode: 0, result: "" });
    const sandbox = new DaytonaSandbox({
      sessionId: "s-destroyed",
      apiKey: "key",
      memoryBucket: bucket,
      logger: { warn: vi.fn(), log: vi.fn() },
    });

    await sandbox.mountMemoryStore({ storeName: "notes", storeId: "id-1", readOnly: false });
    expect((sandbox as unknown as { memoryBucketMounted: boolean }).memoryBucketMounted).toBe(true);

    await sandbox.destroy();
    await sandbox.destroy();
    expect((sandbox as unknown as { memoryBucketMounted: boolean }).memoryBucketMounted).toBe(false);
    expect(client.create).toHaveBeenCalledOnce();
    expect(client.delete).toHaveBeenCalledOnce();

    await expect(sandbox.exec("x")).rejects.toThrow("DaytonaSandbox has been destroyed");
    await expect(sandbox.readFile("/a")).rejects.toThrow("DaytonaSandbox has been destroyed");
    await expect(sandbox.readFileBytes("/a")).rejects.toThrow("DaytonaSandbox has been destroyed");
    await expect(sandbox.writeFile("/a", "x")).rejects.toThrow("DaytonaSandbox has been destroyed");
    await expect(sandbox.writeFileBytes("/a", new Uint8Array([1]))).rejects.toThrow("DaytonaSandbox has been destroyed");
    await expect(sandbox.mountMemoryStore({ storeName: "notes", storeId: "id-1", readOnly: false })).rejects.toThrow(
      "DaytonaSandbox has been destroyed",
    );
    await expect(sandbox.mountSessionOutputs({ tenantId: "t", sessionId: "s" })).rejects.toThrow(
      "DaytonaSandbox has been destroyed",
    );
    expect(client.create).toHaveBeenCalledOnce();
  });

  it("destroys a sandbox created while destroy() raced an in-flight create() and guards racing bucket mounts", async () => {
    const raced = fixture();
    let finishCreate!: (sb: typeof raced.sandbox) => void;
    let createStarted!: () => void;
    const started = new Promise<void>((resolve) => { createStarted = resolve; });
    raced.client.create.mockImplementationOnce(() => {
      createStarted();
      return new Promise((resolve) => { finishCreate = resolve; });
    });

    const sandbox = new DaytonaSandbox({
      sessionId: "s-race",
      client: raced.client,
      logger: { warn: vi.fn(), log: vi.fn() },
    });
    const pendingExec = sandbox.exec("echo race");
    await started;

    const d1 = sandbox.destroy();
    const d2 = sandbox.destroy();
    await expect(sandbox.readFile("/during-destroy")).rejects.toThrow("DaytonaSandbox has been destroyed");

    finishCreate(raced.sandbox);
    await expect(pendingExec).rejects.toThrow("DaytonaSandbox has been destroyed");
    await Promise.all([d1, d2]);
    expect(raced.client.delete).toHaveBeenCalledOnce();
    expect(raced.client.delete).toHaveBeenCalledWith(raced.sandbox);

    // Racing destroy() while mountMemoryBucketRoot is in flight must not leave memoryBucketMounted=true.
    const mountRace = fixture();
    let finishMount!: (res: Result) => void;
    let mountStarted!: () => void;
    const mountEntered = new Promise<void>((resolve) => { mountStarted = resolve; });
    mountRace.process.executeCommand.mockImplementationOnce(() => {
      mountStarted();
      return new Promise<Result>((resolve) => { finishMount = resolve; });
    });
    const mounting = new DaytonaSandbox({
      sessionId: "s-mount-race",
      client: mountRace.client,
      memoryBucket: bucket,
      logger: { warn: vi.fn(), log: vi.fn() },
    });
    const pendingMount = mounting.mountMemoryStore({ storeName: "m", storeId: "id", readOnly: false });
    await mountEntered;
    const destroyingMount = mounting.destroy();
    finishMount({ exitCode: 0, result: "" });
    await expect(pendingMount).rejects.toThrow("DaytonaSandbox has been destroyed");
    await destroyingMount;
    expect((mounting as unknown as { memoryBucketMounted: boolean }).memoryBucketMounted).toBe(false);
  });

  it("optionsFromEnvironment reads credentials, image, and S3 settings", () => {
    const parsed = optionsFromEnvironment({
      DAYTONA_API_KEY: "key",
      DAYTONA_API_URL: "https://daytona",
      SANDBOX_IMAGE: "image:2",
      MEMORY_S3_ENDPOINT: "https://s3",
      MEMORY_S3_ACCESS_KEY: "access",
      MEMORY_S3_SECRET_KEY: "secret",
      MEMORY_S3_BUCKET: "bucket",
    });
    expect(parsed).toMatchObject({
      apiKey: "key",
      apiUrl: "https://daytona",
      image: "image:2",
      memoryBucket: { endpoint: "https://s3", accessKey: "access", secretKey: "secret", bucketName: "bucket" },
    });
    expect(new DaytonaSandbox({ ...parsed, sessionId: "session-opts" })).toBeInstanceOf(DaytonaSandbox);
  });

  it("default logger callbacks remain usable", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { client } = fixture();
    client.delete.mockRejectedValueOnce(new Error("delete"));
    const sandbox = new DaytonaSandbox({ sessionId: "s", apiKey: "key" });
    await sandbox.exec("x");
    await sandbox.destroy();
    expect(log).toHaveBeenCalled();
    expect(warn).toHaveBeenCalled();
  });
});
