import { describe, expect, it, vi } from "vitest";
import { parseExecResult } from "@open-managed-agents/sandbox";
import {
  BoxdSandbox,
  createBoxdSandboxFactory,
  labelValue,
  labelsFromEnvironment,
  optionsFromEnvironment,
  type BoxdSdkModule,
} from "../src/index";
import { fakeBoxd, FakeNotFoundError, type FakeBoxd } from "./fake-sdk";

const ctx = { sessionId: "sess_01ABC", workdir: "/tmp/unused" };
const env = { BOXD_API_KEY: "test-key" };

async function created(overrides: Record<string, string> = {}, context: Parameters<ReturnType<typeof createBoxdSandboxFactory>>[0] = ctx) {
  const boxd = fakeBoxd();
  const factory = createBoxdSandboxFactory(async () => boxd.sdk);
  const sandbox = await factory(context, { ...env, ...overrides }) as BoxdSandbox;
  boxd.calls.length = 0;
  return { boxd, sandbox, factory };
}

const calls = (boxd: FakeBoxd, method: string) => boxd.calls.filter((call) => call.method === method);

describe("configuration", () => {
  it("requires BOXD_API_KEY before it loads the SDK", async () => {
    const load = vi.fn(async () => fakeBoxd().sdk);
    await expect(createBoxdSandboxFactory(load)(ctx, {})).rejects.toThrow("SANDBOX_PROVIDER=boxd requires BOXD_API_KEY");
    expect(load).not.toHaveBeenCalled();
  });

  it("reads every option from the environment", () => {
    expect(optionsFromEnvironment({
      BOXD_API_KEY: " key ", BOXD_ORG: "acme", BOXD_REGION: "fra", BOXD_VCPU: "4",
      BOXD_NAME_PREFIX: "t-run-", BOXD_LABELS: "team=agents, env=dev",
      BOXD_READY_TIMEOUT_MS: "5000", BOXD_EXEC_TIMEOUT_MS: "9000",
    })).toEqual({
      apiKey: "key", org: "acme", region: "fra", snapshot: undefined, vcpu: 4,
      namePrefix: "t-run-", labels: { team: "agents", env: "dev" },
      readyTimeoutMs: 5000, defaultTimeoutMs: 9000,
    });
  });

  it("uses defaults for unset options", () => {
    expect(optionsFromEnvironment(env)).toMatchObject({
      org: undefined, region: undefined, vcpu: undefined, namePrefix: "oma-",
      labels: {}, readyTimeoutMs: 120_000, defaultTimeoutMs: 120_000,
    });
  });

  it.each([
    [{ BOXD_VCPU: "3" }, "BOXD_VCPU must be 1, 2, 4 or 8"],
    [{ BOXD_NAME_PREFIX: "Bad_Prefix" }, "BOXD_NAME_PREFIX must be"],
    [{ BOXD_READY_TIMEOUT_MS: "0" }, "BOXD_READY_TIMEOUT_MS must be a positive integer"],
    [{ BOXD_EXEC_TIMEOUT_MS: "1.5" }, "BOXD_EXEC_TIMEOUT_MS must be a positive integer"],
    [{ BOXD_LABELS: "=x" }, "BOXD_LABELS must be comma-separated key=value pairs"],
  ])("rejects %j", (overrides, message) => {
    expect(() => optionsFromEnvironment({ ...env, ...overrides })).toThrow(message);
  });

  it("parses labels and trims label values to the allowed shape", () => {
    expect(labelsFromEnvironment("a=1,b=,c")).toEqual({ a: "1", b: "", c: "" });
    expect(labelValue("sess_01:ABC/")).toBe("sess_01-ABC");
    expect(labelValue("x".repeat(80))).toHaveLength(63);
  });
});

describe("allocation", () => {
  it("creates an isolated machine, waits for it and prepares /workspace", async () => {
    const boxd = fakeBoxd();
    const sandbox = await createBoxdSandboxFactory(async () => boxd.sdk)(
      { ...ctx, allocationId: "alloc-7" },
      { ...env, BOXD_ORG: "acme", BOXD_REGION: "nyc", BOXD_VCPU: "2", BOXD_LABELS: "team=agents", BOXD_READY_TIMEOUT_MS: "4000" },
    ) as BoxdSandbox;
    expect(boxd.constructed).toEqual([{ apiKey: "test-key", region: "nyc" }]);
    const [create] = calls(boxd, "create");
    expect(create!.params).toEqual({
      name: expect.stringMatching(/^oma-[0-9a-f]{12}$/u),
      org: "acme",
      isolated: true,
      labels: { team: "agents", "oma-managed": "true", "oma-session-id": "sess_01ABC", "oma-allocation-id": "alloc-7" },
      config: { autoSuspendTimeout: 0, ssh: false, vcpu: 2 },
    });
    expect(calls(boxd, "waitUntilReady")).toEqual([{ method: "waitUntilReady", id: "machine-1", params: { timeout: 4000 } }]);
    const [prepare] = calls(boxd, "exec");
    expect(prepare!.params).toMatchObject({
      cwd: "/",
      command: expect.stringContaining("sudo -n mkdir -p '/workspace' '/oma' '/mnt/session/outputs' '/mnt/memory'"),
    });
    expect((prepare!.params as { command: string }).command)
      .toContain(`sudo -n chown "$(id -u):$(id -g)" /mnt/session '/workspace' '/oma' '/mnt/session/outputs' '/mnt/memory'`);
    expect(sandbox.id).toBe("machine-1");
    expect(await sandbox.resolveWorkspaceRoot()).toBe("/workspace");
  });

  it("gives every machine a unique name", async () => {
    const boxd = fakeBoxd();
    const factory = createBoxdSandboxFactory(async () => boxd.sdk);
    await factory(ctx, env);
    await factory(ctx, env);
    const [a, b] = calls(boxd, "create").map((call) => (call.params as { name: string }).name);
    expect(a).not.toBe(b);
    expect(factory.capabilities).toEqual({ allocationIsolation: true });
  });

  it("boots from BOXD_SNAPSHOT, and an Environment's catalog image overrides it", async () => {
    const boxd = fakeBoxd();
    const factory = createBoxdSandboxFactory(async () => boxd.sdk);
    await factory(ctx, { ...env, BOXD_SNAPSHOT: "base" });
    await factory({ ...ctx, image: { alias: "py", reference: "python-base" } }, { ...env, BOXD_SNAPSHOT: "base" });
    expect(calls(boxd, "create").map((call) => (call.params as { fromSnapshot?: string }).fromSnapshot)).toEqual(["base", "python-base"]);
    expect((calls(boxd, "create")[0]!.params as { config: unknown }).config).toEqual({ autoSuspendTimeout: 0, ssh: false });
  });

  it("refuses a size next to a snapshot, before creating anything", async () => {
    const boxd = fakeBoxd();
    await expect(createBoxdSandboxFactory(async () => boxd.sdk)(ctx, { ...env, BOXD_SNAPSHOT: "base", BOXD_VCPU: "4" }))
      .rejects.toThrow("BOXD_VCPU cannot be combined with a snapshot");
    expect(calls(boxd, "create")).toEqual([]);
  });

  it("deletes the machine it created when readiness fails", async () => {
    const boxd = fakeBoxd();
    boxd.failReady = new Error("not ready within 4000ms");
    await expect(createBoxdSandboxFactory(async () => boxd.sdk)(ctx, env))
      .rejects.toThrow("boxd machine machine-1 did not become ready: not ready within 4000ms");
    expect(calls(boxd, "delete")).toEqual([{ method: "delete", id: "machine-1" }]);
  });

  it("deletes the machine it created when /workspace cannot be prepared", async () => {
    const boxd = fakeBoxd();
    boxd.execResults.push({ stdout: "", stderr: "sudo: a password is required\n", exitCode: 1 });
    await expect(createBoxdSandboxFactory(async () => boxd.sdk)(ctx, env))
      .rejects.toThrow("could not prepare /workspace (exit 1): sudo: a password is required");
    expect(calls(boxd, "delete")).toEqual([{ method: "delete", id: "machine-1" }]);
  });

  it("reports a failed create without deleting anything", async () => {
    const boxd = fakeBoxd();
    let closed = 0;
    boxd.sdk.Boxd = class {
      machines = { create: async () => { throw new Error("invalid API key"); } };
      async close() { closed += 1; }
    } as unknown as BoxdSdkModule["Boxd"];
    await expect(createBoxdSandboxFactory(async () => boxd.sdk)(ctx, env)).rejects.toThrow("boxd create failed: invalid API key");
    expect(calls(boxd, "delete")).toEqual([]);
    expect(closed).toBe(1);
  });

  it("enforces BOXD_READY_TIMEOUT_MS even when a readiness call never answers", async () => {
    vi.useFakeTimers();
    try {
      const boxd = fakeBoxd();
      boxd.hangReady = true;
      const result = createBoxdSandboxFactory(async () => boxd.sdk)(ctx, { ...env, BOXD_READY_TIMEOUT_MS: "5000" });
      const settled = expect(result).rejects.toThrow("boxd machine machine-1 did not become ready: not ready within 5000ms");
      await vi.advanceTimersByTimeAsync(5_000);
      await settled;
      expect(calls(boxd, "delete")).toEqual([{ method: "delete", id: "machine-1" }]);
      expect(boxd.closed).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("names the machine when deleting it after a failed create also fails", async () => {
    const boxd = fakeBoxd();
    boxd.failReady = new Error("not ready within 4000ms");
    boxd.failDelete = new Error("unavailable");
    await expect(createBoxdSandboxFactory(async () => boxd.sdk)(ctx, env))
      .rejects.toThrow("did not become ready: not ready within 4000ms; deleting it failed (boxd delete failed: unavailable), delete machine machine-1 by hand");
  });

  it("routes apt through sudo for the unprivileged user", async () => {
    const boxd = fakeBoxd();
    await createBoxdSandboxFactory(async () => boxd.sdk)(ctx, env);
    const command = (calls(boxd, "exec")[0]!.params as { command: string }).command;
    expect(command).toContain("sudo -n tee /usr/local/sbin/apt-get");
    expect(command).toContain("exec sudo -n -E");
    expect(command).toContain("sudo -n ln -sf /usr/local/sbin/apt-get /usr/local/sbin/apt");
  });
});

describe("exec", () => {
  it("runs in /workspace with the session env and the timeout", async () => {
    const { boxd, sandbox } = await created({ BOXD_EXEC_TIMEOUT_MS: "45000" });
    await sandbox.setEnvVars({ HOSTED_INFERENCE_URL: "https://control.example/inference" });
    boxd.execResults.push({ stdout: "hi\n", stderr: "", exitCode: 0 });
    expect(await sandbox.exec("echo hi")).toBe("hi");
    await sandbox.exec("pwd", 5000);
    expect(calls(boxd, "exec").map((call) => call.params)).toEqual([
      { command: "echo hi", cwd: "/workspace", env: { HOSTED_INFERENCE_URL: "https://control.example/inference" }, timeout: 45000 },
      { command: "pwd", cwd: "/workspace", env: { HOSTED_INFERENCE_URL: "https://control.example/inference" }, timeout: 5000 },
    ]);
  });

  it("adds command secrets only to commands with their prefix", async () => {
    const { boxd, sandbox } = await created();
    sandbox.registerCommandSecrets("gh", { GH_TOKEN: "placeholder" });
    await sandbox.exec("gh repo view");
    await sandbox.exec("git status");
    expect(calls(boxd, "exec").map((call) => (call.params as { env: unknown }).env)).toEqual([{ GH_TOKEN: "placeholder" }, {}]);
  });

  it("returns combined output with the exit suffix that parseExecResult reads", async () => {
    const { boxd, sandbox } = await created();
    boxd.execResults.push({ stdout: "out", stderr: "err\n", exitCode: 7 });
    const raw = await sandbox.exec("printf out; printf 'err\\n' >&2; exit 7");
    expect(raw).toBe("out\nerr\n[exit 7]");
    expect(parseExecResult(raw)).toEqual({ exitCode: 7, stdout: "out\nerr", stderr: "" });
  });

  it("reports a timed-out command as a failed command", async () => {
    const { boxd, sandbox } = await created();
    boxd.execResults.push(new Error("exec timed out after 2000ms"));
    const raw = await sandbox.exec("sleep 10", 2000);
    expect(raw).toBe("[exit timeout after 2000ms]");
    expect(parseExecResult(raw).exitCode).not.toBe(0);
  });

  it("throws when the machine cannot run the command", async () => {
    const { boxd, sandbox } = await created();
    boxd.execResults.push(new FakeNotFoundError("machine not found"));
    await expect(sandbox.exec("true")).rejects.toThrow("boxd exec failed: machine not found");
  });

  it("does not mistake other errors that mention a timeout for a killed command", async () => {
    const { boxd, sandbox } = await created();
    boxd.execResults.push(new Error("connect: request timed out"));
    await expect(sandbox.exec("true")).rejects.toThrow("boxd exec failed: connect: request timed out");
  });

  it("rejects environment names a shell cannot export", async () => {
    const { sandbox } = await created();
    await expect(sandbox.setEnvVars({ "BAD-NAME": "x" })).rejects.toThrow("Invalid environment variable name");
    expect(() => sandbox.registerCommandSecrets("git", { "1X": "y" })).toThrow("Invalid environment variable name");
  });

  it("has no log-oriented process handle", async () => {
    const { sandbox } = await created();
    expect(await sandbox.startProcess()).toBeNull();
  });
});

describe("files", () => {
  it("round-trips bytes and resolves relative paths against /workspace", async () => {
    const { boxd, sandbox } = await created();
    const binary = Uint8Array.of(0, 255, 1, 0, 10, 13, 194, 169);
    expect(await sandbox.writeFileBytes("out/data.bin", binary)).toBe("/workspace/out/data.bin");
    expect(await sandbox.readFileBytes("/workspace/out/data.bin")).toEqual(binary);
    expect(await sandbox.writeFile("/oma/notes.md", "héllo")).toBe("/oma/notes.md");
    expect(await sandbox.readFile("/oma/notes.md")).toBe("héllo");
    expect(calls(boxd, "upload").map((call) => call.id)).toEqual(["machine-1", "machine-1"]);
  });

  it("names the path when a read fails", async () => {
    const { sandbox } = await created();
    await expect(sandbox.readFile("missing.txt")).rejects.toThrow("boxd readFile /workspace/missing.txt failed: no such file: /workspace/missing.txt");
  });
});

describe("duplex processes", () => {
  async function text(stream: ReadableStream<Uint8Array>) {
    return new TextDecoder().decode(new Uint8Array(await new Response(stream).arrayBuffer()));
  }

  it("streams stdin, stdout and stderr and reports the exit code", async () => {
    const { boxd, sandbox } = await created();
    await sandbox.setEnvVars({ SESSION: "1" });
    const child = await sandbox.spawnDuplexProcess({ command: "node", args: ["agent.js"], env: { TOKEN: "t" } });
    const [stream] = boxd.streams;
    expect(calls(boxd, "streamExec")[0]!.params).toEqual({
      command: ["node", "agent.js"], cwd: "/workspace", env: { SESSION: "1", TOKEN: "t" },
    });
    const writer = child.stdin.getWriter();
    await writer.write(Uint8Array.of(1, 2, 3));
    await writer.close();
    expect(stream!.written).toEqual([Uint8Array.of(1, 2, 3)]);
    expect(stream!.ended).toBe(true);
    stream!.stdout.push(new TextEncoder().encode("out"));
    stream!.stderr.push(new TextEncoder().encode("err"));
    stream!.exit(7);
    expect(await text(child.stdout)).toBe("out");
    expect(await text(child.stderr)).toBe("err");
    expect(await child.exited).toEqual({ code: 7, signal: null });
  });

  it("removes variables the spec sets to undefined", async () => {
    const { boxd, sandbox } = await created();
    await sandbox.setEnvVars({ OPENAI_API_KEY: "x", KEEP: "1" });
    await sandbox.spawnDuplexProcess({ command: "agent", cwd: "/workspace/repo", env: { OPENAI_API_KEY: undefined } });
    expect(calls(boxd, "streamExec")[0]!.params).toEqual({
      command: ["env", "-u", "OPENAI_API_KEY", "--", "agent"], cwd: "/workspace/repo", env: { KEEP: "1" },
    });
  });

  it("kill cancels the call and ends the output without an error", async () => {
    const { boxd, sandbox } = await created();
    const child = await sandbox.spawnDuplexProcess({ command: "sleep", args: ["60"] });
    const stdout = text(child.stdout);
    await child.kill("SIGKILL");
    expect(boxd.streams[0]!.closed).toBe(true);
    expect(await child.exited).toEqual({ code: null, signal: "SIGKILL" });
    expect(await stdout).toBe("");
  });

  it("reports a lost stream as an error when nobody killed the process", async () => {
    const { boxd, sandbox } = await created();
    const child = await sandbox.spawnDuplexProcess({ command: "sleep", args: ["60"] });
    boxd.streams[0]!.fail(new Error("connection reset"));
    await expect(child.exited).rejects.toThrow("connection reset");
  });

  it("destroy kills open processes before it deletes the machine", async () => {
    const { boxd, sandbox } = await created();
    const child = await sandbox.spawnDuplexProcess({ command: "sleep", args: ["60"] });
    await sandbox.destroy();
    expect(boxd.streams[0]!.closed).toBe(true);
    expect(await child.exited).toEqual({ code: null, signal: "SIGKILL" });
  });
});

describe("destroy", () => {
  it("deletes the machine by id once, then refuses further calls", async () => {
    const { boxd, sandbox } = await created();
    await sandbox.destroy();
    await sandbox.destroy();
    expect(calls(boxd, "delete")).toEqual([{ method: "delete", id: "machine-1" }]);
    expect(boxd.closed).toBe(1);
    await expect(sandbox.exec("true")).rejects.toThrow("boxd sandbox has been destroyed");
  });

  it("treats a machine that is already gone as destroyed", async () => {
    const { boxd, sandbox } = await created();
    boxd.failDelete = new FakeNotFoundError("machine not found");
    await expect(sandbox.destroy()).resolves.toBeUndefined();
    await expect(sandbox.readFile("x")).rejects.toThrow("destroyed");
  });

  it("surfaces other delete failures so a retry can follow", async () => {
    const { boxd, sandbox } = await created();
    boxd.failDelete = new Error("rate limited");
    await expect(sandbox.destroy()).rejects.toThrow("boxd delete failed: rate limited");
    expect(boxd.closed).toBe(0);
    boxd.failDelete = undefined;
    await sandbox.destroy();
    expect(calls(boxd, "delete")).toHaveLength(2);
  });
});
