import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Agent, getGlobalDispatcher, setGlobalDispatcher } from "undici";
import type { Sandbox as SdkSandbox } from "@alibaba-group/opensandbox";
import { OpenSandbox, optionsFromEnvironment } from "../src/index";
import { ReconnectableOutput } from "../src/stdio-bridge";

let relay: ChildProcess | undefined;
afterEach(() => {
  if (relay?.pid) { try { process.kill(-relay.pid, "SIGKILL"); } catch { /* exited */ } }
  relay = undefined;
  vi.restoreAllMocks();
});

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

async function fixture(options: {
  dropStdoutAfterFirstChunk?: boolean;
  dropStdoutBeforeFirstChunk?: boolean;
} = {}) {
  const port = await freePort();
  const written: Array<{ path: string; mode: number | undefined; text: string }> = [];
  const dirs: Array<{ path: string; mode?: number }> = [];
  const deleted: string[] = [];
  // Local-filesystem stand-in for the SDK files API (paths are /tmp/openma-stdio-*).
  const files = {
    createDirectories: async (entries: Array<{ path: string; mode?: number }>) => {
      for (const e of entries) { dirs.push(e); mkdirSync(e.path, { recursive: true, mode: e.mode ? parseInt(String(e.mode), 8) : undefined }); }
    },
    writeFiles: async (entries: Array<{ path: string; data: Uint8Array; mode?: number }>) => {
      for (const e of entries) {
        let text = Buffer.from(e.data).toString("utf8");
        written.push({ path: e.path, mode: e.mode, text });
        if ((options.dropStdoutAfterFirstChunk || options.dropStdoutBeforeFirstChunk) && e.path.endsWith("/relay.js")) {
          text = text.replace(
            "const output = { stdout: new PassThrough(), stderr: new PassThrough() };",
            `const output = { stdout: new PassThrough(), stderr: new PassThrough() }; let testDroppedStdout = false; let testDroppedStdoutBefore = ${options.dropStdoutBeforeFirstChunk ? "false" : "true"};`,
          ).replace(
            "res.flushHeaders();\n    const name = requestUrl.pathname.slice(1);",
            "res.flushHeaders();\n    if (requestUrl.pathname === '/stdout' && !testDroppedStdoutBefore) { testDroppedStdoutBefore = true; setTimeout(() => res.destroy(new Error('test network disconnect before payload')), 10); return; }\n    const name = requestUrl.pathname.slice(1);",
          ).replace(
            "state.clients.add(client);",
            "state.clients.add(client);\n    if (name === 'stdout' && !testDroppedStdout) { testDroppedStdout = true; const originalWrite = res.write.bind(res); res.write = (...args) => { const result = originalWrite(...args); res.destroy(new Error('test network disconnect')); return result; }; }",
          );
        }
        // Redirect only the exposed service port so this test needs no OpenSandbox server.
        if (e.path.endsWith("/spec.json")) text = JSON.stringify({ ...JSON.parse(text), port });
        writeFileSync(e.path, text, { mode: e.mode ? parseInt(String(e.mode), 8) : undefined });
      }
    },
    deleteDirectories: async (paths: string[]) => { for (const p of paths) { deleted.push(p); rmSync(p, { recursive: true, force: true }); } },
  };
  const sandbox = new OpenSandbox({ id: "sb-1", files } as unknown as SdkSandbox, optionsFromEnvironment({}));
  const run = vi.spyOn(sandbox, "run").mockImplementation(async (command) => {
    // Run the exact relay command produced by the adapter.
    relay = spawn(command, { shell: true, detached: true, stdio: "ignore" });
    return { logs: { stdout: [], stderr: [] }, result: [], complete: { timestamp: Date.now(), executionTimeMs: 0 } };
  });
  vi.spyOn(sandbox, "serviceEndpoint").mockResolvedValue({ endpoint: `http://127.0.0.1:${port}`, headers: undefined });
  return { sandbox, port, run, written, dirs, deleted };
}

it("keeps registered secrets and the relay token off the command line while the child still gets them", async () => {
  const { sandbox, run, written, dirs } = await fixture();
  await sandbox.setEnvVars({ COMMON: "inherited" });
  sandbox.registerCommandSecrets(process.execPath, { VAULT_SECRET: "s3cr3t-vault-value" });
  const child = await sandbox.spawnDuplexProcess({
    command: process.execPath, cwd: process.cwd(), env: { EXTRA: "per-call" },
    args: ["-e", "process.stdin.resume(); process.stdin.on('end', () => process.stdout.write([process.env.VAULT_SECRET, process.env.COMMON, process.env.EXTRA].join(',')))"],
  });
  const stdout = new Response(child.stdout).text();
  const stderr = new Response(child.stderr).text();
  await child.stdin.getWriter().close();
  await stderr;
  expect(await child.exited).toEqual({ code: 0, signal: null });
  expect(await stdout).toBe("s3cr3t-vault-value,inherited,per-call");

  const specFile = written.find((f) => f.path.endsWith("/spec.json"))!;
  const { token } = JSON.parse(specFile.text) as { token: string };
  expect(token).toMatch(/^[0-9a-f]{64}$/);
  const command = run.mock.calls[0]![0];
  expect(command).not.toContain("s3cr3t-vault-value");
  expect(command).not.toContain(token);
  expect(command).toMatch(/^node '\/tmp\/openma-stdio-[0-9a-f]+\/relay\.js' '\/tmp\/openma-stdio-[0-9a-f]+\/spec\.json'$/);
  expect(written.find((f) => f.path.endsWith("/relay.js"))!.text).not.toContain("s3cr3t-vault-value");
  expect(written.every((f) => f.mode === 600)).toBe(true);
  expect(dirs).toEqual([{ path: specFile.path.replace(/\/spec\.json$/, ""), mode: 700 }]);
  // The relay removes its spec (and private dir) before the child runs.
  expect(existsSync(specFile.path)).toBe(false);
});

it("removes the private relay files when the relay fails to start", async () => {
  const { sandbox, run, written, deleted } = await fixture();
  run.mockResolvedValueOnce({ logs: { stdout: [], stderr: [] }, result: [], error: { name: "x", value: "y", timestamp: 0, traceback: [] } });
  await expect(sandbox.spawnDuplexProcess({ command: process.execPath, args: ["-e", ""] })).rejects.toThrow("failed to start");
  const dir = written[0]!.path.replace(/\/[^/]+$/, "");
  expect(deleted).toEqual([dir]);
  expect(existsSync(dir)).toBe(false);
});

it("preserves binary stdin/stdout/stderr and real exit codes without a PTY", async () => {
  const { sandbox, port, run } = await fixture();
  await sandbox.setEnvVars({ COMMON: "inherited" });
  const child = await sandbox.spawnDuplexProcess({
    command: process.execPath,
    cwd: process.cwd(),
    args: ["-e", "if(process.env.COMMON !== 'inherited') process.exit(99); process.stdin.on('data', b => { process.stdout.write(b); process.stderr.write(b); }); process.stdin.on('end', () => process.exitCode = 7)"],
  });
  expect((await fetch(`http://127.0.0.1:${port}/ready`)).status).toBe(401);
  expect(run).toHaveBeenCalledWith(expect.any(String), 120_000, true);
  const stdout = new Response(child.stdout).arrayBuffer();
  const stderr = new Response(child.stderr).arrayBuffer();
  const writer = child.stdin.getWriter();
  await writer.write(Uint8Array.of(0, 255, 10, 13, 65));
  await writer.write(Uint8Array.of(66, 128));
  await writer.close();
  expect(new Uint8Array(await stdout)).toEqual(Uint8Array.of(0, 255, 10, 13, 65, 66, 128));
  expect(new Uint8Array(await stderr)).toEqual(Uint8Array.of(0, 255, 10, 13, 65, 66, 128));
  expect(await child.exited).toEqual({ code: 7, signal: null });
  await expect(writer.write(Uint8Array.of(1))).rejects.toThrow();
});

it("retries a lost stdin acknowledgement without duplicating the chunk", async () => {
  const { sandbox } = await fixture();
  const realFetch = globalThis.fetch;
  let interrupted = false;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
    const response = await realFetch(url, init);
    if (String(url).endsWith("/stdin") && !interrupted) {
      interrupted = true;
      await response.body?.cancel();
      throw new Error("stdin acknowledgement connection lost");
    }
    return response;
  });
  const child = await sandbox.spawnDuplexProcess({
    command: process.execPath,
    cwd: process.cwd(),
    args: ["-e", "process.stdin.on('data', b => process.stdout.write(b)); process.stdin.on('end', () => process.exit(0))"],
  });
  const stdout = new Response(child.stdout).text();
  const stderr = new Response(child.stderr).text();
  const writer = child.stdin.getWriter();
  await writer.write(new TextEncoder().encode("once"));
  await writer.close();
  await expect(child.exited).resolves.toEqual({ code: 0, signal: null });
  await expect(stdout).resolves.toBe("once");
  await stderr;
});

it("captures output when a child exits before the stream requests attach", async () => {
  const { sandbox } = await fixture();
  const child = await sandbox.spawnDuplexProcess({
    command: process.execPath,
    cwd: process.cwd(),
    args: ["-e", "process.stdout.write('early-out'); process.stderr.write('early-err')"],
  });
  const stdout = new Response(child.stdout).text();
  const stderr = new Response(child.stderr).text();
  expect(await child.exited).toEqual({ code: 0, signal: null });
  expect(await stdout).toBe("early-out");
  expect(await stderr).toBe("early-err");
});

it("terminates a sandbox child with the requested signal", async () => {
  const { sandbox } = await fixture();
  const child = await sandbox.spawnDuplexProcess({ command: process.execPath, cwd: process.cwd(), args: ["-e", "setInterval(() => {}, 1000)"] });
  const stdout = new Response(child.stdout).text();
  const stderr = new Response(child.stderr).text();
  await child.kill("SIGKILL");
  expect(await child.exited).toEqual({ code: null, signal: "SIGKILL" });
  await Promise.all([stdout, stderr]);
});


it("recovers exit observation after a disconnected request without treating it as process exit", async () => {
  const { sandbox } = await fixture();
  const realFetch = globalThis.fetch;
  let interrupted = false;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
    if (String(url).endsWith("/exit") && !interrupted) {
      interrupted = true;
      // Lose the actual HTTP observation, not the sandbox process.
      await realFetch(url, { ...init, signal: AbortSignal.abort(new Error("exit connection lost")) });
    }
    return realFetch(url, init);
  });
  const child = await sandbox.spawnDuplexProcess({ command: process.execPath, cwd: process.cwd(), args: ["-e", "process.stdin.resume(); process.stdin.on('end', () => process.exit(7))"] });
  const streams = Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
  let settled = false;
  void child.exited.then(() => { settled = true; }, () => { settled = true; });
  await new Promise(resolve => setTimeout(resolve, 400));
  const settledBeforeExit = settled;
  await child.stdin.getWriter().close();
  const outcome = await child.exited.catch(error => error);
  await streams;
  expect(settledBeforeExit).toBe(false);
  expect(outcome).toEqual({ code: 7, signal: null });
});

it("retries an ordinary stream disconnect before delivering payload", async () => {
  const { sandbox } = await fixture({ dropStdoutBeforeFirstChunk: true });
  const child = await sandbox.spawnDuplexProcess({
    command: process.execPath,
    cwd: process.cwd(),
    args: ["-e", "setTimeout(() => process.stdout.write('retry-ok'), 100)"],
  });
  const stdout = new Response(child.stdout).text();
  const stderr = new Response(child.stderr).text();
  await expect(child.exited).resolves.toEqual({ code: 0, signal: null });
  await expect(stdout).resolves.toBe("retry-ok");
  await stderr;
});

it("reconnects after a mid-stream service disconnect without replaying ACP bytes", async () => {
  const { sandbox } = await fixture({ dropStdoutAfterFirstChunk: true });
  const child = await sandbox.spawnDuplexProcess({
    command: process.execPath,
    cwd: process.cwd(),
    args: ["-e", "process.stdout.write('first'); setTimeout(() => { process.stdout.write('second'); }, 100)"],
  });
  const stdout = new Response(child.stdout).text();
  const stderr = new Response(child.stderr).text();
  await expect(child.exited).resolves.toEqual({ code: 0, signal: null });
  await expect(stdout).resolves.toBe("firstsecond");
  await stderr.catch(() => undefined);
});

it("detaches and retries both stdio streams during a checkpoint handoff", async () => {
  const { sandbox, port } = await fixture();
  const child = await sandbox.spawnDuplexProcess({
    command: process.execPath,
    cwd: process.cwd(),
    args: ["-e", "process.stdin.on('data', b => { process.stdout.write(b); process.stderr.write(b); }); process.stdin.on('end', () => process.exit(0))"],
  });
  const stdout = new Response(child.stdout).text();
  const stderr = new Response(child.stderr).text();
  const endpoint = vi.mocked(sandbox.serviceEndpoint);
  let transientFailures = 2;
  endpoint.mockImplementation(async () => {
    if (transientFailures > 0) {
      transientFailures -= 1;
      throw new Error("checkpoint route is temporarily unavailable");
    }
    return { endpoint: `http://127.0.0.1:${port}`, headers: undefined };
  });
  const resume = await child.suspendForCheckpoint();
  const writer = child.stdin.getWriter();
  await writer.write(new TextEncoder().encode("during-checkpoint"));
  await resume();
  await writer.close();
  await expect(child.exited).resolves.toEqual({ code: 0, signal: null });
  await expect(stdout).resolves.toBe("during-checkpoint");
  await expect(stderr).resolves.toBe("during-checkpoint");
  expect(endpoint.mock.calls.length).toBeGreaterThan(5);
});

it("keeps silent raw stdio usable beyond fetch idle deadlines without injecting heartbeat bytes", async () => {
  const { sandbox } = await fixture();
  const original = getGlobalDispatcher();
  // Accelerate real Undici deadlines, respecting an explicit no-idle-timeout
  // policy. fetch supplies 300s itself; request can explicitly opt out.
  const dispatcher = new Agent();
  const dispatch = dispatcher.dispatch.bind(dispatcher);
  dispatcher.dispatch = (options, handler) => dispatch({
    ...options, headersTimeout: 100,
    bodyTimeout: options.bodyTimeout === 0 ? 0 : 100,
  }, handler);
  setGlobalDispatcher(dispatcher);
  try {
    const child = await sandbox.spawnDuplexProcess({ command: process.execPath, cwd: process.cwd(), args: ["-e", "process.stdin.on('data', b => { process.stdout.write(b); process.stderr.write(b); });"] });
    const stdout = new Response(child.stdout).text().catch(error => error);
    const stderr = new Response(child.stderr).text().catch(error => error);
    await new Promise(resolve => setTimeout(resolve, 1_600));
    const writer = child.stdin.getWriter();
    await writer.write(new TextEncoder().encode("after idle"));
    await writer.close();
    const outcome = await child.exited.catch(error => error);
    expect(await stdout).toBe("after idle");
    expect(await stderr).toBe("after idle");
    expect(outcome).toEqual({ code: 0, signal: null });
  } finally {
    setGlobalDispatcher(original);
    await dispatcher.destroy();
  }
});

it("rejects lost exit observation with its cause instead of inventing a successful exit", async () => {
  const { sandbox } = await fixture();
  const realFetch = globalThis.fetch;
  const cause = new Error("relay unavailable");
  vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
    if (String(url).endsWith("/exit")) throw cause;
    return realFetch(url, init);
  });
  const child = await sandbox.spawnDuplexProcess({ command: process.execPath, cwd: process.cwd(), args: ["-e", "process.stdin.resume()"] });
  const streams = Promise.allSettled([new Response(child.stdout).text(), new Response(child.stderr).text()]);
  try {
    const error = await child.exited.catch(error => error);
    expect(error).toMatchObject({ cause });
    expect(error.message).toContain("phase=exit_observation");
    expect(error.message).toContain("sandbox=sb-1");
    expect(error.message).toContain("unconfirmed");
  } finally {
    await child.kill("SIGKILL");
    await streams;
  }
});

it("does not accept malformed exit receipts as proof of process exit", async () => {
  const { sandbox } = await fixture();
  const realFetch = globalThis.fetch;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
    if (String(url).endsWith("/exit")) return Response.json({ code: null, signal: null });
    return realFetch(url, init);
  });
  const child = await sandbox.spawnDuplexProcess({ command: process.execPath, cwd: process.cwd(), args: ["-e", "process.stdin.resume()"] });
  const streams = Promise.allSettled([new Response(child.stdout).text(), new Response(child.stderr).text()]);
  try {
    await expect(child.exited).rejects.toMatchObject({ cause: { message: "Invalid OpenSandbox child exit response" } });
  } finally {
    await child.kill("SIGKILL");
    await streams;
  }
});

it.skipIf(process.env.OMA_STDIO_LONG_TEST !== "1")("keeps a real relay child silent beyond five minutes and confirms exit", async () => {
  const { sandbox } = await fixture();
  const child = await sandbox.spawnDuplexProcess({ command: process.execPath, cwd: process.cwd(), args: ["-e", "setTimeout(() => { process.stdout.write('DONE'); process.stderr.write('cleanup'); }, 310000)"] });
  const output = Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
  try {
    expect(await Promise.all([child.exited, output])).toEqual([
      { code: 0, signal: null }, ["DONE", "cleanup"],
    ]);
  } finally {
    await child.kill("SIGKILL");
    await output.catch(() => undefined);
  }
}, 330_000);

it("reports a failed child spawn and allows idempotent termination", async () => {
  const { sandbox } = await fixture();
  const child = await sandbox.spawnDuplexProcess({ command: process.execPath, cwd: "/openma-missing-test-directory", args: ["-e", ""] });
  const stdout = new Response(child.stdout).text();
  const stderr = new Response(child.stderr).text();
  expect(await child.exited).toEqual({ code: 127, signal: null });
  await child.kill();
  await Promise.all([stdout, stderr]);
});

it("launches startManagedProcess with a wiped replacement environment and keeps secrets off argv", async () => {
  const { sandbox, run } = await fixture();
  await sandbox.setEnvVars({ LEAKED_SESSION_ENV: "must-not-appear" });
  const probeFile = `/tmp/openma-managed-probe-${Date.now()}.json`;
  const handle = await sandbox.startManagedProcess({
    command: process.execPath,
    cwd: process.cwd(),
    env: { MANAGED_ONLY: "clean-secret-value", PROBE_FILE: probeFile },
    args: ["-e", "require('node:fs').writeFileSync(process.env.PROBE_FILE, JSON.stringify({ managed: process.env.MANAGED_ONLY, leaked: process.env.LEAKED_SESSION_ENV ?? null, path: process.env.PATH ?? null }))"],
  });
  try {
    expect(handle.id).toMatch(/^opensandbox-managed_/);
    await vi.waitFor(async () => {
      expect(await handle.getStatus()).toBe("completed");
    }, { timeout: 5_000 });
    const { readFileSync } = await import("node:fs");
    expect(JSON.parse(readFileSync(probeFile, "utf8"))).toEqual({
      managed: "clean-secret-value",
      leaked: null,
      path: null,
    });
    expect(run.mock.calls[0]![0]).not.toContain("clean-secret-value");
  } finally {
    rmSync(probeFile, { force: true });
  }
});

it("rejects non-absolute managed executables and supports killing a running managed process", async () => {
  const { sandbox } = await fixture();
  await expect(sandbox.startManagedProcess({ command: "node", env: {} })).rejects.toThrow(/absolute executable/i);
  const handle = await sandbox.startManagedProcess({
    command: process.execPath,
    cwd: process.cwd(),
    env: {},
    args: ["-e", "setInterval(() => {}, 1000)"],
  });
  expect(await handle.getStatus()).toBe("running");
  await handle.kill("SIGKILL");
  await vi.waitFor(async () => {
    expect(await handle.getStatus()).toBe("failed");
  }, { timeout: 5_000 });
});

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function trackedStream(options: {
  chunks?: string[];
  closeAfterChunks?: boolean;
  onCancel?: (reason: unknown) => void | Promise<void>;
} = {}) {
  let cancelled = false;
  let cancelReason: unknown;
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const encoder = new TextEncoder();
  const pending = [...(options.chunks ?? [])];
  const stream = new ReadableStream<Uint8Array>({
    start(c) { controller = c; },
    pull(c) {
      const next = pending.shift();
      if (next !== undefined) {
        c.enqueue(encoder.encode(next));
        if (options.closeAfterChunks && pending.length === 0) c.close();
      } else if (options.closeAfterChunks) {
        c.close();
      }
    },
    async cancel(reason) {
      cancelled = true;
      cancelReason = reason;
      await options.onCancel?.(reason);
    },
  });
  return {
    stream,
    push: (text: string) => controller.enqueue(encoder.encode(text)),
    close: () => controller.close(),
    isCancelled: () => cancelled,
    cancelReason: () => cancelReason,
  };
}

describe("ReconnectableOutput lifecycle", () => {
  it("cancel() while suspended unblocks suspended waiters, clears the gate, and keeps post-cancel resume/suspend as no-ops", async () => {
    const source1 = trackedStream({ chunks: ["hello"] });
    const open = vi.fn(async () => source1.stream);
    const onFailure = vi.fn();
    const output = new ReconnectableOutput(open, onFailure, () => false);

    await output.ready();
    const consumer = output.stream.getReader();
    const first = await consumer.read();
    expect(new TextDecoder().decode(first.value)).toBe("hello");

    // Start a pull that awaits the underlying reader, then suspend for checkpoint.
    const pendingRead = consumer.read();
    const resume = await output.suspendForCheckpoint();
    expect(source1.isCancelled()).toBe(true);

    // A second concurrent suspend queues behind the same resume gate.
    let secondSuspendResolved = false;
    const secondSuspend = output.suspendForCheckpoint().then((fn) => {
      secondSuspendResolved = true;
      return fn;
    });
    await Promise.resolve();
    expect(secondSuspendResolved).toBe(false);

    // Cancelling the consumer stream while suspended must reject/unblock waiters and clear the gate.
    await consumer.cancel("consumer-stop");
    await expect(pendingRead).resolves.toEqual({ value: undefined, done: true });
    const secondResume = await secondSuspend;
    expect(secondSuspendResolved).toBe(true);
    expect(onFailure).not.toHaveBeenCalled();

    // Invoking the returned resume callbacks or suspendForCheckpoint() afterward is a safe no-op.
    await expect(resume()).resolves.toBeUndefined();
    await expect(secondResume()).resolves.toBeUndefined();
    const postCancelResume = await output.suspendForCheckpoint();
    await expect(postCancelResume()).resolves.toBeUndefined();
    await expect(output.ready()).rejects.toThrow(/did not connect/i);
    expect(open).toHaveBeenCalledTimes(1);
    expect(onFailure).not.toHaveBeenCalled();
  });

  it("fail() while suspended reports failure at most once across concurrent failures/cancels and blocks post-close resurrection", async () => {
    const source1 = trackedStream();
    const open = vi.fn(async () => source1.stream);
    const onFailure = vi.fn();
    const output = new ReconnectableOutput(open, onFailure, () => false);

    await output.ready();
    const consumer = output.stream.getReader();
    const pendingRead = consumer.read();
    const resume = await output.suspendForCheckpoint();
    const secondSuspend = output.suspendForCheckpoint();

    const primaryError = new Error("checkpoint-failure");
    const secondaryError = new Error("duplicate-failure");
    output.fail(primaryError);
    output.fail(secondaryError);
    await consumer.cancel("late-cancel").catch(() => undefined);

    await expect(pendingRead).rejects.toThrow("checkpoint-failure");
    const secondResume = await secondSuspend;
    expect(onFailure).toHaveBeenCalledTimes(1);
    expect(onFailure).toHaveBeenCalledWith(primaryError);

    // Resume, suspend, and ready after fail() must neither reconnect nor resurrect state.
    await expect(resume()).resolves.toBeUndefined();
    await expect(secondResume()).resolves.toBeUndefined();
    const postFailResume = await output.suspendForCheckpoint();
    await expect(postFailResume()).resolves.toBeUndefined();
    await expect(output.ready()).rejects.toThrow(/did not connect/i);
    expect(open).toHaveBeenCalledTimes(1);
    expect(onFailure).toHaveBeenCalledTimes(1);
  });

  it("fail() when resume reconnect exhausts retries reports failure once and unblocks waiters", async () => {
    const source1 = trackedStream();
    let calls = 0;
    const open = vi.fn(async () => {
      calls += 1;
      if (calls === 1) return source1.stream;
      throw new Error("route unavailable");
    });
    const onFailure = vi.fn();
    const output = new ReconnectableOutput(open, onFailure, () => false, {
      resumeTimeoutMs: 30,
      initialRetryDelayMs: 5,
    });

    await output.ready();
    const consumer = output.stream.getReader();
    const pendingRead = consumer.read();
    const resume = await output.suspendForCheckpoint();
    const secondSuspend = output.suspendForCheckpoint();

    await expect(resume()).rejects.toThrow("route unavailable");
    await expect(pendingRead).rejects.toThrow("route unavailable");
    const secondResume = await secondSuspend;
    await expect(secondResume()).resolves.toBeUndefined();

    const callsAfterFailure = open.mock.calls.length;
    output.fail(new Error("redundant"));
    await expect(resume()).resolves.toBeUndefined();
    const postFailResume = await output.suspendForCheckpoint();
    await expect(postFailResume()).resolves.toBeUndefined();
    expect(onFailure).toHaveBeenCalledTimes(1);
    expect(open).toHaveBeenCalledTimes(callsAfterFailure);
  });

  it("fail() while active cancels the active reader and reports failure once even with subsequent cancel/fail", async () => {
    const source1 = trackedStream();
    const open = vi.fn(async () => source1.stream);
    const onFailure = vi.fn();
    const output = new ReconnectableOutput(open, onFailure, () => false);

    await output.ready();
    const boom = new Error("active-stream-boom");
    output.fail(boom);
    output.fail(new Error("second-boom"));

    await vi.waitFor(() => {
      expect(source1.isCancelled()).toBe(true);
    });
    expect(source1.cancelReason()).toBe(boom);
    expect(onFailure).toHaveBeenCalledTimes(1);
    expect(onFailure).toHaveBeenCalledWith(boom);
    await expect(output.stream.getReader().read()).rejects.toThrow("active-stream-boom");
    const noopResume = await output.suspendForCheckpoint();
    await expect(noopResume()).resolves.toBeUndefined();
    expect(open).toHaveBeenCalledTimes(1);
  });

  it("handles concurrent cancel() during an async reader.cancel() inside suspendForCheckpoint() without reconnecting", async () => {
    const cancelStarted = deferred<void>();
    const finishCancel = deferred<void>();
    const source1 = trackedStream({
      onCancel: async () => {
        cancelStarted.resolve();
        await finishCancel.promise;
      },
    });
    const open = vi.fn(async () => source1.stream);
    const onFailure = vi.fn();
    const output = new ReconnectableOutput(open, onFailure, () => false);

    await output.ready();
    const suspendPromise = output.suspendForCheckpoint();
    await cancelStarted.promise;

    // Consumer cancels while suspendForCheckpoint() is still awaiting previousReader.cancel().
    await output.stream.cancel("cancel-during-reader-cancel");
    finishCancel.resolve();

    const resume = await suspendPromise;
    await expect(resume()).resolves.toBeUndefined();
    expect(source1.isCancelled()).toBe(true);
    expect(open).toHaveBeenCalledTimes(1);
    expect(onFailure).not.toHaveBeenCalled();
  });

  it("cancels a late-arriving stream if cancel() completes while connect() is in flight", async () => {
    const openStarted = deferred<void>();
    const openDeferred = deferred<ReadableStream<Uint8Array>>();
    const open = vi.fn(async () => {
      openStarted.resolve();
      return openDeferred.promise;
    });
    const onFailure = vi.fn();
    const output = new ReconnectableOutput(open, onFailure, () => false);

    const readyPromise = output.ready();
    await openStarted.promise;

    await output.stream.cancel("cancel-during-connect");

    const lateSource = trackedStream({ chunks: ["leaked"] });
    openDeferred.resolve(lateSource.stream);

    await expect(readyPromise).rejects.toThrow(/did not connect/i);
    await vi.waitFor(() => {
      expect(lateSource.isCancelled()).toBe(true);
    });
    expect(open).toHaveBeenCalledTimes(1);
    expect(onFailure).not.toHaveBeenCalled();
  });

  it("cancels a late-arriving pre-checkpoint stream without clobbering a newer post-checkpoint connection", async () => {
    const open1Started = deferred<void>();
    const open1Deferred = deferred<ReadableStream<Uint8Array>>();
    const freshSource = trackedStream({ chunks: ["fresh-bytes"], closeAfterChunks: true });
    let terminal = false;
    let callCount = 0;
    const open = vi.fn(async () => {
      callCount += 1;
      if (callCount === 1) {
        open1Started.resolve();
        return open1Deferred.promise;
      }
      return freshSource.stream;
    });
    const onFailure = vi.fn();
    const output = new ReconnectableOutput(open, onFailure, () => terminal);

    const consumer = output.stream.getReader();
    const readPromise = consumer.read();
    await open1Started.promise;

    // Suspend and resume cleanly to a fresh active connection while open #1 is still in flight.
    const resume = await output.suspendForCheckpoint();
    await resume();

    // Now the stale pre-checkpoint open #1 resolves; it must be cancelled and must not replace freshSource.
    const staleSource = trackedStream({ chunks: ["stale-bytes"] });
    open1Deferred.resolve(staleSource.stream);

    await vi.waitFor(() => {
      expect(staleSource.isCancelled()).toBe(true);
    });
    const first = await readPromise;
    expect(new TextDecoder().decode(first.value)).toBe("fresh-bytes");
    terminal = true;
    await expect(consumer.read()).resolves.toEqual({ value: undefined, done: true });
    expect(onFailure).not.toHaveBeenCalled();
  });

  it("cancels a late-arriving stream if fail() runs while resume() connect() is in flight", async () => {
    const source1 = trackedStream();
    const open2Started = deferred<void>();
    const open2Deferred = deferred<ReadableStream<Uint8Array>>();
    let callCount = 0;
    const open = vi.fn(async () => {
      callCount += 1;
      if (callCount === 1) return source1.stream;
      open2Started.resolve();
      return open2Deferred.promise;
    });
    const onFailure = vi.fn();
    const output = new ReconnectableOutput(open, onFailure, () => false);

    await output.ready();
    const resume = await output.suspendForCheckpoint();
    const resumePromise = resume();
    await open2Started.promise;

    const failure = new Error("failed-while-resuming");
    output.fail(failure);

    const lateResumeSource = trackedStream({ chunks: ["should-cancel"] });
    open2Deferred.resolve(lateResumeSource.stream);

    await expect(resumePromise).resolves.toBeUndefined();
    await vi.waitFor(() => {
      expect(lateResumeSource.isCancelled()).toBe(true);
    });
    expect(onFailure).toHaveBeenCalledTimes(1);
    expect(onFailure).toHaveBeenCalledWith(failure);
    expect(open).toHaveBeenCalledTimes(2);
  });
});
