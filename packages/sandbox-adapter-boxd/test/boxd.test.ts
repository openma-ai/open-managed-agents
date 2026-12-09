import { describe, expect, it, vi } from "vitest";
import { parseExecResult, SandboxGoneError } from "@open-managed-agents/sandbox";
import {
  BoxdSandbox,
  commandMatchesPrefix,
  createBoxdSandboxFactory,
  labelValue,
  labelsFromEnvironment,
  optionsFromEnvironment,
  runtimeStatusOf,
  wakeMachine,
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
      labels: {
        team: "agents", "oma-managed": "true", "oma-session-id": "sess_01ABC", "oma-allocation-id": "alloc-7",
        "oma-machine": expect.stringMatching(/^oma-[0-9a-f]{12}$/u),
      },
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

  it("leaves out Session labels that trim to nothing", async () => {
    const boxd = fakeBoxd();
    await createBoxdSandboxFactory(async () => boxd.sdk)({ ...ctx, sessionId: "///", allocationId: "::" }, env);
    const create = calls(boxd, "create")[0]!.params as { name: string; labels: unknown };
    expect(create.labels).toEqual({ "oma-managed": "true", "oma-machine": create.name });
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

  it("matches a command secret's prefix only at a word boundary", async () => {
    const { boxd, sandbox } = await created();
    sandbox.registerCommandSecrets("gh", { GH_TOKEN: "placeholder" });
    await sandbox.exec("gh-other --version");
    await sandbox.exec("gh");
    await sandbox.exec("gh\tpr list");
    expect(calls(boxd, "exec").map((call) => (call.params as { env: unknown }).env))
      .toEqual([{}, { GH_TOKEN: "placeholder" }, { GH_TOKEN: "placeholder" }]);
  });

  it.each([
    ["gh pr list", "gh", true],
    ["gh", "gh", true],
    ["gh-other", "gh", false],
    ["ghx", "gh", false],
    ["git push", "gh", false],
    ["git push origin", "git push ", true],
    ["anything", "", true],
  ])("commandMatchesPrefix(%j, %j) is %s", (command, prefix, expected) => {
    expect(commandMatchesPrefix(command, prefix)).toBe(expected);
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

  it("reports a machine that is gone as a lost sandbox", async () => {
    const { boxd, sandbox } = await created();
    boxd.execResults.push(new FakeNotFoundError("machine not found"));
    const error = await sandbox.exec("true").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(SandboxGoneError);
    expect((error as Error).message).toBe("boxd exec failed: machine not found");
    boxd.execResults.push(new FakeNotFoundError("machine not found"));
    await expect(sandbox.execRaw("true")).rejects.toBeInstanceOf(SandboxGoneError);
    const client = new boxd.sdk.Boxd({ apiKey: "k" });
    client.machines.files.upload = async () => { throw new FakeNotFoundError("machine not found"); };
    await expect(sandbox.writeFile("a.txt", "x")).rejects.toBeInstanceOf(SandboxGoneError);
  });

  it("keeps other failures plain errors", async () => {
    const { boxd, sandbox } = await created();
    boxd.execResults.push(new Error("unavailable"));
    const error = await sandbox.exec("true").catch((e: unknown) => e);
    expect(error).not.toBeInstanceOf(SandboxGoneError);
    expect((error as Error).message).toBe("boxd exec failed: unavailable");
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

describe("raw exec", () => {
  it("returns the exit code and separate output", async () => {
    const { boxd, sandbox } = await created();
    sandbox.registerCommandSecrets("gh", { GH_TOKEN: "placeholder" });
    // The real SDK's result has more fields (success); only these three come back.
    boxd.execResults.push({ stdout: "out", stderr: "err", exitCode: 3, success: false } as never);
    expect(await sandbox.execRaw("gh api user", { timeoutMs: 7000 })).toStrictEqual({ stdout: "out", stderr: "err", exitCode: 3 });
    expect(calls(boxd, "exec")[0]!.params).toEqual({
      command: "gh api user", cwd: "/workspace", env: { GH_TOKEN: "placeholder" }, timeout: 7000,
    });
    await sandbox.execRaw("true");
    expect((calls(boxd, "exec")[1]!.params as { timeout: number }).timeout).toBe(120_000);
  });

  it("throws when the call fails", async () => {
    const { boxd, sandbox } = await created();
    boxd.execResults.push(new Error("unavailable"));
    await expect(sandbox.execRaw("true")).rejects.toThrow("boxd exec failed: unavailable");
  });

  it("streams stdin into the command and collects its output", async () => {
    const { boxd, sandbox } = await created();
    const result = sandbox.execRaw("cat > f && wc -c < f", { stdin: "héllo" });
    await vi.waitFor(() => expect(boxd.streams).toHaveLength(1));
    const stream = boxd.streams[0]!;
    expect(calls(boxd, "streamExec")[0]!.params).toEqual({
      command: ["/bin/sh", "-c", "cat > f && wc -c < f"], cwd: "/workspace", env: {},
    });
    expect(new TextDecoder().decode(stream.written[0])).toBe("héllo");
    expect(stream.ended).toBe(true);
    stream.stdout.push(new TextEncoder().encode("6\n"));
    stream.stderr.push(new TextEncoder().encode("warn"));
    stream.exit(0);
    expect(await result).toEqual({ stdout: "6\n", stderr: "warn", exitCode: 0 });
  });

  it("cancels a stdin command at its deadline", async () => {
    vi.useFakeTimers();
    try {
      const { boxd, sandbox } = await created();
      const result = sandbox.execRaw("sleep 60", { stdin: "", timeoutMs: 2000 });
      const settled = expect(result).rejects.toThrow("boxd exec failed: exec timed out after 2000ms");
      await vi.advanceTimersByTimeAsync(2000);
      await settled;
      expect(boxd.streams[0]!.closed).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("refuses calls after destroy", async () => {
    const { sandbox } = await created();
    await sandbox.destroy();
    await expect(sandbox.execRaw("true")).rejects.toThrow("destroyed");
  });
});

describe("managed processes", () => {
  it("launches argv under env -i over the duplex channel, without Session env", async () => {
    const { boxd, sandbox } = await created();
    await sandbox.setEnvVars({ SESSION_SECRET: "x" });
    const handle = await sandbox.startManagedProcess({
      command: "/usr/local/bin/worker", args: ["--once"], env: { WORK_ID: "w1" }, cwd: "/workspace/job",
    });
    const params = calls(boxd, "streamExec")[0]!.params as { command: string[]; cwd: string; env: Record<string, string> };
    expect(params.command).toEqual(["/usr/bin/env", "-i", "--", "WORK_ID=w1", "/usr/local/bin/worker", "--once"]);
    expect(params.cwd).toBe("/workspace/job");
    // The Session env still reaches `env` itself, which -i clears before the worker starts.
    expect(params.env).toEqual({ SESSION_SECRET: "x" });
    expect(handle.id).toMatch(/^boxd_/u);
    expect(await handle.getStatus()).toBe("running");
    boxd.streams[0]!.exit(0);
    await vi.waitFor(async () => expect(await handle.getStatus()).toBe("completed"));
  });

  it("rejects a relative executable", async () => {
    const { sandbox } = await created();
    await expect(sandbox.startManagedProcess({ command: "worker", env: {} })).rejects.toThrow("absolute executable");
  });
});

describe("runtime port", () => {
  it("names the machine and declares memory suspend without checkpoints or lease", async () => {
    const { sandbox } = await created();
    expect(sandbox.runtimeHandle()).toEqual({ provider: "boxd", runtimeId: "machine-1" });
    expect(sandbox.runtimeCapabilities()).toEqual({ lease: false, suspend: ["memory"], checkpoint: [] });
    await expect(sandbox.renewLease()).resolves.toBeUndefined();
    await expect(sandbox.checkpoint()).rejects.toThrow("no portable checkpoint");
  });

  it.each([
    ["running", "running"],
    ["suspended", "suspended"],
    ["hibernated", "suspended"],
    ["stopped", "stopped"],
    ["failed", "stopped"],
    ["destroyed", "stopped"],
    ["starting", "unknown"],
  ])("maps machine status %s to %s", (status, expected) => {
    expect(runtimeStatusOf(status)).toBe(expected);
  });

  it("reads status from the machine, and a missing or destroyed one is stopped", async () => {
    const { boxd, sandbox } = await created();
    expect(await sandbox.status()).toBe("running");
    boxd.machines.get("machine-1")!.status = "hibernated";
    expect(await sandbox.status()).toBe("suspended");
    boxd.failGet = new Error("unavailable");
    await expect(sandbox.status()).rejects.toThrow("boxd get failed: unavailable");
    boxd.failGet = undefined;
    boxd.machines.delete("machine-1");
    expect(await sandbox.status()).toBe("stopped");
    boxd.machines.set("machine-1", { id: "machine-1", name: "m", status: "running", labels: {}, createdAt: null });
    await sandbox.destroy();
    expect(await sandbox.status()).toBe("stopped");
  });

  it("suspends by hibernating and resumes by waking the same machine", async () => {
    const { boxd, sandbox } = await created();
    const checkpoint = await sandbox.suspend({ kind: "memory" });
    expect(checkpoint).toEqual({ provider: "boxd", checkpointId: "machine-1", sourceRuntimeId: "machine-1", kind: "memory", scope: "runtime" });
    expect(calls(boxd, "hibernate")).toEqual([{ method: "hibernate", id: "machine-1" }]);
    boxd.machines.get("machine-1")!.status = "hibernated";
    await sandbox.resume(checkpoint);
    expect(boxd.machines.get("machine-1")!.status).toBe("running");
    expect(calls(boxd, "wake")).toEqual([{ method: "wake", id: "machine-1" }]);
  });

  it("refuses a filesystem suspend, a failed hibernate and a foreign checkpoint", async () => {
    const { boxd, sandbox } = await created();
    await expect(sandbox.suspend({ kind: "filesystem" })).rejects.toThrow("suspend with memory, not filesystem");
    boxd.failHibernate = new Error("conflict");
    await expect(sandbox.suspend({ kind: "memory" })).rejects.toThrow("boxd hibernate failed: conflict");
    await expect(sandbox.resume({ provider: "e2b", checkpointId: "x", sourceRuntimeId: "machine-1", kind: "memory", scope: "runtime" }))
      .rejects.toThrow("can only resume its own suspend");
    await expect(sandbox.resume({ provider: "boxd", checkpointId: "x", sourceRuntimeId: "machine-9", kind: "memory", scope: "runtime" }))
      .rejects.toThrow("can only resume its own suspend");
  });
});

describe("wakeMachine", () => {
  const machine = (status: string) => ({ id: "machine-1", name: "m", status, labels: {}, createdAt: null });

  it.each([
    ["hibernated", ["wake", "waitUntilReady"]],
    ["suspended", ["wake", "waitUntilReady"]],
    ["stopped", ["start", "waitUntilReady"]],
    ["starting", ["waitUntilReady"]],
    ["running", []],
  ])("brings a %s machine to running with %j", async (status, expected) => {
    const boxd = fakeBoxd();
    const client = new boxd.sdk.Boxd({ apiKey: "k" });
    boxd.machines.set("machine-1", machine(status));
    await wakeMachine(client, machine(status), 3000);
    expect(boxd.calls.map((call) => call.method)).toEqual(expected);
    expect(boxd.machines.get("machine-1")!.status).toBe("running");
  });

  it("names the machine when it does not wake", async () => {
    const boxd = fakeBoxd();
    boxd.failWake = new Error("capacity");
    await expect(wakeMachine(new boxd.sdk.Boxd({ apiKey: "k" }), machine("hibernated"), 3000))
      .rejects.toThrow("boxd machine machine-1 did not wake: capacity");
  });
});

describe("failure edges", () => {
  it("reports non-Error failures and joins output after a trailing newline", async () => {
    const { boxd, sandbox } = await created();
    const client = new boxd.sdk.Boxd({ apiKey: "k" });
    const exec = client.machines.exec;
    client.machines.exec = async () => { throw "plain failure"; };
    await expect(sandbox.exec("true")).rejects.toThrow("boxd exec failed: plain failure");
    client.machines.exec = exec;
    boxd.execResults.push({ stdout: "out\n", stderr: "err", exitCode: 0 });
    expect(await sandbox.exec("x")).toBe("out\nerr");
  });

  it("names the path when a write fails", async () => {
    const { boxd, sandbox } = await created();
    const client = new boxd.sdk.Boxd({ apiKey: "k" });
    client.machines.files.upload = async () => { throw new Error("disk full"); };
    await expect(sandbox.writeFile("a.txt", "x")).rejects.toThrow("boxd writeFile /workspace/a.txt failed: disk full");
  });

  it("rejects duplex env names a shell cannot export", async () => {
    const { sandbox } = await created();
    await expect(sandbox.spawnDuplexProcess({ command: "x", env: { "BAD-NAME": "1" } })).rejects.toThrow("Invalid environment variable name");
  });

  it("closes the stream when stdin aborts and stops reading when stdout is cancelled", async () => {
    const { boxd, sandbox } = await created();
    const child = await sandbox.spawnDuplexProcess({ command: "cat" });
    await child.stdin.abort();
    expect(boxd.streams[0]!.ended).toBe(true);
    await child.stdout.cancel();
    boxd.streams[0]!.exit(0);
    expect(await child.exited).toEqual({ code: 0, signal: null });
  });

  it("destroy still deletes when a kill or the client close fails", async () => {
    const { boxd, sandbox } = await created();
    await sandbox.spawnDuplexProcess({ command: "sleep", args: ["60"] });
    boxd.streams[0]!.stream.close = () => { throw new Error("already closed"); };
    boxd.failClose = new Error("close failed");
    await expect(sandbox.destroy()).resolves.toBeUndefined();
    expect(boxd.closed).toBe(1);
    expect(calls(boxd, "delete")).toEqual([{ method: "delete", id: "machine-1" }]);
  });

  it("ignores a failing client close after a failed create or a refused size", async () => {
    const boxd = fakeBoxd();
    boxd.sdk.Boxd = class {
      machines = { create: async () => { throw new Error("invalid API key"); } };
      async close() { throw new Error("close failed"); }
    } as unknown as BoxdSdkModule["Boxd"];
    const factory = createBoxdSandboxFactory(async () => boxd.sdk);
    await expect(factory(ctx, env)).rejects.toThrow("boxd create failed: invalid API key");
    await expect(factory(ctx, { ...env, BOXD_SNAPSHOT: "base", BOXD_VCPU: "2" })).rejects.toThrow("BOXD_VCPU cannot be combined");
  });
});
