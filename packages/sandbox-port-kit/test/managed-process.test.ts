import { describe, expect, it } from "vitest";
import type {
  SandboxDuplexProcess,
  SandboxDuplexProcessPort,
  SandboxDuplexProcessSpec,
} from "@open-managed-agents/sandbox";

import { buildCleanEnvArgv, startManagedProcessViaDuplex } from "../src/managed-process";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function fakeDuplexPort() {
  const specs: SandboxDuplexProcessSpec[] = [];
  const signals: Array<"SIGTERM" | "SIGKILL" | undefined> = [];
  let stdinClosed = false;
  let stdoutPulled = 0;
  let stderrPulled = 0;
  const exit = deferred<{ code: number | null; signal: string | null }>();

  const port: SandboxDuplexProcessPort = {
    async spawnDuplexProcess(spec) {
      specs.push(spec);
      const proc: SandboxDuplexProcess = {
        stdin: new WritableStream<Uint8Array>({
          close() {
            stdinClosed = true;
          },
        }),
        stdout: new ReadableStream<Uint8Array>({
          pull(controller) {
            stdoutPulled += 1;
            if (stdoutPulled === 1) controller.enqueue(new Uint8Array([1, 2, 3]));
            else controller.close();
          },
        }),
        stderr: new ReadableStream<Uint8Array>({
          pull(controller) {
            stderrPulled += 1;
            if (stderrPulled === 1) controller.enqueue(new Uint8Array([4, 5]));
            else controller.close();
          },
        }),
        async kill(signal) {
          signals.push(signal);
        },
        exited: exit.promise,
      };
      return proc;
    },
  };

  return {
    port,
    specs,
    signals,
    exit,
    get stdinClosed() { return stdinClosed; },
    get stdoutPulled() { return stdoutPulled; },
    get stderrPulled() { return stderrPulled; },
  };
}

describe("buildCleanEnvArgv", () => {
  it("builds a /usr/bin/env -i -- argv without shell interpolation", () => {
    expect(buildCleanEnvArgv({
      command: "/usr/local/bin/node",
      args: ["/opt/worker.js", "--flag", "$(whoami)"],
      env: { WORK_TOKEN: "tok_123", NODE_ENV: "production" },
      cwd: "/workspace",
    })).toEqual({
      command: "/usr/bin/env",
      args: [
        "-i",
        "--",
        "WORK_TOKEN=tok_123",
        "NODE_ENV=production",
        "/usr/local/bin/node",
        "/opt/worker.js",
        "--flag",
        "$(whoami)",
      ],
      cwd: "/workspace",
    });
  });

  it("rejects unsafe command paths, env keys, NUL bytes, and empty cwd", () => {
    expect(() => buildCleanEnvArgv({ command: "node", env: {} })).toThrow(/absolute executable/);
    expect(() => buildCleanEnvArgv({ command: "/bin/sh\0", env: {} })).toThrow(/absolute executable/);
    expect(() => buildCleanEnvArgv({ command: "/opt/a=b/node", env: {} })).toThrow(/cannot contain '='/);
    expect(() => buildCleanEnvArgv({ command: "/bin/true", env: { "BAD-KEY": "1" } })).toThrow(/environment/);
    expect(() => buildCleanEnvArgv({ command: "/bin/true", env: { OK: "a\0b" } })).toThrow(/environment/);
    expect(() => buildCleanEnvArgv({ command: "/bin/true", args: ["ok", "bad\0"], env: {} })).toThrow(/argv/);
    expect(() => buildCleanEnvArgv({ command: "/bin/true", env: {}, cwd: "" })).toThrow(/cwd/);
    expect(() => buildCleanEnvArgv({ command: "/bin/true", env: {}, cwd: "/tmp\0" })).toThrow(/cwd/);
  });
});

describe("startManagedProcessViaDuplex", () => {
  it("tracks running -> completed, closes stdin, drains stdio, and forwards kill signals", async () => {
    const fake = fakeDuplexPort();
    const handle = await startManagedProcessViaDuplex(
      fake.port,
      { command: "/usr/bin/node", args: ["-v"], env: { FOO: "bar" } },
      { idPrefix: "boxd", defaultCwd: "/workspace" },
    );

    expect(handle.id).toMatch(/^boxd_/);
    expect(handle.pid).toBe(0);
    expect(fake.specs).toEqual([{
      command: "/usr/bin/env",
      args: ["-i", "--", "FOO=bar", "/usr/bin/node", "-v"],
      env: {},
      cwd: "/workspace",
    }]);
    expect(await handle.getStatus()).toBe("running");

    await handle.kill("SIGTERM");
    await handle.kill("SIGKILL");
    await handle.kill("SIGINT");
    expect(fake.signals).toEqual(["SIGTERM", "SIGKILL", "SIGTERM"]);

    fake.exit.resolve({ code: 0, signal: null });
    await Promise.resolve();
    await Promise.resolve();

    expect(await handle.getStatus()).toBe("completed");
    expect(fake.stdinClosed).toBe(true);
    expect(fake.stdoutPulled).toBeGreaterThanOrEqual(1);
    expect(fake.stderrPulled).toBeGreaterThanOrEqual(1);
  });

  it("marks nonzero exit, signal exit, and exited rejection as failed", async () => {
    const nonzero = fakeDuplexPort();
    const h1 = await startManagedProcessViaDuplex(nonzero.port, { command: "/bin/false", env: {} });
    nonzero.exit.resolve({ code: 1, signal: null });
    await Promise.resolve();
    await Promise.resolve();
    expect(await h1.getStatus()).toBe("failed");

    const signaled = fakeDuplexPort();
    const h2 = await startManagedProcessViaDuplex(signaled.port, { command: "/bin/sleep", args: ["60"], env: {} });
    signaled.exit.resolve({ code: 0, signal: "SIGKILL" });
    await Promise.resolve();
    await Promise.resolve();
    expect(await h2.getStatus()).toBe("failed");

    const rejected = fakeDuplexPort();
    const h3 = await startManagedProcessViaDuplex(rejected.port, { command: "/bin/true", env: {} });
    rejected.exit.reject(new Error("transport closed"));
    await Promise.resolve();
    await Promise.resolve();
    expect(await h3.getStatus()).toBe("failed");
  });
});
