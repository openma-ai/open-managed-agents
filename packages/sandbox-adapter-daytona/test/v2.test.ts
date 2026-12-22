import { afterEach, describe, expect, it, vi } from "vitest";
import {
  RetryableSandboxError,
  SandboxGoneError,
  type SandboxPlan,
} from "@open-managed-agents/sandbox";

import {
  DAYTONA_DEFAULT_IMAGE,
  DAYTONA_PROVIDER,
  DaytonaSandbox,
  daytonaErrorStatus,
  isDaytonaNotFound,
  optionsFromEnvironment,
  type DaytonaClient,
  type DaytonaSandboxInstance,
} from "../src/daytona";
import {
  DAYTONA_MANAGED_LABEL as V2_MANAGED,
  DAYTONA_SESSION_LABEL as V2_SESSION,
  DAYTONA_WORKSPACE_LABEL as V2_WORKSPACE,
  createDaytonaV2Adapter,
} from "../src/v2";

afterEach(() => {
  vi.restoreAllMocks();
});

const scope = { workspaceId: "ws_1", environmentId: "env_1", sessionId: "sess_1", workId: "work_1" };
const plan = (overrides: Partial<SandboxPlan> = {}): SandboxPlan => ({
  from: { image: DAYTONA_DEFAULT_IMAGE },
  egress: null,
  stores: [],
  outputs: { bindingId: "out_1", mountPath: "/mnt/session/outputs" },
  idleMs: 60_000,
  labels: { workspaceId: "ws_1", sessionId: "sess_1" },
  ...overrides,
});

function notFoundError(message = "not found"): Error {
  const err = new Error(message);
  err.name = "DaytonaNotFoundError";
  return err;
}

function statusError(status: number, style: "statusCode" | "status" | "response" = "statusCode"): Error {
  const err = new Error(`http ${status}`) as Error & {
    statusCode?: number;
    status?: number;
    response?: { status: number };
  };
  if (style === "statusCode") err.statusCode = status;
  else if (style === "status") err.status = status;
  else err.response = { status };
  return err;
}

interface FakeSession {
  command: string;
  inputs: string[];
  onStdout?: (chunk: string) => void;
  onStderr?: (chunk: string) => void;
  finishLogs?: (err?: Error) => void;
  exitCode?: number;
  deleted: boolean;
}

function makeFakeDaytona() {
  const sandboxes = new Map<string, DaytonaSandboxInstance>();
  const sessions = new Map<string, FakeSession>();
  const files = new Map<string, Buffer>();
  let seq = 0;

  const makeSandbox = (id: string, opts: {
    name?: string;
    state?: string;
    labels?: Record<string, string>;
    createdAt?: string | Date;
    withSessionApi?: boolean;
    withLifecycle?: boolean;
  } = {}): DaytonaSandboxInstance => {
    const withSession = opts.withSessionApi ?? true;
    const withLifecycle = opts.withLifecycle ?? true;
    const sb: DaytonaSandboxInstance = {
      id,
      ...(opts.name ? { name: opts.name } : {}),
      state: opts.state ?? "started",
      labels: opts.labels ?? {},
      createdAt: opts.createdAt ?? new Date("2026-04-01T00:00:00.000Z"),
      process: {
        executeCommand: vi.fn(async (cmd: string) => ({
          exitCode: 0,
          result: cmd === "pwd" ? "/workspace\n" : `ran:${cmd}`,
          artifacts: { stdout: cmd === "pwd" ? "/workspace\n" : `out:${cmd}`, stderr: "" },
        })),
        ...(withSession
          ? {
              createSession: vi.fn(async (sessionId: string) => {
                sessions.set(sessionId, { command: "", inputs: [], deleted: false });
              }),
              executeSessionCommand: vi.fn(async (sessionId: string, req: { command: string }) => {
                const s = sessions.get(sessionId);
                if (s) s.command = req.command;
                return { cmdId: `cmd-${sessionId}` };
              }),
              getSessionCommandLogs: vi.fn(async (sessionId: string, _cmdId: string, onStdout: (c: string) => void, onStderr: (c: string) => void) => {
                const s = sessions.get(sessionId)!;
                s.onStdout = onStdout;
                s.onStderr = onStderr;
                await new Promise<void>((resolve, reject) => {
                  s.finishLogs = (err) => (err ? reject(err) : resolve());
                });
              }),
              getSessionCommand: vi.fn(async (sessionId: string, cmdId: string) => ({
                id: cmdId,
                command: sessions.get(sessionId)?.command ?? "",
                exitCode: sessions.get(sessionId)?.exitCode,
              })),
              sendSessionCommandInput: vi.fn(async (sessionId: string, _cmdId: string, data: string) => {
                sessions.get(sessionId)?.inputs.push(data);
              }),
              deleteSession: vi.fn(async (sessionId: string) => {
                const s = sessions.get(sessionId);
                if (s) {
                  s.deleted = true;
                  s.finishLogs?.(new Error("session deleted"));
                }
              }),
            }
          : {}),
      },
      fs: {
        uploadFile: vi.fn(async (buf: Buffer, path: string) => {
          files.set(path, Buffer.from(buf));
        }),
        downloadFile: vi.fn(async (path: string) => {
          const buf = files.get(path);
          if (!buf) throw notFoundError(`missing ${path}`);
          return buf;
        }),
        createFolder: vi.fn(async () => {}),
      },
      ...(withLifecycle
        ? {
            refreshData: vi.fn(async () => {}),
            refreshActivity: vi.fn(async () => {}),
            start: vi.fn(async () => { sb.state = "started"; }),
            stop: vi.fn(async () => { sb.state = "stopped"; }),
          }
        : {}),
    };
    sandboxes.set(id, sb);
    return sb;
  };

  const client: DaytonaClient = {
    create: vi.fn(async (params) => makeSandbox(`sb-${++seq}`, {
      name: `daytona-${seq}`,
      labels: params.labels,
    })),
    delete: vi.fn(async (sb) => {
      if (!sandboxes.has(sb.id)) throw notFoundError();
      sandboxes.delete(sb.id);
    }),
    get: vi.fn(async (id) => {
      const sb = sandboxes.get(id);
      if (!sb) throw notFoundError();
      return sb;
    }),
    list: vi.fn(async () => [...sandboxes.values()]),
  };

  return { sandboxes, sessions, files, makeSandbox, client };
}

describe("DaytonaSandbox FullHarnessSandboxPort & createDaytonaV2Adapter", () => {
  it("parses optionsFromEnvironment and error status helpers", () => {
    expect(() => optionsFromEnvironment({})).toThrow("DAYTONA_API_KEY");
    expect(optionsFromEnvironment({
      DAYTONA_API_KEY: "k",
      DAYTONA_API_URL: "https://api.daytona.test",
      SANDBOX_IMAGE: "img:1",
      MEMORY_S3_ENDPOINT: "https://s3.test",
      MEMORY_S3_ACCESS_KEY: "a",
      MEMORY_S3_SECRET_KEY: "s",
      MEMORY_S3_BUCKET: "b",
    })).toEqual({
      apiKey: "k",
      apiUrl: "https://api.daytona.test",
      image: "img:1",
      memoryBucket: { endpoint: "https://s3.test", accessKey: "a", secretKey: "s", bucketName: "b" },
    });
    expect(optionsFromEnvironment({ DAYTONA_API_KEY: "k" })).toEqual({ apiKey: "k" });

    expect(daytonaErrorStatus(null)).toBeUndefined();
    expect(daytonaErrorStatus("str")).toBeUndefined();
    expect(daytonaErrorStatus({})).toBeUndefined();
    expect(daytonaErrorStatus(statusError(429, "statusCode"))).toBe(429);
    expect(daytonaErrorStatus(statusError(503, "status"))).toBe(503);
    expect(daytonaErrorStatus(statusError(404, "response"))).toBe(404);
    expect(isDaytonaNotFound(statusError(404, "response"))).toBe(true);
    expect(isDaytonaNotFound(notFoundError())).toBe(true);
    expect(isDaytonaNotFound(new Error("other"))).toBe(false);
  });

  it("supports duplex session stdio, managed processes, execRaw, and runtime lifecycle", async () => {
    const fake = makeFakeDaytona();
    const sandbox = new DaytonaSandbox({
      sessionId: "sess-1",
      client: fake.client,
      sessionPollIntervalMs: 1,
    });

    expect(sandbox.runtimeCapabilities()).toEqual({ lease: true, suspend: ["filesystem"], checkpoint: [] });
    expect(sandbox.runtimeHandle()).toEqual({ provider: DAYTONA_PROVIDER, runtimeId: "sess-1" });
    expect(await sandbox.status()).toBe("unknown");

    await sandbox.setEnvVars({ BASE: "1", REMOVE_ME: "x" });
    sandbox.registerCommandSecrets("git", { GIT_TOKEN: "sec" });

    // Duplex echo round-trip with multi-byte UTF-8 split across chunks, unset env, cwd, command secrets
    const proc = await sandbox.spawnDuplexProcess({
      command: "git",
      args: ["status"],
      env: { EXTRA: "2", REMOVE_ME: undefined },
      cwd: "/workspace/repo",
    });
    const sessionId = [...fake.sessions.keys()][0]!;
    const session = fake.sessions.get(sessionId)!;
    expect(session.command).toContain("cd '/workspace/repo' && '/usr/bin/env' '-u' 'REMOVE_ME'");
    expect(session.command).toContain("'BASE=1'");
    expect(session.command).toContain("'GIT_TOKEN=sec'");
    expect(session.command).toContain("'EXTRA=2'");
    expect(session.command).toContain("'git' 'status'");

    const stdoutP = new Response(proc.stdout).text();
    const stderrP = new Response(proc.stderr).text();
    const writer = proc.stdin.getWriter();
    // Split a 3-byte UTF-8 character (€ = 0xe2 0x82 0xac) so close() flushes trailing bytes.
    await writer.write(new Uint8Array([0x68, 0x69, 0xe2]));
    await writer.close();
    session.onStdout?.("out-chunk");
    session.onStderr?.("err-chunk");
    // Poll once with exitCode undefined, then set exitCode = 7
    const sb = fake.sandboxes.get("sb-1")!;
    vi.mocked(sb.process.getSessionCommand!).mockResolvedValueOnce({ id: "c", command: "", exitCode: undefined });
    session.exitCode = 7;
    session.finishLogs?.();

    expect(await stdoutP).toBe("out-chunk");
    expect(await stderrP).toBe("err-chunk");
    expect(await proc.exited).toEqual({ code: 7, signal: null });
    expect(await proc.confirmSandboxGone!()).toBe(false);
    expect(session.inputs.length).toBe(2);

    // Invalid env name + bare command without env/args/cwd
    await expect(sandbox.spawnDuplexProcess({ command: "echo", env: { "BAD=1": "x" } }))
      .rejects.toThrow("Invalid environment variable name");
    const bareSandbox = new DaytonaSandbox({ sessionId: "s-bare", client: fake.client });
    const bareProc = await bareSandbox.spawnDuplexProcess({ command: "true" });
    const bareSid = [...fake.sessions.keys()].at(-1)!;
    expect(fake.sessions.get(bareSid)!.command).toBe("cd '/workspace' && 'true'");
    fake.sessions.get(bareSid)!.exitCode = 0;
    fake.sessions.get(bareSid)!.finishLogs?.();
    await bareProc.stdin.close(); // empty trailing string path
    expect(await bareProc.exited).toEqual({ code: 0, signal: null });

    // startManagedProcess delegates to startManagedProcessViaDuplex
    const managed = await sandbox.startManagedProcess({
      command: "/usr/local/bin/worker",
      args: ["--once"],
      env: { WORK_ID: "w1" },
    });
    expect(managed.id).toMatch(/^daytona_/);
    const managedSid = [...fake.sessions.keys()].at(-1)!;
    expect(fake.sessions.get(managedSid)!.command).toContain("'/usr/bin/env' '-i' '--' 'WORK_ID=w1'");
    fake.sessions.get(managedSid)!.exitCode = 0;
    fake.sessions.get(managedSid)!.finishLogs?.();
    await vi.waitFor(async () => expect(await managed.getStatus()).toBe("completed"));

    // Kill via SIGTERM (idempotent second kill), kill via stdin.abort (SIGKILL), and kill race before poll completes
    const pKill = await sandbox.spawnDuplexProcess({ command: "sleep" });
    await pKill.kill();
    await pKill.kill("SIGKILL");
    expect(await pKill.exited).toEqual({ code: null, signal: "SIGTERM" });

    const pAbort = await sandbox.spawnDuplexProcess({ command: "sleep" });
    await pAbort.stdin.abort(new Error("abort"));
    expect(await pAbort.exited).toEqual({ code: null, signal: "SIGKILL" });

    // Kill after logs resolve cleanly (before poll loop sees exitCode, and during getSessionCommand)
    const pPollKill = await sandbox.spawnDuplexProcess({ command: "sleep" });
    const pollSid = [...fake.sessions.keys()].at(-1)!;
    vi.mocked(sb.process.deleteSession!).mockImplementationOnce(async () => {
      throw new Error("delete session fail ignored");
    });
    vi.mocked(sb.process.getSessionCommand!).mockImplementationOnce(async () => {
      await pPollKill.kill("SIGTERM");
      return { id: "c", command: "", exitCode: 0 };
    });
    fake.sessions.get(pollSid)!.finishLogs?.();
    expect(await pPollKill.exited).toEqual({ code: null, signal: "SIGTERM" });

    const pPrePollKill = await sandbox.spawnDuplexProcess({ command: "sleep" });
    const prePollSid = [...fake.sessions.keys()].at(-1)!;
    vi.mocked(sb.process.deleteSession!).mockResolvedValueOnce(undefined);
    await pPrePollKill.kill("SIGKILL");
    fake.sessions.get(prePollSid)!.finishLogs?.();
    expect(await pPrePollKill.exited).toEqual({ code: null, signal: "SIGKILL" });

    // Log stream failure when not killed propagates error; cancelled streams and finally deleteSession errors don't mask
    const pErr = await sandbox.spawnDuplexProcess({ command: "fail" });
    const errSid = [...fake.sessions.keys()].at(-1)!;
    await pErr.stdout.cancel();
    await pErr.stderr.cancel();
    fake.sessions.get(errSid)!.onStdout?.("late");
    vi.mocked(sb.process.deleteSession!).mockRejectedValueOnce(new Error("finally cleanup fail"));
    fake.sessions.get(errSid)!.finishLogs?.(new Error("stream boom"));
    await expect(pErr.exited).rejects.toThrow("stream boom");

    // executeSessionCommand failure cleans up created session (even if deleteSession throws)
    vi.mocked(sb.process.executeSessionCommand!).mockRejectedValueOnce(new Error("exec fail"));
    vi.mocked(sb.process.deleteSession!).mockRejectedValueOnce(new Error("cleanup fail"));
    await expect(sandbox.spawnDuplexProcess({ command: "bad" })).rejects.toThrow("exec fail");

    // Missing session APIs rejected cleanly
    const legacySb = fake.makeSandbox("sb-legacy", { withSessionApi: false, withLifecycle: false });
    const legacySandbox = new DaytonaSandbox({
      sessionId: "legacy",
      existingHandle: { client: fake.client, sandbox: legacySb },
    });
    await expect(legacySandbox.spawnDuplexProcess({ command: "echo" }))
      .rejects.toThrow("does not expose session process APIs");
    await expect(legacySandbox.suspend({ kind: "filesystem" }))
      .rejects.toThrow("does not expose stop()");
    await expect(legacySandbox.resume({
      provider: DAYTONA_PROVIDER, checkpointId: "sb-legacy", sourceRuntimeId: "sb-legacy", kind: "filesystem", scope: "runtime",
    })).rejects.toThrow("does not expose start()");
    // Without refreshActivity, renewLease falls back to status check
    await legacySandbox.renewLease();
    legacySb.state = "destroyed";
    await expect(legacySandbox.renewLease()).rejects.toBeInstanceOf(SandboxGoneError);
    legacySb.state = undefined;
    expect(await legacySandbox.status()).toBe("running");

    // execRaw with and without stdin + fallback to result when artifacts absent
    vi.mocked(sb.process.executeCommand).mockResolvedValueOnce({ exitCode: 0, result: "raw-result" });
    expect(await sandbox.execRaw("cat", { stdin: "hi", timeoutMs: 2_000 })).toEqual({ exitCode: 0, stdout: "raw-result", stderr: "" });
    expect(await sandbox.execRaw("echo hi")).toEqual({ exitCode: 0, stdout: "out:echo hi", stderr: "" });

    // Runtime lifecycle: status transitions, renewLease, suspend, resume, checkpoint
    expect(await sandbox.status()).toBe("running");
    await sandbox.renewLease();
    const cp = await sandbox.suspend({ kind: "filesystem" });
    expect(await sandbox.status()).toBe("suspended");
    await sandbox.resume(cp);
    expect(await sandbox.status()).toBe("running");
    await expect(sandbox.suspend({ kind: "memory" })).rejects.toThrow("filesystem suspension only");
    await expect(sandbox.resume({ ...cp, provider: "other" })).rejects.toThrow("only resume its own");
    await expect(sandbox.checkpoint()).rejects.toThrow("does not take live portable checkpoints");

    sb.state = "creating";
    expect(await sandbox.status()).toBe("unknown");
    sb.state = "destroyed";
    expect(await sandbox.status()).toBe("stopped");

    // 404 vs non-404 errors on refreshData / refreshActivity / stop / start
    vi.mocked(sb.refreshData!).mockRejectedValueOnce(notFoundError());
    expect(await sandbox.status()).toBe("stopped");
    vi.mocked(sb.refreshData!).mockRejectedValueOnce(new Error("network"));
    await expect(sandbox.status()).rejects.toThrow("network");

    vi.mocked(sb.refreshActivity!).mockRejectedValueOnce(notFoundError());
    await expect(sandbox.renewLease()).rejects.toBeInstanceOf(SandboxGoneError);
    vi.mocked(sb.refreshActivity!).mockRejectedValueOnce(new Error("rpc"));
    await expect(sandbox.renewLease()).rejects.toThrow("rpc");

    vi.mocked(sb.stop!).mockRejectedValueOnce(notFoundError());
    await expect(sandbox.suspend({ kind: "filesystem" })).rejects.toBeInstanceOf(SandboxGoneError);
    vi.mocked(sb.stop!).mockRejectedValueOnce(new Error("stop err"));
    await expect(sandbox.suspend({ kind: "filesystem" })).rejects.toThrow("stop err");

    vi.mocked(sb.start!).mockRejectedValueOnce(notFoundError());
    await expect(sandbox.resume(cp)).rejects.toBeInstanceOf(SandboxGoneError);
    vi.mocked(sb.start!).mockRejectedValueOnce(new Error("start err"));
    await expect(sandbox.resume(cp)).rejects.toThrow("start err");

    await sandbox.destroy();
    expect(await sandbox.status()).toBe("stopped");
  });

  it("implements Sandbox SDK v2 lifecycle, list, error mapping, and vendor primitives", async () => {
    const fake = makeFakeDaytona();
    const adapter = createDaytonaV2Adapter({
      connection: { apiKey: "k", image: DAYTONA_DEFAULT_IMAGE },
      client: fake.client,
    });
    const signal = new AbortController().signal;

    expect(adapter.name).toBe(DAYTONA_PROVIDER);
    expect(adapter.lifecycle.handle).toBe("changes");
    expect(adapter.lifecycle.maxLifetimeMs).toBeNull();
    expect(adapter.lifecycle.snapshotEnvironment).toBeUndefined();

    // Environment snapshot -> gone
    expect(await adapter.lifecycle.acquire({
      scope,
      plan: plan({ from: { environmentSnapshot: { adapter: DAYTONA_PROVIDER, ref: "snap" } } }),
      signal,
    })).toBe("gone");

    // Acquire
    const acquired = await adapter.lifecycle.acquire({ scope, plan: plan(), signal });
    expect(acquired).not.toBe("gone");
    if (acquired === "gone") throw new Error("unexpected gone");
    expect(acquired.handle).toEqual({
      provider: DAYTONA_PROVIDER,
      runtimeId: "sb-1",
      metadata: { name: "daytona-1" },
    });

    // Vendor primitives
    expect(adapter.vendor.sandboxIdentity!(acquired.runtime)).toBe("sb-1");
    expect(adapter.vendor.asSandboxPort!(acquired.runtime)).toBe(acquired.runtime);
    await adapter.vendor.setEnv(acquired.runtime, { K: "V" });
    expect(await adapter.vendor.exec(acquired.runtime, "true")).toEqual({ exitCode: 0, stdout: "out:true", stderr: "" });
    expect(await adapter.vendor.exec(acquired.runtime, "cat", { stdin: "a", timeoutMs: 1_000 })).toMatchObject({ exitCode: 0 });
    await adapter.vendor.writeFile(acquired.runtime, "/workspace/a.txt", new TextEncoder().encode("abc"));
    expect(await adapter.vendor.readFile(acquired.runtime, "/workspace/a.txt")).toEqual(new TextEncoder().encode("abc"));
    expect(await adapter.vendor.readFile(acquired.runtime, "/workspace/missing.txt")).toBeNull();

    // Vendor error mapping (exec/readFile/writeFile/readFile on gone sandbox)
    const sb1 = fake.sandboxes.get("sb-1")!;
    vi.mocked(sb1.process.executeCommand).mockRejectedValueOnce(statusError(429));
    await expect(adapter.vendor.exec(acquired.runtime, "true")).rejects.toBeInstanceOf(RetryableSandboxError);
    vi.mocked(sb1.process.executeCommand).mockRejectedValueOnce(notFoundError());
    await expect(adapter.vendor.exec(acquired.runtime, "true")).rejects.toBeInstanceOf(SandboxGoneError);
    vi.mocked(sb1.process.executeCommand).mockRejectedValueOnce(new SandboxGoneError("already gone"));
    await expect(adapter.vendor.exec(acquired.runtime, "true")).rejects.toBeInstanceOf(SandboxGoneError);
    vi.mocked(sb1.fs.uploadFile).mockRejectedValueOnce("non-error");
    await expect(adapter.vendor.writeFile(acquired.runtime, "/workspace/a.txt", new Uint8Array([1]))).rejects.toThrow("non-error");
    vi.mocked(sb1.fs.downloadFile).mockRejectedValueOnce(statusError(503));
    await expect(adapter.vendor.readFile(acquired.runtime, "/workspace/a.txt")).rejects.toBeInstanceOf(RetryableSandboxError);
    sb1.state = "destroyed";
    await expect(adapter.vendor.readFile(acquired.runtime, "/workspace/missing.txt")).rejects.toBeInstanceOf(SandboxGoneError);
    sb1.state = "started";

    // keepAlive, checkpoint, pause, resume
    expect(await adapter.lifecycle.keepAlive({ runtime: acquired.runtime, handle: acquired.handle })).toBe("alive");
    expect(await adapter.lifecycle.checkpoint({ scope, runtime: acquired.runtime, handle: acquired.handle, signal }))
      .toEqual({ provider: DAYTONA_PROVIDER, ref: "sb-1", kind: "self" });
    const paused = await adapter.lifecycle.pause({ scope, runtime: acquired.runtime, handle: acquired.handle, signal });
    expect(paused).toEqual({ provider: DAYTONA_PROVIDER, ref: "sb-1", kind: "self" });

    // Resume wakes stopped sandbox; resume(snapshot) -> gone
    const resumed = await adapter.lifecycle.resume({ scope, ref: paused, plan: plan(), signal });
    expect(resumed).not.toBe("gone");
    expect(sb1.state).toBe("started");
    expect(await adapter.lifecycle.resume({ scope, ref: { provider: DAYTONA_PROVIDER, ref: "s", kind: "snapshot" }, plan: plan(), signal })).toBe("gone");

    // keepAlive gone & error
    vi.mocked(sb1.refreshActivity!).mockRejectedValueOnce(notFoundError());
    expect(await adapter.lifecycle.keepAlive({ runtime: acquired.runtime, handle: acquired.handle })).toBe("gone");
    vi.mocked(sb1.refreshActivity!).mockRejectedValueOnce(statusError(502));
    await expect(adapter.lifecycle.keepAlive({ runtime: acquired.runtime, handle: acquired.handle }))
      .rejects.toBeInstanceOf(RetryableSandboxError);

    // pause error mapping
    vi.mocked(sb1.stop!).mockRejectedValueOnce(statusError(504));
    await expect(adapter.lifecycle.pause({ scope, runtime: acquired.runtime, handle: acquired.handle, signal }))
      .rejects.toBeInstanceOf(RetryableSandboxError);

    // list: handles array + { items }, filters destroyed/mismatched/missing-labels, formats timestamps
    fake.makeSandbox("sb-destroyed", { state: "destroyed", labels: { [V2_MANAGED]: "true", [V2_WORKSPACE]: "ws_1", [V2_SESSION]: "sess_1" } });
    fake.makeSandbox("sb-other", { labels: { [V2_MANAGED]: "true", [V2_WORKSPACE]: "ws_other", [V2_SESSION]: "sess_2" }, createdAt: "2026-04-02T00:00:00.000Z" });
    fake.makeSandbox("sb-nolabel", { labels: { [V2_MANAGED]: "true" }, createdAt: "not-a-date" });
    const sbNoLabelsField = fake.makeSandbox("sb-nolabels-field");
    sbNoLabelsField.labels = undefined;
    const listedAll = await adapter.lifecycle.list({ labels: {}, signal });
    expect(listedAll.map((item) => item.handle.runtimeId)).toEqual(["sb-1", "sb-other"]);

    vi.mocked(fake.client.list!).mockResolvedValueOnce({ items: [...fake.sandboxes.values()] });
    const listedScoped = await adapter.lifecycle.list({ labels: { workspaceId: "ws_1", sessionId: "sess_1" }, signal });
    expect(listedScoped.map((item) => item.handle.runtimeId)).toEqual(["sb-1"]);
    // Unnamed sandbox with invalid createdAt fallback
    const sbUnnamed = fake.makeSandbox("sb-unnamed", { labels: { [V2_MANAGED]: "true", [V2_WORKSPACE]: "ws_u", [V2_SESSION]: "sess_u" }, createdAt: "invalid" });
    sbUnnamed.state = undefined;
    const listedU = await adapter.lifecycle.list({ labels: { workspaceId: "ws_u" }, signal });
    expect(listedU[0]?.handle).toEqual({ provider: DAYTONA_PROVIDER, runtimeId: "sb-unnamed" });

    vi.mocked(fake.client.list!).mockRejectedValueOnce(statusError(429));
    await expect(adapter.lifecycle.list({ labels: {}, signal })).rejects.toBeInstanceOf(RetryableSandboxError);

    // attach edge cases: missing, destroyed, refreshData 404/500, start 404/500, foreign handle, without refreshData
    expect(await adapter.lifecycle.attach({ scope, handle: { provider: DAYTONA_PROVIDER, runtimeId: "missing" }, signal })).toBe("gone");
    await expect(adapter.lifecycle.attach({ scope, handle: { provider: "e2b", runtimeId: "x" }, signal }))
      .rejects.toThrow("received a e2b reference");
    vi.mocked(fake.client.get!).mockRejectedValueOnce(statusError(500));
    await expect(adapter.lifecycle.attach({ scope, handle: { provider: DAYTONA_PROVIDER, runtimeId: "sb-1" }, signal }))
      .rejects.toThrow("http 500");

    vi.mocked(sb1.refreshData!).mockRejectedValueOnce(notFoundError());
    expect(await adapter.lifecycle.attach({ scope, handle: { provider: DAYTONA_PROVIDER, runtimeId: "sb-1" }, signal })).toBe("gone");
    vi.mocked(sb1.refreshData!).mockRejectedValueOnce(statusError(503));
    await expect(adapter.lifecycle.attach({ scope, handle: { provider: DAYTONA_PROVIDER, runtimeId: "sb-1" }, signal }))
      .rejects.toBeInstanceOf(RetryableSandboxError);

    expect(await adapter.lifecycle.attach({ scope, handle: { provider: DAYTONA_PROVIDER, runtimeId: "sb-destroyed" }, signal })).toBe("gone");

    sb1.state = "paused";
    vi.mocked(sb1.start!).mockRejectedValueOnce(notFoundError());
    expect(await adapter.lifecycle.attach({ scope, handle: { provider: DAYTONA_PROVIDER, runtimeId: "sb-1" }, signal })).toBe("gone");
    vi.mocked(sb1.start!).mockRejectedValueOnce(statusError(500));
    await expect(adapter.lifecycle.attach({ scope, handle: { provider: DAYTONA_PROVIDER, runtimeId: "sb-1" }, signal }))
      .rejects.toThrow("http 500");

    const sbPlain = fake.makeSandbox("sb-plain", { withLifecycle: false });
    sbPlain.state = undefined;
    expect(await adapter.lifecycle.attach({ scope, handle: { provider: DAYTONA_PROVIDER, runtimeId: "sb-plain" }, signal })).not.toBe("gone");

    // discard & release (happy, 404 on get, 404 on delete, 500 on get/delete)
    await adapter.lifecycle.discard({ scope, ref: paused });
    await adapter.lifecycle.release({ scope, handle: { provider: DAYTONA_PROVIDER, runtimeId: "missing" } });
    vi.mocked(fake.client.get!).mockRejectedValueOnce(statusError(500));
    await expect(adapter.lifecycle.release({ scope, handle: { provider: DAYTONA_PROVIDER, runtimeId: "sb-1" } })).rejects.toThrow("http 500");
    vi.mocked(fake.client.delete).mockRejectedValueOnce(notFoundError());
    await adapter.lifecycle.release({ scope, handle: acquired.handle });
    vi.mocked(fake.client.delete).mockRejectedValueOnce(statusError(503));
    await expect(adapter.lifecycle.release({ scope, handle: acquired.handle })).rejects.toBeInstanceOf(RetryableSandboxError);
    await adapter.lifecycle.release({ scope, handle: acquired.handle });

    // Acquire failures: create error (404 not treated as gone), mkdir failure, abort after create, abort after mkdir
    vi.mocked(fake.client.create).mockRejectedValueOnce(notFoundError("missing image"));
    await expect(adapter.lifecycle.acquire({ scope, plan: plan(), signal })).rejects.toThrow("missing image");

    vi.mocked(fake.client.create).mockImplementationOnce(async () => {
      const s = fake.makeSandbox("sb-mkdir-fail");
      vi.mocked(s.process.executeCommand)
        .mockResolvedValueOnce({ exitCode: 0, result: "/workspace\n", artifacts: { stdout: "/workspace\n", stderr: "" } })
        .mockResolvedValueOnce({ exitCode: 1, result: "", artifacts: { stderr: "denied" } });
      return s;
    });
    await expect(adapter.lifecycle.acquire({ scope, plan: plan(), signal })).rejects.toThrow("could not prepare directories");

    const ac1 = new AbortController();
    vi.mocked(fake.client.create).mockImplementationOnce(async () => {
      ac1.abort(new Error("abort-1"));
      return fake.makeSandbox("sb-ab1");
    });
    vi.mocked(fake.client.delete).mockRejectedValueOnce(new Error("cleanup fail ignored"));
    await expect(adapter.lifecycle.acquire({ scope, plan: plan(), signal: ac1.signal })).rejects.toThrow("abort-1");

    const ac2 = new AbortController();
    vi.mocked(fake.client.create).mockImplementationOnce(async () => {
      const s = fake.makeSandbox("sb-ab2");
      vi.mocked(s.process.executeCommand)
        .mockResolvedValueOnce({ exitCode: 0, result: "/workspace\n", artifacts: { stdout: "/workspace\n", stderr: "" } })
        .mockImplementationOnce(async () => {
          ac2.abort(new Error("abort-2"));
          return { exitCode: 0, result: "" };
        });
      return s;
    });
    await expect(adapter.lifecycle.acquire({ scope, plan: plan(), signal: ac2.signal })).rejects.toThrow("abort-2");

    // Client without get/list + lazy client failure not cached
    const minimalClient: DaytonaClient = { create: fake.client.create, delete: fake.client.delete };
    const minimalAdapter = createDaytonaV2Adapter({ connection: { apiKey: "k" }, client: minimalClient });
    expect(await minimalAdapter.lifecycle.list({ labels: {}, signal })).toEqual([]);
    await expect(minimalAdapter.lifecycle.attach({ scope, handle: { provider: DAYTONA_PROVIDER, runtimeId: "x" }, signal }))
      .rejects.toThrow("does not expose get()");
    await expect(minimalAdapter.lifecycle.release({ scope, handle: { provider: DAYTONA_PROVIDER, runtimeId: "x" } }))
      .rejects.toThrow("does not expose get()");

    const lazyAdapter = createDaytonaV2Adapter({ connection: {} });
    await expect(lazyAdapter.lifecycle.list({ labels: {}, signal })).rejects.toThrow("apiKey not provided");
  });
});
