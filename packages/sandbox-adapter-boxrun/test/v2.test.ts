import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocketServer } from "ws";
import {
  RetryableSandboxError,
  SandboxGoneError,
  type SandboxPlan,
} from "@open-managed-agents/sandbox";

import {
  BOXRUN_DEFAULT_IMAGE,
  BOXRUN_PROVIDER,
  BoxRunSandbox,
  optionsFromEnvironment,
} from "../src/boxrun";
import { createBoxRunV2Adapter } from "../src/v2";

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function sse(...blocks: string[]): Response {
  const encoder = new TextEncoder();
  return new Response(new ReadableStream({
    start(controller) {
      for (const block of blocks) controller.enqueue(encoder.encode(block));
      controller.close();
    },
  }), { status: 200, headers: { "content-type": "text/event-stream" } });
}

function installFetch(handler: (url: string, init: RequestInit) => Response | Promise<Response>) {
  const mock = vi.fn(async (input: URL | RequestInfo, init: RequestInit = {}) => handler(String(input), init));
  globalThis.fetch = mock as typeof fetch;
  return mock;
}

const scope = { workspaceId: "ws_1", environmentId: "env_1", sessionId: "sess_1", workId: "work_1" };
const plan = (overrides: Partial<SandboxPlan> = {}): SandboxPlan => ({
  from: { image: BOXRUN_DEFAULT_IMAGE },
  egress: null,
  stores: [],
  outputs: { bindingId: "out_1", mountPath: "/mnt/session/outputs" },
  idleMs: 60_000,
  labels: { workspaceId: "ws_1", sessionId: "sess_1" },
  ...overrides,
});

describe("BoxRunSandbox FullHarnessSandboxPort & createBoxRunV2Adapter", () => {
  it("supports duplex WebSocket stdio, stdin_eof, kill signal, startManagedProcess, and runtime lifecycle", async () => {
    const wss = new WebSocketServer({ port: 0 });
    await new Promise<void>((resolve) => wss.once("listening", resolve));
    const { port } = wss.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${port}/v1/default`;

    let wsMode: "echo" | "kill" | "invalid-json" | "error-msg" | "error-default" | "close-early" | "exit-null" | "ws-exec" = "echo";
    const wsReceived: Array<{ isBinary: boolean; data: string }> = [];
    const signals: number[] = [];
    const execBodies: Array<Record<string, unknown>> = [];
    let boxStatus = "running";

    wss.on("connection", (ws, req) => {
      if (wsMode === "ws-exec") {
        ws.send(Buffer.concat([Buffer.from([1]), Buffer.from("ws-ok")]), { binary: true });
        ws.send(JSON.stringify({ type: "exit", exit_code: 0 }));
        ws.close();
        return;
      }
      if (wsMode === "invalid-json") { ws.send("bad-json"); return; }
      if (wsMode === "error-msg") { ws.send(JSON.stringify({ type: "error", message: "boom" })); return; }
      if (wsMode === "error-default") { ws.send(JSON.stringify({ type: "error" })); return; }
      if (wsMode === "close-early") { ws.close(); return; }
      if (wsMode === "exit-null") { ws.send(JSON.stringify({ type: "exit" })); ws.close(); return; }
      if (wsMode === "kill") {
        ws.on("message", () => {});
        return;
      }
      ws.on("message", (data, isBinary) => {
        wsReceived.push({ isBinary, data: isBinary ? Buffer.from(data as Uint8Array).toString("utf8") : String(data) });
        if (isBinary) {
          ws.send(Buffer.alloc(0), { binary: true });
          ws.send(Buffer.concat([Buffer.from([1]), Buffer.from(data as Uint8Array)]), { binary: true });
          ws.send(Buffer.concat([Buffer.from([2]), Buffer.from("err:")]), { binary: true });
          ws.send(Buffer.concat([Buffer.from([9]), Buffer.from("ignored")]), { binary: true });
          ws.send(JSON.stringify({ type: "keepalive" }));
        } else if (String(data) === JSON.stringify({ type: "stdin_eof" })) {
          ws.send(JSON.stringify({ type: "exit", exit_code: req.url?.includes("attach") ? 7 : 1 }));
          ws.close();
        }
      });
    });

    try {
      installFetch((url, init) => {
        const path = new URL(url).pathname;
        if (path.endsWith("/boxes") && init.method === "POST") return json({ box_id: "box-1" });
        if (path.endsWith("/boxes/box-1") && (!init.method || init.method === "GET")) {
          if (boxStatus === "missing") return new Response("gone", { status: 404 });
          if (boxStatus === "error") return new Response("boom", { status: 500 });
          if (boxStatus === "unset") return json({ box_id: "box-1" });
          return json({ box_id: "box-1", status: boxStatus });
        }
        if (path.endsWith("/stop") && init.method === "POST") {
          if (boxStatus === "missing") return new Response("gone", { status: 404 });
          if (boxStatus === "error") return new Response("bad", { status: 500 });
          boxStatus = "stopped";
          return json({ box_id: "box-1", status: "stopped" });
        }
        if (path.endsWith("/start") && init.method === "POST") {
          if (boxStatus === "missing") return new Response("gone", { status: 404 });
          if (boxStatus === "error") return new Response("bad", { status: 500 });
          boxStatus = "running";
          return json({ box_id: "box-1", status: "running" });
        }
        if (path.endsWith("/signal") && init.method === "POST") {
          const parsed = JSON.parse(String(init.body)) as { signal: number };
          signals.push(parsed.signal);
          for (const sock of wss.clients) {
            sock.send(JSON.stringify({ type: "exit", exit_code: 128 + parsed.signal }));
            sock.close();
          }
          return new Response(null, { status: 204 });
        }
        if (path.endsWith("/exec") && init.method === "POST") {
          execBodies.push(JSON.parse(String(init.body)) as Record<string, unknown>);
          if (boxStatus === "missing") return new Response("gone", { status: 404 });
          if (boxStatus === "error") return new Response("exec-fail", { status: 500 });
          return json({ execution_id: `exec-${execBodies.length}` });
        }
        if (path.endsWith("/output")) {
          const lastArgs = (execBodies.at(-1)?.args as string[] | undefined) ?? [];
          if (lastArgs[1] === "pwd") {
            return sse(
              `event: stdout\ndata: {"data":"${Buffer.from("/workspace\n").toString("base64")}"}\n\n`,
              'event: exit\ndata: {"exit_code":0}\n\n',
            );
          }
          if (lastArgs[1]?.includes("'/oma'")) {
            return sse('event: exit\ndata: {"exit_code":0}\n\n');
          }
          return boxStatus === "no-exit"
            ? sse('event: stdout\ndata: {"data":"b2s="}\n\n')
            : sse('event: stdout\ndata: {"data":"b2s="}\n\n', 'event: exit\ndata: {"exit_code":0}\n\n');
        }
        if (init.method === "DELETE") return new Response(null, { status: 204 });
        throw new Error(`unexpected ${url}`);
      });

      const sandbox = new BoxRunSandbox({ baseUrl, bearerToken: "tok", executionTransport: "sse" });
      expect(sandbox.runtimeCapabilities()).toEqual({ lease: false, suspend: ["filesystem"], checkpoint: [] });
      expect(await sandbox.status()).toBe("unknown");
      expect(sandbox.runtimeHandle().provider).toBe(BOXRUN_PROVIDER);

      // Register command secrets + set env vars
      await sandbox.setEnvVars({ BASE: "1", REMOVE_ME: "x" });
      sandbox.registerCommandSecrets("git", { GIT_TOKEN: "secret" });

      // Duplex echo round-trip with unset env + command secret
      const proc = await sandbox.spawnDuplexProcess({
        command: "git",
        args: ["status"],
        env: { EXTRA: "2", REMOVE_ME: undefined },
        cwd: "/workspace/repo",
      });
      const stdoutP = new Response(proc.stdout).text();
      const stderrP = new Response(proc.stderr).text();
      const writer = proc.stdin.getWriter();
      await writer.write(new TextEncoder().encode("ping"));
      await writer.close();
      expect(await stdoutP).toBe("ping");
      expect(await stderrP).toBe("err:");
      expect(await proc.exited).toEqual({ code: 7, signal: null });
      expect(await proc.confirmSandboxGone!()).toBe(false);
      expect(wsReceived).toEqual([
        { isBinary: true, data: "ping" },
        { isBinary: false, data: '{"type":"stdin_eof"}' },
      ]);
      expect(execBodies.find((b) => b.command === "/usr/bin/env")).toMatchObject({
        command: "/usr/bin/env",
        args: ["-u", "REMOVE_ME", "--", "git", "status"],
        env: { BASE: "1", GIT_TOKEN: "secret", EXTRA: "2" },
        working_dir: "/workspace/repo",
        tty: false,
      });

      // Invalid env key rejected + unset without args
      await expect(sandbox.spawnDuplexProcess({ command: "echo", env: { "BAD=1": "x" } }))
        .rejects.toThrow("Invalid environment variable name");
      const unsetOnly = await sandbox.spawnDuplexProcess({ command: "env", env: { REMOVE_ME: undefined } });
      await unsetOnly.stdin.close();
      await unsetOnly.exited;

      // startManagedProcess launches /usr/bin/env -i -- ... via duplex
      wsMode = "echo";
      const managed = await sandbox.startManagedProcess({
        command: "/usr/local/bin/worker",
        args: ["--once"],
        env: { WORK_ID: "w1" },
      });
      expect(managed.id).toMatch(/^boxrun_/);
      expect(execBodies.at(-1)).toMatchObject({
        command: "/usr/bin/env",
        args: ["-i", "--", "WORK_ID=w1", "/usr/local/bin/worker", "--once"],
      });
      await vi.waitFor(async () => expect(await managed.getStatus()).toBe("failed"));

      // Kill via SIGTERM and stdin.abort (SIGKILL) + close after kill
      wsMode = "kill";
      const toKill = await sandbox.spawnDuplexProcess({ command: "sleep" });
      await toKill.kill();
      expect(await toKill.exited).toEqual({ code: null, signal: "SIGTERM" });
      expect(signals).toEqual([15]);

      const toAbort = await sandbox.spawnDuplexProcess({ command: "sleep" });
      await toAbort.stdin.abort(new Error("abort"));
      expect(await toAbort.exited).toEqual({ code: null, signal: "SIGKILL" });
      expect(signals).toEqual([15, 9]);

      // Close event after requestedSignal (without exit control frame) + signal fetch rejection swallowed
      const originalFetchRef = globalThis.fetch;
      globalThis.fetch = vi.fn(async (input: URL | RequestInfo, init?: RequestInit) => {
        if (String(input).endsWith("/signal")) {
          for (const sock of wss.clients) sock.close();
          throw new Error("signal transport failed");
        }
        return originalFetchRef(input, init);
      }) as typeof fetch;
      const toCloseAfterKill = await sandbox.spawnDuplexProcess({ command: "sleep" });
      await toCloseAfterKill.kill("SIGKILL");
      expect(await toCloseAfterKill.exited).toEqual({ code: null, signal: "SIGKILL" });
      // Writing to a closed WebSocket rejects sendFrame
      await expect(toCloseAfterKill.stdin.getWriter().write(new Uint8Array([1]))).rejects.toThrow();
      globalThis.fetch = originalFetchRef;

      // Duplex edge cases: exit-null, invalid-json, error-msg, error-default, close-early
      wsMode = "exit-null";
      const pNull = await sandbox.spawnDuplexProcess({ command: "true" });
      expect(await pNull.exited).toEqual({ code: null, signal: null });

      wsMode = "invalid-json";
      const pInv = await sandbox.spawnDuplexProcess({ command: "true" });
      await expect(pInv.exited).rejects.toThrow("invalid control frame");
      await expect(new Response(pInv.stdout).text()).rejects.toThrow("invalid control frame");

      wsMode = "error-msg";
      const pErr1 = await sandbox.spawnDuplexProcess({ command: "true" });
      await expect(pErr1.exited).rejects.toThrow("boxrun duplex attach failed: boom");

      wsMode = "error-default";
      const pErr2 = await sandbox.spawnDuplexProcess({ command: "true" });
      await expect(pErr2.exited).rejects.toThrow("unknown error");

      wsMode = "close-early";
      const pClose = await sandbox.spawnDuplexProcess({ command: "true" });
      await expect(pClose.exited).rejects.toThrow("closed before exit");

      // Stream cancelled before finish doesn't throw in finish()
      wsMode = "echo";
      const pCancel = await sandbox.spawnDuplexProcess({ command: "cat" });
      await pCancel.stdout.cancel();
      await pCancel.stderr.cancel();
      await pCancel.stdin.close();
      await pCancel.exited;

      // execRaw (SSE + WebSocket + stdin + missing exit code fallback)
      expect(await sandbox.execRaw("cat", { stdin: "hi", timeoutMs: 2_000 })).toEqual({ exitCode: 0, stdout: "ok", stderr: "" });
      boxStatus = "no-exit";
      expect(await sandbox.execRaw("echo hi")).toEqual({ exitCode: 1, stdout: "ok", stderr: "" });
      boxStatus = "running";
      wsMode = "ws-exec";
      const wsSandbox = new BoxRunSandbox({ baseUrl, existingBoxId: "box-1", executionTransport: "websocket" });
      expect(await wsSandbox.execRaw("echo ws")).toEqual({ exitCode: 0, stdout: "ws-ok", stderr: "" });

      // Runtime lifecycle: status, renewLease, suspend, resume, checkpoint
      expect(await sandbox.status()).toBe("running");
      await sandbox.renewLease();
      const cp = await sandbox.suspend({ kind: "filesystem" });
      expect(await sandbox.status()).toBe("suspended");
      await sandbox.resume(cp);
      expect(await sandbox.status()).toBe("running");
      await expect(sandbox.suspend({ kind: "memory" })).rejects.toThrow("filesystem suspension only");
      await expect(sandbox.resume({ ...cp, provider: "other" })).rejects.toThrow("only resume its own");
      await expect(sandbox.checkpoint()).rejects.toThrow("does not take live portable checkpoints");

      boxStatus = "pending";
      expect(await sandbox.status()).toBe("unknown");
      boxStatus = "unset";
      expect(await sandbox.status()).toBe("unknown");
      boxStatus = "missing";
      expect(await sandbox.status()).toBe("stopped");
      await expect(sandbox.renewLease()).rejects.toBeInstanceOf(SandboxGoneError);
      await expect(sandbox.suspend({ kind: "filesystem" })).rejects.toBeInstanceOf(SandboxGoneError);
      await expect(sandbox.resume(cp)).rejects.toBeInstanceOf(SandboxGoneError);
      await expect(sandbox.execRaw("true")).rejects.toBeInstanceOf(SandboxGoneError);
      await expect(sandbox.spawnDuplexProcess({ command: "true" })).rejects.toBeInstanceOf(SandboxGoneError);

      boxStatus = "error";
      await expect(sandbox.status()).rejects.toThrow("boxrun status failed: 500");
      await expect(sandbox.suspend({ kind: "filesystem" })).rejects.toThrow("boxrun stop failed: 500");
      await expect(sandbox.resume(cp)).rejects.toThrow("boxrun start failed: 500");
      await expect(sandbox.execRaw("true")).rejects.toThrow("boxrun exec start failed: 500");
      await expect(sandbox.spawnDuplexProcess({ command: "true" })).rejects.toThrow("boxrun duplex start failed: 500");

      boxStatus = "running";
      await sandbox.destroy();
      expect(await sandbox.status()).toBe("stopped");
    } finally {
      for (const c of wss.clients) c.terminate();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
    }

    // Socket connection error before open
    installFetch((url, init) => {
      if (url.endsWith("/boxes")) return json({ box_id: "box-closed" });
      if (url.endsWith("/exec")) return json({ execution_id: "exec-closed" });
      if (init.method === "DELETE") return new Response(null, { status: 204 });
      throw new Error(`unexpected ${url}`);
    });
    const closed = new BoxRunSandbox({ baseUrl });
    await expect(closed.spawnDuplexProcess({ command: "true" })).rejects.toThrow();
  });

  it("implements Sandbox SDK v2 lifecycle, optionsFromEnvironment, and vendor primitives", async () => {
    expect(() => optionsFromEnvironment({})).toThrow("BOXRUN_URL");
    expect(optionsFromEnvironment({
      BOXRUN_URL: "http://boxrun/v1/default",
      SANDBOX_IMAGE: "img:1",
      BOXRUN_CPUS: "2",
      BOXRUN_MEMORY_MIB: "512",
      BOXRUN_TOKEN: "tok",
      BOXRUN_EXEC_TRANSPORT: "sse",
    })).toMatchObject({ baseUrl: "http://boxrun/v1/default", cpus: 2, memoryMib: 512, bearerToken: "tok", executionTransport: "sse" });

    const boxes = new Map<string, { name?: string; status?: string }>();
    let seq = 0;
    let createPayload: Record<string, unknown> | undefined;
    let nextCreateStatus = 200;
    let nextExecExit = 0;
    let lastExecCmd = "";
    let uploaded: Uint8Array | undefined;

    installFetch((url, init) => {
      const path = new URL(url).pathname;
      if (path.endsWith("/boxes") && init.method === "POST") {
        if (nextCreateStatus !== 200) {
          const st = nextCreateStatus;
          nextCreateStatus = 200;
          return new Response("err", { status: st });
        }
        createPayload = JSON.parse(String(init.body)) as Record<string, unknown>;
        const id = `box-${++seq}`;
        boxes.set(id, { name: createPayload.name as string | undefined, status: "running" });
        return json({ box_id: id });
      }
      const match = /\/boxes\/([^/]+)(.*)$/u.exec(path);
      if (!match) return new Response("not found", { status: 404 });
      const id = decodeURIComponent(match[1]!);
      const rest = match[2] ?? "";
      if (rest === "" && (!init.method || init.method === "GET")) {
        const b = boxes.get(id);
        if (!b) return new Response("gone", { status: 404 });
        return json({ box_id: id, name: b.name, status: b.status });
      }
      if (rest === "" && init.method === "DELETE") {
        if (!boxes.has(id)) return new Response("gone", { status: 404 });
        boxes.delete(id);
        return new Response(null, { status: 204 });
      }
      if (rest === "/stop" && init.method === "POST") {
        const b = boxes.get(id);
        if (!b) return new Response("gone", { status: 404 });
        b.status = "stopped";
        return json({ box_id: id, status: "stopped" });
      }
      if (rest === "/start" && init.method === "POST") {
        const b = boxes.get(id);
        if (!b) return new Response("gone", { status: 404 });
        b.status = "running";
        return json({ box_id: id, status: "running" });
      }
      if (rest === "/exec" && init.method === "POST") {
        const parsed = JSON.parse(String(init.body)) as { args?: string[] };
        lastExecCmd = parsed.args?.[1] ?? "";
        return json({ execution_id: "e1" });
      }
      if (rest.endsWith("/output")) {
        if (lastExecCmd === "pwd") {
          return sse(
            `event: stdout\ndata: {"data":"${Buffer.from("/workspace\n").toString("base64")}"}\n\n`,
            'event: exit\ndata: {"exit_code":0}\n\n',
          );
        }
        const code = nextExecExit;
        nextExecExit = 0;
        return sse(`event: stderr\ndata: ${JSON.stringify({ data: Buffer.from("err").toString("base64") })}\n\n`, `event: exit\ndata: {"exit_code":${code}}\n\n`);
      }
      if (rest === "/files" && init.method === "PUT") {
        uploaded = init.body as Uint8Array;
        return new Response(null, { status: 204 });
      }
      if (rest === "/files") {
        if (url.includes("missing")) return new Response("missing", { status: 404 });
        if (url.includes("broken")) return new Response("broken", { status: 500 });
        return new Response(uploaded, { status: 200 });
      }
      return new Response("unexpected", { status: 404 });
    });

    const adapter = createBoxRunV2Adapter({
      connection: { baseUrl: "http://boxrun/v1/default/", bearerToken: "tok", cpus: 2, memoryMib: 512, executionTransport: "sse" },
      channels: ["github.com"],
    });
    const signal = new AbortController().signal;
    expect(adapter.name).toBe(BOXRUN_PROVIDER);
    expect(adapter.lifecycle.handle).toBe("changes");
    expect(adapter.lifecycle.maxLifetimeMs).toBeNull();
    expect(adapter.lifecycle.snapshotEnvironment).toBeUndefined();

    // Environment snapshot -> gone
    expect(await adapter.lifecycle.acquire({
      scope,
      plan: plan({ from: { environmentSnapshot: { adapter: BOXRUN_PROVIDER, ref: "snap" } } }),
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
    expect(createPayload).toMatchObject({
      image: BOXRUN_DEFAULT_IMAGE,
      cpus: 2,
      memory_mib: 512,
      network: { outbound: { mode: "enabled", allow_net: ["api.example.com", "github.com"] } },
    });

    // Acquire with open egress & minimal connection
    const minimalAdapter = createBoxRunV2Adapter({ connection: { baseUrl: "http://boxrun/v1/default", executionTransport: "sse" } });
    expect(await minimalAdapter.lifecycle.acquire({
      scope,
      plan: plan({
        egress: {
          scope: { workspaceId: "ws_1", sessionId: "sess_1", generation: 1 },
          networking: { type: "unrestricted" },
          substitutions: [],
        },
      }),
      signal,
    })).not.toBe("gone");

    // Vendor primitives
    expect(adapter.vendor.sandboxIdentity!(acquired.runtime)).toBe(acquired.handle.runtimeId);
    expect(adapter.vendor.asSandboxPort!(acquired.runtime)).toBe(acquired.runtime);
    await adapter.vendor.setEnv(acquired.runtime, { K: "V" });
    expect(await adapter.vendor.exec(acquired.runtime, "true")).toEqual({ exitCode: 0, stdout: "", stderr: "err" });
    await adapter.vendor.writeFile(acquired.runtime, "/workspace/a.txt", new TextEncoder().encode("abc"));
    expect(await adapter.vendor.readFile(acquired.runtime, "/workspace/a.txt")).toEqual(new TextEncoder().encode("abc"));
    expect(await adapter.vendor.readFile(acquired.runtime, "/workspace/missing.txt")).toBeNull();
    await expect(adapter.vendor.readFile(acquired.runtime, "/workspace/broken.txt")).rejects.toThrow("failed: 500");

    // keepAlive, checkpoint, pause, resume, attach, discard, list, release
    expect(await adapter.lifecycle.keepAlive({ runtime: acquired.runtime, handle: acquired.handle })).toBe("alive");
    expect(await adapter.lifecycle.checkpoint({ scope, runtime: acquired.runtime, handle: acquired.handle, signal }))
      .toEqual({ provider: BOXRUN_PROVIDER, ref: acquired.handle.runtimeId, kind: "self" });
    const paused = await adapter.lifecycle.pause({ scope, runtime: acquired.runtime, handle: acquired.handle, signal });
    expect(paused).toEqual({ provider: BOXRUN_PROVIDER, ref: acquired.handle.runtimeId, kind: "self" });
    expect(await adapter.lifecycle.keepAlive({ runtime: acquired.runtime, handle: acquired.handle })).toBe("gone");

    // resume(self) restarts stopped box; resume(snapshot) -> gone
    expect(await adapter.lifecycle.resume({ scope, ref: paused, plan: plan(), signal })).not.toBe("gone");
    expect(await adapter.lifecycle.resume({ scope, ref: { provider: BOXRUN_PROVIDER, ref: "s", kind: "snapshot" }, plan: plan(), signal })).toBe("gone");

    // attach unnamed box (including omitted status), missing box, foreign handle
    boxes.set("box-unnamed", {});
    const attachedUnnamed = await adapter.lifecycle.attach({ scope, handle: { provider: BOXRUN_PROVIDER, runtimeId: "box-unnamed" }, signal });
    expect(attachedUnnamed).not.toBe("gone");
    expect(await adapter.lifecycle.attach({ scope, handle: { provider: BOXRUN_PROVIDER, runtimeId: "missing" }, signal })).toBe("gone");
    await expect(adapter.lifecycle.attach({ scope, handle: { provider: "e2b", runtimeId: "x" }, signal }))
      .rejects.toThrow("received a e2b reference");

    await adapter.lifecycle.discard({ scope, ref: paused });
    expect(await adapter.lifecycle.list({ labels: {}, signal })).toEqual([]);
    await adapter.lifecycle.release({ scope, handle: acquired.handle });
    await adapter.lifecycle.release({ scope, handle: acquired.handle }); // 404 ignored

    // Error paths: retryable/500 create, mkdir failure, aborts, attach/start/release errors
    nextCreateStatus = 503;
    await expect(adapter.lifecycle.acquire({ scope, plan: plan(), signal })).rejects.toBeInstanceOf(RetryableSandboxError);
    nextCreateStatus = 500;
    await expect(adapter.lifecycle.acquire({ scope, plan: plan(), signal })).rejects.toThrow("boxrun create failed: 500");
    nextExecExit = 1;
    await expect(adapter.lifecycle.acquire({ scope, plan: plan(), signal })).rejects.toThrow("could not prepare directories");

    const baseFetch = globalThis.fetch;
    const abort1 = new AbortController();
    globalThis.fetch = vi.fn(async (input: URL | RequestInfo, init?: RequestInit) => {
      if (String(input).endsWith("/boxes") && init?.method === "POST") {
        abort1.abort(new Error("aborted-1"));
        return json({ box_id: "box-ab1" });
      }
      return baseFetch(input, init);
    }) as typeof fetch;
    await expect(adapter.lifecycle.acquire({ scope, plan: plan(), signal: abort1.signal })).rejects.toThrow("aborted-1");

    const abort2 = new AbortController();
    globalThis.fetch = vi.fn(async (input: URL | RequestInfo, init?: RequestInit) => {
      if (String(input).endsWith("/output")) {
        abort2.abort(new Error("aborted-2"));
        return sse('event: exit\ndata: {"exit_code":0}\n\n');
      }
      if (init?.method === "DELETE") throw new Error("delete fail");
      return baseFetch(input, init);
    }) as typeof fetch;
    await expect(adapter.lifecycle.acquire({ scope, plan: plan(), signal: abort2.signal })).rejects.toThrow("aborted-2");

    // attach 503 / 500 / start 404 / start 500 / release 503 / release 500
    globalThis.fetch = vi.fn(async () => new Response("busy", { status: 503 })) as typeof fetch;
    await expect(adapter.lifecycle.attach({ scope, handle: { provider: BOXRUN_PROVIDER, runtimeId: "x" }, signal }))
      .rejects.toBeInstanceOf(RetryableSandboxError);
    await expect(adapter.lifecycle.release({ scope, handle: { provider: BOXRUN_PROVIDER, runtimeId: "x" } }))
      .rejects.toBeInstanceOf(RetryableSandboxError);

    globalThis.fetch = vi.fn(async () => new Response("boom", { status: 500 })) as typeof fetch;
    await expect(adapter.lifecycle.attach({ scope, handle: { provider: BOXRUN_PROVIDER, runtimeId: "x" }, signal }))
      .rejects.toThrow("boxrun attach failed: 500");
    await expect(adapter.lifecycle.release({ scope, handle: { provider: BOXRUN_PROVIDER, runtimeId: "x" } }))
      .rejects.toThrow("boxrun release failed: 500");

    globalThis.fetch = vi.fn(async (input: URL | RequestInfo) => (
      String(input).endsWith("/start")
        ? new Response("gone", { status: 404 })
        : json({ box_id: "x", status: "exited" })
    )) as typeof fetch;
    expect(await adapter.lifecycle.attach({ scope, handle: { provider: BOXRUN_PROVIDER, runtimeId: "x" }, signal })).toBe("gone");

    globalThis.fetch = vi.fn(async (input: URL | RequestInfo) => (
      String(input).endsWith("/start")
        ? new Response("fail", { status: 500 })
        : json({ box_id: "x", status: "stopped" })
    )) as typeof fetch;
    await expect(adapter.lifecycle.attach({ scope, handle: { provider: BOXRUN_PROVIDER, runtimeId: "x" }, signal }))
      .rejects.toThrow("boxrun start failed: 500");
  });
});
