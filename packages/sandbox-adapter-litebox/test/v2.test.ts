import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SandboxGoneError, type SandboxPlan } from "@open-managed-agents/sandbox";

import {
  LITEBOX_DEFAULT_IMAGE,
  LITEBOX_PROVIDER,
  LiteBoxSandbox,
  type LiteBoxNativeBox,
  type LiteBoxRuntimeClient,
  type LiteBoxStreamExecution,
} from "../src/litebox";
import { createLiteBoxV2Adapter } from "../src/v2";

function makeStreamExecution(opts: {
  stdout?: string[];
  stderr?: string[];
  exitCode?: number;
  withSignal?: boolean;
  stdoutError?: Error;
  waitUntilKilled?: boolean;
} = {}): LiteBoxStreamExecution & {
  written: Buffer[];
  stdinClosed: boolean;
  killed: boolean;
  signaled: number[];
} {
  const written: Buffer[] = [];
  let stdinClosed = false;
  let killed = false;
  const signaled: number[] = [];
  const outChunks = [...(opts.stdout ?? ["ok\n"])];
  const errChunks = [...(opts.stderr ?? [])];
  let finishWait: ((r: { exitCode: number }) => void) | undefined;
  const waitPromise = opts.waitUntilKilled
    ? new Promise<{ exitCode: number }>((resolve) => { finishWait = resolve; })
    : Promise.resolve({ exitCode: opts.exitCode ?? 0 });

  return {
    written,
    get stdinClosed() { return stdinClosed; },
    get killed() { return killed; },
    signaled,
    stdin: async () => ({
      write: async (data: Buffer) => { written.push(data); },
      close: async () => { stdinClosed = true; },
    }),
    stdout: async () => ({
      next: async () => {
        if (opts.stdoutError) throw opts.stdoutError;
        return outChunks.length > 0 ? outChunks.shift()! : null;
      },
    }),
    stderr: async () => ({
      next: async () => (errChunks.length > 0 ? errChunks.shift()! : null),
    }),
    wait: () => waitPromise,
    kill: async () => { killed = true; finishWait?.({ exitCode: opts.exitCode ?? 137 }); },
    ...(opts.withSignal === false ? {} : { signal: async (sig: number) => { signaled.push(sig); finishWait?.({ exitCode: opts.exitCode ?? 143 }); } }),
  };
}

function makeFakeNativeBox(id = "box_1", name: string | null = "oma-box-1") {
  let running = true;
  let status = "running";
  const files = new Map<string, Uint8Array>();
  const executions: Array<ReturnType<typeof makeStreamExecution>> = [];
  const execCalls: Array<unknown[]> = [];

  const box: LiteBoxNativeBox = {
    id,
    name,
    info: vi.fn(async () => ({ id, name: name ?? undefined, state: { status, running } })),
    exec: vi.fn(async (...args: unknown[]) => {
      execCalls.push(args);
      const next = executions.shift();
      if (next) return next;
      const argv = Array.isArray(args[1]) ? (args[1] as string[]) : [];
      if (args[0] === "sh" && argv[1] === "pwd") {
        return makeStreamExecution({ stdout: ["/workspace\n"] });
      }
      return makeStreamExecution();
    }),
    start: vi.fn(async () => { running = true; status = "running"; }),
    stop: vi.fn(async () => { running = false; status = "stopped"; }),
    copyIn: vi.fn(async (hostPath: string, containerDest: string) => {
      files.set(containerDest, new Uint8Array(await fs.readFile(hostPath)));
    }),
    copyOut: vi.fn(async (containerSrc: string, hostDest: string) => {
      const data = files.get(containerSrc);
      if (!data) throw new Error(`no such file: ${containerSrc}`);
      await fs.writeFile(hostDest, data);
    }),
  };

  return {
    box,
    files,
    executions,
    execCalls,
    setState(r: boolean, s: string) { running = r; status = s; },
  };
}

function makeFakeClient(initial: Array<ReturnType<typeof makeFakeNativeBox>> = []) {
  const boxes = new Map<string, ReturnType<typeof makeFakeNativeBox>>(
    initial.map((b) => [b.box.id, b]),
  );
  let seq = initial.length;
  const createCalls: Array<{ options: Record<string, unknown>; name?: string | null }> = [];
  const removed: string[] = [];

  const client: LiteBoxRuntimeClient = {
    create: vi.fn(async (options: Record<string, unknown>, name?: string | null) => {
      createCalls.push({ options, name });
      const created = makeFakeNativeBox(`box_${++seq}`, name ?? null);
      boxes.set(created.box.id, created);
      return created.box;
    }),
    get: vi.fn(async (idOrName: string) => boxes.get(idOrName)?.box ?? null),
    remove: vi.fn(async (idOrName: string) => {
      if (!boxes.has(idOrName)) throw new Error("box not found");
      boxes.delete(idOrName);
      removed.push(idOrName);
    }),
    close: vi.fn(),
  };

  return { client, boxes, createCalls, removed };
}

const scope = { workspaceId: "ws_1", environmentId: "env_1", sessionId: "sess_1", workId: "work_1" };
const plan = (overrides: Partial<SandboxPlan> = {}): SandboxPlan => ({
  from: { image: LITEBOX_DEFAULT_IMAGE },
  egress: null,
  stores: [],
  outputs: { bindingId: "out_1", mountPath: "/mnt/session/outputs" },
  idleMs: 60_000,
  labels: { workspaceId: "ws_1", sessionId: "sess_1" },
  ...overrides,
});

const originalJailer = process.env.LITEBOX_JAILER;
afterEach(() => {
  if (originalJailer === undefined) delete process.env.LITEBOX_JAILER;
  else process.env.LITEBOX_JAILER = originalJailer;
  vi.restoreAllMocks();
});

describe("LiteBoxSandbox FullHarnessSandboxPort & createLiteBoxV2Adapter", () => {
  it("supports duplex stdio, startManagedProcess, runtime lifecycle, and error cases on LiteBoxSandbox", async () => {
    const fake = makeFakeNativeBox("box_1", "oma-1");
    const { client } = makeFakeClient([fake]);
    const sandbox = new LiteBoxSandbox({ native: { box: fake.box, client } });

    expect(sandbox.runtimeHandle()).toEqual({ provider: LITEBOX_PROVIDER, runtimeId: "box_1" });
    expect(sandbox.runtimeCapabilities()).toEqual({ lease: false, suspend: ["filesystem"], checkpoint: [] });
    expect(await sandbox.status()).toBe("running");
    await sandbox.renewLease();

    // Status variants (suspended & unknown)
    fake.setState(false, "stopped");
    expect(await sandbox.status()).toBe("suspended");
    fake.setState(false, "creating");
    expect(await sandbox.status()).toBe("unknown");
    fake.setState(true, "running");

    // suspend / resume / checkpoint
    await expect(sandbox.suspend({ kind: "memory" })).rejects.toThrow("filesystem suspension only");
    const cp = await sandbox.suspend({ kind: "filesystem" });
    expect(cp).toEqual({
      provider: LITEBOX_PROVIDER,
      checkpointId: "box_1",
      sourceRuntimeId: "box_1",
      kind: "filesystem",
      scope: "runtime",
    });
    await sandbox.resume(cp);
    expect(fake.box.start).toHaveBeenCalledOnce();
    await expect(sandbox.resume({ ...cp, provider: "other" })).rejects.toThrow("only resume its own");
    await expect(sandbox.checkpoint()).rejects.toThrow("does not support portable workspace checkpoints");

    // Duplex process with stdin, stdout, stderr, unset env, and exit code
    await sandbox.setEnvVars({ BASE: "1", REMOVE_ME: "x" });
    const exec1 = makeStreamExecution({ stdout: ["hello"], stderr: ["warn"], exitCode: 7 });
    fake.executions.push(exec1);
    const proc = await sandbox.spawnDuplexProcess({
      command: "node",
      args: ["-e", "1"],
      env: { EXTRA: "2", REMOVE_ME: undefined },
      cwd: "/workspace/sub",
    });
    const writer = proc.stdin.getWriter();
    await writer.write(new TextEncoder().encode("abc"));
    await writer.close();
    expect(Buffer.concat(exec1.written).toString()).toBe("abc");
    expect(exec1.stdinClosed).toBe(true);
    expect(await new Response(proc.stdout).text()).toBe("hello");
    expect(await new Response(proc.stderr).text()).toBe("warn");
    expect(await proc.exited).toEqual({ code: 7, signal: null });
    expect(await proc.confirmSandboxGone!()).toBe(false);
    expect(fake.execCalls[0]![0]).toBe("/usr/bin/env");
    expect(fake.execCalls[0]![1]).toEqual(["-u", "REMOVE_ME", "--", "node", "-e", "1"]);
    expect(fake.execCalls[0]![2]).toEqual([["BASE", "1"], ["EXTRA", "2"]]);

    // Invalid env key rejected + unset env without args
    await expect(sandbox.spawnDuplexProcess({ command: "echo", env: { "BAD=KEY": "1" } }))
      .rejects.toThrow("Invalid environment variable name");
    const execUnsetOnly = makeStreamExecution({ exitCode: 0 });
    fake.executions.push(execUnsetOnly);
    const pUnset = await sandbox.spawnDuplexProcess({ command: "env", env: { REMOVE_ME: undefined } });
    expect(await pUnset.exited).toEqual({ code: 0, signal: null });

    // Kill with SIGTERM (uses signal(15)) and SIGKILL / no-signal fallback (uses kill()) and stdin abort
    const execTerm = makeStreamExecution({ exitCode: 143, waitUntilKilled: true });
    fake.executions.push(execTerm);
    const pTerm = await sandbox.spawnDuplexProcess({ command: "sleep" });
    await pTerm.kill();
    expect(execTerm.signaled).toEqual([15]);
    expect(await pTerm.exited).toEqual({ code: null, signal: "SIGTERM" });

    const execKill = makeStreamExecution({ exitCode: 137, withSignal: false, waitUntilKilled: true });
    fake.executions.push(execKill);
    const pKill = await sandbox.spawnDuplexProcess({ command: "sleep" });
    await pKill.kill("SIGKILL");
    expect(execKill.killed).toBe(true);
    expect(await pKill.exited).toEqual({ code: null, signal: "SIGKILL" });

    const execAbort = makeStreamExecution({ stdoutError: new Error("stream broken") });
    fake.executions.push(execAbort);
    const pAbort = await sandbox.spawnDuplexProcess({ command: "sleep" });
    await expect(new Response(pAbort.stdout).text()).rejects.toThrow("stream broken");
    await pAbort.stdin.abort(new Error("abort"));
    expect(execAbort.killed).toBe(true);

    // startManagedProcess launches /usr/bin/env -i -- ... via duplex
    const execManaged = makeStreamExecution({ exitCode: 0 });
    fake.executions.push(execManaged);
    const managed = await sandbox.startManagedProcess({
      command: "/usr/local/bin/worker",
      args: ["--once"],
      env: { WORK_ID: "w1" },
    });
    expect(managed.id).toMatch(/^litebox_/);
    expect(fake.execCalls.at(-1)![0]).toBe("/usr/bin/env");
    expect(fake.execCalls.at(-1)![1]).toEqual(["-i", "--", "WORK_ID=w1", "/usr/local/bin/worker", "--once"]);
    await vi.waitFor(async () => expect(await managed.getStatus()).toBe("completed"));

    // execRaw with and without stdin
    fake.executions.push(makeStreamExecution({ stdout: ["raw"], stderr: ["err"], exitCode: 2 }));
    expect(await sandbox.execRaw("cat", { stdin: "hi", timeoutMs: 5_000 })).toEqual({ exitCode: 2, stdout: "raw", stderr: "err" });
    fake.executions.push(makeStreamExecution({ stdout: ["plain"], exitCode: 0 }));
    expect(await sandbox.execRaw("echo plain")).toEqual({ exitCode: 0, stdout: "plain", stderr: "" });

    // destroy removes native box, status becomes stopped, renewLease throws SandboxGoneError
    await sandbox.destroy();
    expect(await sandbox.status()).toBe("stopped");
    await expect(sandbox.renewLease()).rejects.toBeInstanceOf(SandboxGoneError);
    expect(client.remove).toHaveBeenCalledWith("box_1", true);

    // Non-native LiteBoxSandbox runtime capabilities, status, suspend rejection, missing _ensureBox
    const plain = new LiteBoxSandbox();
    expect(plain.runtimeCapabilities()).toEqual({ lease: false, suspend: [], checkpoint: [] });
    expect(await plain.status()).toBe("unknown");
    await expect(plain.suspend({ kind: "filesystem" })).rejects.toThrow("does not support suspension");
    await plain.destroy();
  });

  it("handles SimpleBox without _ensureBox and SimpleBox ready status", async () => {
    const fake = makeFakeNativeBox("box_s", "oma-s");
    vi.doMock("@boxlite-ai/boxlite", () => ({
      SimpleBox: class {
        exec = vi.fn(async (cmd?: string, args?: string[]) => ({
          exitCode: 0,
          stdout: cmd === "sh" && args?.[1] === "pwd" ? "/workspace\n" : "ok",
          stderr: "",
        }));
        copyIn = vi.fn(async () => {});
        copyOut = vi.fn(async () => {});
        stop = vi.fn(async () => {});
      },
    }));
    vi.resetModules();
    const fresh = await import("../src/litebox");
    const sb = new fresh.LiteBoxSandbox();
    await sb.exec("echo hi");
    expect(await sb.status()).toBe("running");
    await expect(sb.spawnDuplexProcess({ command: "echo" })).rejects.toThrow("requires a BoxLite native box");
    await sb.destroy();

    // With _ensureBox present on SimpleBox
    vi.doMock("@boxlite-ai/boxlite", () => ({
      SimpleBox: class {
        exec = vi.fn(async (cmd?: string, args?: string[]) => ({
          exitCode: 0,
          stdout: cmd === "sh" && args?.[1] === "pwd" ? "/workspace\n" : "ok",
          stderr: "",
        }));
        copyIn = vi.fn(async () => {});
        copyOut = vi.fn(async () => {});
        stop = vi.fn(async () => {});
        _ensureBox = vi.fn(async () => fake.box);
      },
    }));
    vi.resetModules();
    const fresh2 = await import("../src/litebox");
    const sb2 = new fresh2.LiteBoxSandbox();
    const proc = await sb2.spawnDuplexProcess({ command: "echo", args: ["hi"] });
    expect(await proc.exited).toEqual({ code: 0, signal: null });
    await sb2.destroy();
    vi.doUnmock("@boxlite-ai/boxlite");
    vi.resetModules();
  });

  it("implements the full Sandbox SDK v2 lifecycle, error paths, and vendor primitives", async () => {
    const scratchRoot = await fs.mkdtemp(join(tmpdir(), "oma-litebox-v2-"));
    try {
      const { client, boxes, createCalls, removed } = makeFakeClient();
      const adapter = createLiteBoxV2Adapter({
        client,
        cpus: 2,
        memoryMib: 1024,
        jailerEnabled: false,
        scratchRoot,
        channels: ["github.com"],
      });
      expect(adapter.name).toBe(LITEBOX_PROVIDER);
      expect(adapter.lifecycle.handle).toBe("changes");
      expect(adapter.lifecycle.maxLifetimeMs).toBeNull();
      expect(adapter.lifecycle.snapshotEnvironment).toBeUndefined();

      const signal = new AbortController().signal;

      // Environment snapshot -> gone
      expect(await adapter.lifecycle.acquire({
        scope,
        plan: plan({ from: { environmentSnapshot: { adapter: LITEBOX_PROVIDER, ref: "snap" } } }),
        signal,
      })).toBe("gone");

      // Acquire with limited egress
      const acquired = await adapter.lifecycle.acquire({
        scope,
        plan: plan({
          egress: {
            scope: { workspaceId: "ws_1", sessionId: "sess_1", generation: 1 },
            networking: { type: "limited", hosts: ["api.example.com"], packageSources: [], mcpHosts: [] },
            substitutions: [],
          },
        }),
        signal,
      });
      expect(acquired).not.toBe("gone");
      if (acquired === "gone") throw new Error("unexpected gone");
      expect(createCalls[0]!.options).toMatchObject({
        image: LITEBOX_DEFAULT_IMAGE,
        cpus: 2,
        memoryMib: 1024,
        autoRemove: false,
        detach: true,
        network: { outbound: { mode: "enabled", allowNet: ["api.example.com", "github.com"] } },
        security: { jailerEnabled: false },
      });

      // Acquire with open egress & default jailer
      const openAdapter = createLiteBoxV2Adapter({ client });
      const acquired2 = await openAdapter.lifecycle.acquire({
        scope,
        plan: plan({
          egress: {
            scope: { workspaceId: "ws_1", sessionId: "sess_1", generation: 1 },
            networking: { type: "unrestricted" },
            substitutions: [],
          },
        }),
        signal,
      });
      expect(acquired2).not.toBe("gone");
      expect(createCalls[1]!.options.network).toEqual({ mode: "enabled" });
      expect(createCalls[1]!.options).not.toHaveProperty("security");

      // Vendor primitives (and verify acquire probed pwd without cwd, then bootstrapped dirs from cwd "/")
      const fakeBox = boxes.get(acquired.handle.runtimeId)!;
      expect(fakeBox.execCalls[0]![6]).toBeNull();
      expect(fakeBox.execCalls[1]![6]).toBe("/");
      expect(adapter.vendor.sandboxIdentity!(acquired.runtime)).toBe(acquired.handle.runtimeId);
      expect(adapter.vendor.asSandboxPort!(acquired.runtime)).toBe(acquired.runtime);
      await adapter.vendor.setEnv(acquired.runtime, { K: "V" });
      fakeBox.executions.push(makeStreamExecution({ stdout: ["val"], exitCode: 0 }));
      expect(await adapter.vendor.exec(acquired.runtime, "echo $K")).toEqual({ exitCode: 0, stdout: "val", stderr: "" });
      await adapter.vendor.writeFile(acquired.runtime, "/workspace/f.txt", new TextEncoder().encode("data"));
      fakeBox.executions.push(makeStreamExecution({ exitCode: 0 }));
      expect(await adapter.vendor.readFile(acquired.runtime, "/workspace/f.txt")).toEqual(new TextEncoder().encode("data"));
      fakeBox.executions.push(makeStreamExecution({ exitCode: 1 }));
      expect(await adapter.vendor.readFile(acquired.runtime, "/workspace/missing.txt")).toBeNull();

      // keepAlive, checkpoint, pause, resume, attach, list, discard, release
      expect(await adapter.lifecycle.keepAlive({ runtime: acquired.runtime, handle: acquired.handle })).toBe("alive");
      const cp = await adapter.lifecycle.checkpoint({ scope, runtime: acquired.runtime, handle: acquired.handle, signal });
      expect(cp).toEqual({ provider: LITEBOX_PROVIDER, ref: acquired.handle.runtimeId, kind: "self" });

      const paused = await adapter.lifecycle.pause({ scope, runtime: acquired.runtime, handle: acquired.handle, signal });
      expect(paused).toEqual({ provider: LITEBOX_PROVIDER, ref: acquired.handle.runtimeId, kind: "self" });
      expect(await adapter.lifecycle.keepAlive({ runtime: acquired.runtime, handle: acquired.handle })).toBe("gone");

      // resume(self) wakes stopped box; resume(snapshot) -> gone
      const resumed = await adapter.lifecycle.resume({ scope, ref: paused, plan: plan(), signal });
      expect(resumed).not.toBe("gone");
      expect(fakeBox.box.start).toHaveBeenCalledOnce();
      expect(await adapter.lifecycle.resume({ scope, ref: { provider: LITEBOX_PROVIDER, ref: "s", kind: "snapshot" }, plan: plan(), signal })).toBe("gone");

      // attach running box + unnamed box + missing box + foreign handle
      expect(await adapter.lifecycle.attach({ scope, handle: acquired.handle, signal })).not.toBe("gone");
      const unnamed = makeFakeNativeBox("box_unnamed", null);
      boxes.set("box_unnamed", unnamed);
      const attachedUnnamed = await adapter.lifecycle.attach({ scope, handle: { provider: LITEBOX_PROVIDER, runtimeId: "box_unnamed" }, signal });
      expect(attachedUnnamed).not.toBe("gone");
      if (attachedUnnamed !== "gone") {
        expect(attachedUnnamed.handle).toEqual({ provider: LITEBOX_PROVIDER, runtimeId: "box_unnamed" });
        await attachedUnnamed.runtime.destroy();
      }
      expect(await adapter.lifecycle.attach({ scope, handle: { provider: LITEBOX_PROVIDER, runtimeId: "missing" }, signal })).toBe("gone");
      await expect(adapter.lifecycle.attach({ scope, handle: { provider: "e2b", runtimeId: "x" }, signal }))
        .rejects.toThrow("received a e2b reference");

      // discard + list + release (idempotent on not-found, rethrows other errors)
      await adapter.lifecycle.discard({ scope, ref: paused });
      expect(await adapter.lifecycle.list({ labels: {}, signal })).toEqual([]);
      await adapter.lifecycle.release({ scope, handle: acquired.handle });
      expect(removed).toContain(acquired.handle.runtimeId);
      await adapter.lifecycle.release({ scope, handle: acquired.handle }); // not-found ignored
      (client.remove as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error("permission denied"));
      await expect(adapter.lifecycle.release({ scope, handle: acquired.handle })).rejects.toThrow("permission denied");

      // Acquire abort right after create + abort after prep + mkdir failure
      const abort1 = new AbortController();
      (client.create as ReturnType<typeof vi.fn>).mockImplementationOnce(async () => {
        abort1.abort(new Error("abort-1"));
        const b = makeFakeNativeBox("box_ab1", null);
        boxes.set(b.box.id, b);
        return b.box;
      });
      await expect(adapter.lifecycle.acquire({ scope, plan: plan(), signal: abort1.signal })).rejects.toThrow("abort-1");

      const abort2 = new AbortController();
      (client.create as ReturnType<typeof vi.fn>).mockImplementationOnce(async () => {
        const b = makeFakeNativeBox("box_ab2", null);
        (b.box.exec as ReturnType<typeof vi.fn>)
          .mockResolvedValueOnce(makeStreamExecution({ stdout: ["/workspace\n"], exitCode: 0 }))
          .mockImplementationOnce(async () => {
            abort2.abort(new Error("abort-2"));
            return makeStreamExecution({ exitCode: 0 });
          });
        boxes.set(b.box.id, b);
        return b.box;
      });
      await expect(adapter.lifecycle.acquire({ scope, plan: plan(), signal: abort2.signal })).rejects.toThrow("abort-2");

      (client.create as ReturnType<typeof vi.fn>).mockImplementationOnce(async () => {
        const b = makeFakeNativeBox("box_mkdir_fail", null);
        b.executions.push(makeStreamExecution({ stdout: ["/workspace\n"], exitCode: 0 }));
        b.executions.push(makeStreamExecution({ exitCode: 1, stderr: ["ro-fs"] }));
        boxes.set(b.box.id, b);
        return b.box;
      });
      (client.remove as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error("cleanup fail"));
      await expect(adapter.lifecycle.acquire({ scope, plan: plan(), signal })).rejects.toThrow("ro-fs");

      (client.create as ReturnType<typeof vi.fn>).mockImplementationOnce(async () => {
        const b = makeFakeNativeBox("box_mkdir_fail2", null);
        b.executions.push(makeStreamExecution({ stdout: ["/workspace\n"], exitCode: 0 }));
        b.executions.push(makeStreamExecution({ exitCode: 1, stdout: ["out-err"] }));
        boxes.set(b.box.id, b);
        return b.box;
      });
      await expect(adapter.lifecycle.acquire({ scope, plan: plan(), signal })).rejects.toThrow("out-err");

      // Custom loader with homeDir vs defaultConfig and failed load reset
      const withHome = createLiteBoxV2Adapter({
        homeDir: "/tmp/custom-home",
        load: async () => ({
          JsBoxlite: class {
            constructor() { return client; }
            static withDefaultConfig() { return client; }
          } as never,
        }),
      });
      expect(await withHome.lifecycle.attach({ scope, handle: { provider: LITEBOX_PROVIDER, runtimeId: "missing" }, signal })).toBe("gone");

      const withDefault = createLiteBoxV2Adapter({
        load: async () => ({
          JsBoxlite: class {
            static withDefaultConfig() { return client; }
          } as never,
        }),
      });
      expect(await withDefault.lifecycle.attach({ scope, handle: { provider: LITEBOX_PROVIDER, runtimeId: "missing" }, signal })).toBe("gone");

      let failOnce = true;
      const flakyLoad = createLiteBoxV2Adapter({
        load: async () => {
          if (failOnce) { failOnce = false; throw new Error("load failed"); }
          return { JsBoxlite: class { static withDefaultConfig() { return client; } } as never };
        },
      });
      await expect(flakyLoad.lifecycle.attach({ scope, handle: { provider: LITEBOX_PROVIDER, runtimeId: "missing" }, signal }))
        .rejects.toThrow("load failed");
      expect(await flakyLoad.lifecycle.attach({ scope, handle: { provider: LITEBOX_PROVIDER, runtimeId: "missing" }, signal }))
        .toBe("gone");

      // Default dynamic import failure path
      vi.doMock("@boxlite-ai/boxlite", () => { throw new Error("no sdk"); });
      vi.resetModules();
      const freshV2 = await import("../src/v2");
      const missingSdk = freshV2.createLiteBoxV2Adapter();
      await expect(missingSdk.lifecycle.attach({ scope, handle: { provider: LITEBOX_PROVIDER, runtimeId: "x" }, signal }))
        .rejects.toThrow("failed to load '@boxlite-ai/boxlite'");
      vi.doUnmock("@boxlite-ai/boxlite");
      vi.resetModules();

      await acquired.runtime.destroy();
      if (acquired2 !== "gone") await acquired2.runtime.destroy();
    } finally {
      await fs.rm(scratchRoot, { recursive: true, force: true });
    }
  });
});
