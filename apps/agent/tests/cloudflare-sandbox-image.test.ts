import { afterEach, describe, expect, it } from "vitest";

import {
  CloudflareSandbox,
  resolveCloudflareSandboxNamespace,
  setCloudflareSandboxForTest as setSandboxForTest,
} from "../src/runtime/sandbox";
import { createCloudflareSessionSandbox } from "../src/runtime/cloudflare-session-sandbox";
import { workspaceRootOf } from "@open-managed-agents/sandbox";

afterEach(() => setSandboxForTest(undefined));

function recordingSandbox() {
  const calls: Array<{ op: string; command: string; options: Record<string, unknown> }> = [];
  setSandboxForTest({
    async exec(command: string, options: Record<string, unknown>) {
      calls.push({ op: "exec", command, options });
      return { stdout: "out", stderr: "", exitCode: 0, success: true };
    },
    async startProcess(command: string, options: Record<string, unknown>) {
      calls.push({ op: "startProcess", command, options });
      return { id: "p1", pid: 1, kill: async () => {}, getLogs: async () => ({}), getStatus: async () => "running" };
    },
  });
  return calls;
}

describe("CloudflareSandbox catalog image", () => {
  it("uses the default SANDBOX namespace and /workspace without an image", async () => {
    const calls = recordingSandbox();
    const sandbox = new CloudflareSandbox({ SANDBOX: { name: "default" } } as never, "sess-default");
    expect(await sandbox.resolveWorkspaceRoot()).toBe("/workspace");
    expect(await sandbox.exec("pwd")).toBe("exit=0\nout");
    expect(calls[0]!.options).not.toHaveProperty("cwd");
  });

  it("runs exec, background processes, file I/O, backups, and duplex processes in the catalog workdir", async () => {
    const calls = recordingSandbox();
    const fileCalls: Array<{ op: string; path: string }> = [];
    const backupDirs: string[] = [];
    const duplexCwds: Array<string | undefined> = [];
    setSandboxForTest({
      async exec(command: string, options: Record<string, unknown>) {
        calls.push({ op: "exec", command, options });
        return { stdout: "out", stderr: "", exitCode: 0, success: true };
      },
      async startProcess(command: string, options: Record<string, unknown>) {
        calls.push({ op: "startProcess", command, options });
        return { id: "p1", pid: 1, kill: async () => {}, getLogs: async () => ({}), getStatus: async () => "running" };
      },
      async readFile(path: string) {
        fileCalls.push({ op: "readFile", path });
        return { content: "ok", success: true };
      },
      async writeFile(path: string) {
        fileCalls.push({ op: "writeFile", path });
        return { success: true };
      },
      async createBackup(options: { dir: string }) {
        backupDirs.push(options.dir);
        return { id: "b1", dir: options.dir };
      },
      async spawnDuplex(spec: { cwd?: string }) {
        duplexCwds.push(spec.cwd);
        return {
          stdin: Promise.resolve(new WritableStream()),
          stdout: Promise.resolve(new ReadableStream({ start(c) { c.close(); } })),
          stderr: Promise.resolve(new ReadableStream({ start(c) { c.close(); } })),
          wait: async () => 0,
          kill: async () => {},
        };
      },
    });
    const sandbox = new CloudflareSandbox(
      { SANDBOX: {}, SANDBOX_FIX_GIT: {} } as never,
      "sess-task",
      { alias: "fix-git", binding: "SANDBOX_FIX_GIT", workdir: "/app" },
    );
    expect(await sandbox.resolveWorkspaceRoot()).toBe("/app");
    await sandbox.exec("bash /tests/test.sh", 1000);
    await sandbox.startProcess("sleep 1");
    await sandbox.readFile("README.md");
    await sandbox.writeFile("out.txt", "hello");
    await sandbox.writeFileBytes("bin.dat", new Uint8Array([1, 2]));
    await sandbox.readFile("/oma/skills/s/1/SKILL.md");
    await sandbox.createWorkspaceBackup({ ttlSec: 60 });
    await sandbox.spawnDuplexProcess({ command: "agent" });
    expect(calls.map((call) => call.options.cwd)).toEqual(["/app", "/app"]);
    expect(fileCalls).toEqual([
      { op: "readFile", path: "/app/README.md" },
      { op: "writeFile", path: "/app/out.txt" },
      { op: "writeFile", path: "/app/bin.dat" },
      { op: "readFile", path: "/oma/skills/s/1/SKILL.md" },
    ]);
    expect(backupDirs).toEqual(["/app"]);
    expect(duplexCwds).toEqual(["/app"]);
  });

  it("selects the container namespace of the alias", () => {
    const task = { name: "task" };
    const env = { SANDBOX: { name: "default" }, SANDBOX_FIX_GIT: task } as never;
    expect(resolveCloudflareSandboxNamespace(env, null)).toEqual({ name: "default" });
    expect(resolveCloudflareSandboxNamespace(env, { alias: "fix-git", binding: "SANDBOX_FIX_GIT" })).toBe(task);
  });

  it("fails explicitly instead of falling back to the default container", async () => {
    const env = { SANDBOX: {} } as never;
    expect(() => resolveCloudflareSandboxNamespace(env, { alias: "fix-git", binding: "SANDBOX_FIX_GIT" }))
      .toThrow(/needs container binding SANDBOX_FIX_GIT, which this agent worker does not declare/);
    expect(() => resolveCloudflareSandboxNamespace(env, { alias: "x", binding: "bad-name" }))
      .toThrow(/invalid container binding name/);
    expect(() => resolveCloudflareSandboxNamespace({ SANDBOX: {}, B: {} } as never, { alias: "x", binding: "B", workdir: "app" }))
      .toThrow(/invalid workdir/);
    // No test override: the real namespace lookup must fail.
    const sandbox = new CloudflareSandbox(env, "sess-missing", { alias: "fix-git", binding: "SANDBOX_FIX_GIT" });
    await expect(sandbox.exec("true")).rejects.toThrow(/SANDBOX_FIX_GIT/);
  });

  it("exposes resolveWorkspaceRoot through createCloudflareSessionSandbox (PortsSessionSandbox)", async () => {
    const storage = { get: async () => undefined, put: async () => {}, delete: async () => false };
    const base = {
      env: { SANDBOX: {}, SANDBOX_FIX_GIT: {} } as never,
      sandboxId: "sess-ports",
      storage,
      session: () => ({ tenantId: "t1", environmentId: "e1", sessionId: "s1", agentId: null }),
      fence: () => undefined,
      relayToken: async () => "oma_sbx_unused",
      warn: () => {},
      idleTimer: { schedule: () => {}, cancel: () => {} },
    };
    const withImage = createCloudflareSessionSandbox({
      ...base,
      sandboxImage: { alias: "fix-git", binding: "SANDBOX_FIX_GIT", workdir: "/app" },
    });
    const withoutImage = createCloudflareSessionSandbox({
      ...base,
      sandboxImage: null,
    });
    expect(await workspaceRootOf(withImage)).toBe("/app");
    expect(await workspaceRootOf(withoutImage)).toBe("/workspace");
  });
});
