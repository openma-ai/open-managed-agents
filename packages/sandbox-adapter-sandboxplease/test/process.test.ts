import { existsSync, mkdtempSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { SandboxPleaseSandbox } from "../src/index";
import { localExec, localSandbox, readAll } from "./local-shell";

function runtime(exec = localExec) {
  const { client, sandbox } = localSandbox(exec);
  const root = mkdtempSync(join(tmpdir(), "oma-sandboxplease-"));
  return { sandbox: new SandboxPleaseSandbox(client, sandbox, root), root };
}

function recording() {
  const dirs: string[] = [];
  const exec: typeof localExec = (cmd, options) => {
    const dir = /\/tmp\/oma-processes\/[0-9a-f-]{36}/u.exec(cmd)?.[0];
    if (dir && !dirs.includes(dir)) dirs.push(dir);
    return localExec(cmd, options);
  };
  return { exec, dirs };
}

function alive(pid: number): boolean {
  try {
    return !/^\d+ \(.*\) Z/su.test(readFileSync(`/proc/${pid}/stat`, "utf8"));
  } catch {
    return false;
  }
}

async function until(check: () => boolean) {
  for (let i = 0; i < 50 && !check(); i++) await new Promise((resolve) => setTimeout(resolve, 100));
  return check();
}

async function write(stdin: WritableStream<Uint8Array>, text: string) {
  const writer = stdin.getWriter();
  await writer.write(new TextEncoder().encode(text));
  writer.releaseLock();
}

describe.skipIf(process.platform !== "linux")("SandboxPlease live processes", () => {
  it("carries stdin, stdout and stderr of a duplex process and reports its exit code", async () => {
    const { sandbox } = runtime();
    const proc = await sandbox.spawnDuplexProcess({
      command: "/bin/sh",
      args: ["-c", 'while IFS= read -r line; do echo "out:$line"; echo "err:$line" >&2; done; exit 3'],
    });
    const stdout = readAll(proc.stdout);
    const stderr = readAll(proc.stderr);
    await write(proc.stdin, "one\n");
    await write(proc.stdin, "dé ✓\n");
    await proc.stdin.close();
    expect(await proc.exited).toEqual({ code: 3, signal: null });
    expect(await stdout).toBe("out:one\nout:dé ✓\n");
    expect(await stderr).toBe("err:one\nerr:dé ✓\n");
  }, 20_000);

  it("passes cwd and env, and unsets variables given as undefined", async () => {
    const { sandbox, root } = runtime();
    await sandbox.setEnvVars({ SESSION_VALUE: "session", DROPPED: "set" });
    const proc = await sandbox.spawnDuplexProcess({
      command: "/bin/sh",
      args: ["-c", 'printf "%s|%s|%s|%s" "$PWD" "$SESSION_VALUE" "$SPEC_VALUE" "${DROPPED-unset}"'],
      cwd: root,
      env: { SPEC_VALUE: "spec", DROPPED: undefined },
    });
    const stdout = readAll(proc.stdout);
    await proc.stdin.close();
    expect(await proc.exited).toEqual({ code: 0, signal: null });
    expect(await stdout).toBe(`${root}|session|spec|unset`);
  }, 20_000);

  it("kills a duplex process with the requested signal", async () => {
    const { sandbox } = runtime();
    const proc = await sandbox.spawnDuplexProcess({ command: "/bin/sleep", args: ["1000"] });
    await proc.kill("SIGTERM");
    expect(await proc.exited).toEqual({ code: null, signal: "SIGTERM" });
  }, 20_000);

  it("kills the whole process group, so grandchildren die too", async () => {
    const { sandbox, root } = runtime();
    const proc = await sandbox.spawnDuplexProcess({
      command: "/bin/sh",
      args: ["-c", `sleep 1000 & echo $! > ${root}/grandchild; wait`],
    });
    expect(await until(() => existsSync(join(root, "grandchild")))).toBe(true);
    const grandchild = Number(readFileSync(join(root, "grandchild"), "utf8"));
    expect(alive(grandchild)).toBe(true);
    await proc.kill("SIGTERM");
    expect(await proc.exited).toEqual({ code: null, signal: "SIGTERM" });
    expect(await until(() => !alive(grandchild))).toBe(true);
  }, 20_000);

  it("keeps the process directory private and removes it once the output is read", async () => {
    const { exec, dirs } = recording();
    const { sandbox } = runtime(exec);
    const proc = await sandbox.spawnDuplexProcess({ command: "/bin/cat" });
    const stdout = readAll(proc.stdout);
    expect(statSync(dirs[0]!).mode & 0o777).toBe(0o700);
    expect(statSync(`${dirs[0]}/out`).mode & 0o777).toBe(0o600);
    await write(proc.stdin, "bye\n");
    await proc.stdin.close();
    expect(await proc.exited).toEqual({ code: 0, signal: null });
    expect(await stdout).toBe("bye\n");
    expect(await until(() => !existsSync(dirs[0]!))).toBe(true);
  }, 20_000);

  it("drains output left unread when the follow stream ends with an error status", async () => {
    let cut = false;
    const failing: typeof localExec = async (cmd, options = {}) => {
      if (!cut && cmd.includes(" -f --pid=")) {
        cut = true;
        await new Promise((resolve) => setTimeout(resolve, 1_000));
        return { stdout: "", stderr: "", exitCode: 124 };
      }
      return localExec(cmd, options);
    };
    const { sandbox } = runtime(failing);
    const proc = await sandbox.spawnDuplexProcess({ command: "/bin/sh", args: ["-c", "echo first; echo late >&2"] });
    const stdout = readAll(proc.stdout);
    const stderr = readAll(proc.stderr);
    await proc.stdin.close();
    expect(await proc.exited).toEqual({ code: 0, signal: null });
    expect(cut).toBe(true);
    expect(await stdout).toBe("first\n");
    expect(await stderr).toBe("late\n");
  }, 20_000);

  it("resumes output from the received offset when the output stream ends early", async () => {
    let cut = false;
    const flaky: typeof localExec = async (cmd, options = {}) => {
      if (!cut && cmd.startsWith("tail ")) {
        cut = true;
        await localExec(cmd, { ...options, timeout: 1 });
        throw new Error("stream closed");
      }
      return localExec(cmd, options);
    };
    const { sandbox } = runtime(flaky);
    const proc = await sandbox.spawnDuplexProcess({
      command: "/bin/sh",
      args: ["-c", "echo first; sleep 2; echo second"],
    });
    const stdout = readAll(proc.stdout);
    expect(await proc.exited).toEqual({ code: 0, signal: null });
    expect(cut).toBe(true);
    expect(await stdout).toBe("first\nsecond\n");
  }, 20_000);

  it("starts a managed process with only the given environment", async () => {
    const { sandbox, root } = runtime();
    await sandbox.setEnvVars({ SESSION_SECRET: "must-not-leak" });
    const handle = await sandbox.startManagedProcess({
      command: "/bin/sh",
      args: ["-c", `env > ${root}/env.txt`],
      env: { WORKER_TOKEN: "w" },
    });
    for (let i = 0; i < 100 && await handle.getStatus() === "running"; i++) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    expect(await handle.getStatus()).toBe("completed");
    const env = readFileSync(join(root, "env.txt"), "utf8");
    expect(env).toContain("WORKER_TOKEN=w");
    expect(env).not.toContain("SESSION_SECRET");
  }, 20_000);

  it("starts a background process with logs and status", async () => {
    const { exec, dirs } = recording();
    const { sandbox } = runtime(exec);
    const handle = await sandbox.startProcess("echo started; echo warn >&2; exit 4");
    for (let i = 0; i < 50 && await handle.getStatus() === "running"; i++) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    expect(await handle.getStatus()).toBe("failed");
    expect(await handle.getLogs()).toEqual({ stdout: "started\n", stderr: "warn\n" });
    expect(existsSync(dirs[0]!)).toBe(false);
    expect(await handle.getStatus()).toBe("failed");
    expect(await handle.getLogs()).toEqual({ stdout: "started\n", stderr: "warn\n" });
  }, 20_000);
});
