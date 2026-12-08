import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocketServer } from "ws";

import { BoxRunSandbox, sandboxFactory } from "../src/boxrun";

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

describe("BoxRunSandbox", () => {
  it("isolates factory allocation names and targets delayed deletion by captured box ID", async () => {
    const boxes = new Map<string, string>(); const names: string[] = []; const deleted: string[] = [];
    let finishDelete!: () => void; let markDeleting!: () => void;
    const deletingStarted = new Promise<void>(resolve => { markDeleting = resolve; });
    installFetch(async (url, init) => {
      const path = new URL(url).pathname;
      if (path === "/boxes" && init.method === "POST") {
        const name = JSON.parse(String(init.body)).name as string;
        if ([...boxes.values()].includes(name)) return json({ error: "name already exists" }, 409);
        const id = `box-${names.length + 1}`; names.push(name); boxes.set(id, name);
        return json({ box_id: id });
      }
      const id = /\/boxes\/([^/]+)/.exec(path)?.[1];
      if (init.method === "DELETE" && id) {
        deleted.push(id); markDeleting();
        await new Promise<void>(resolve => { finishDelete = resolve; });
        boxes.delete(id); return new Response(null, { status: 204 });
      }
      if (path.endsWith("/exec")) {
        if (!id || !boxes.has(id)) return json({ error: "not found" }, 404);
        return json({ execution_id: "exec" });
      }
      if (path.endsWith("/output")) return sse('event: stdout\ndata: {"data":"b2s="}\n\n', 'event: exit\ndata: {"exit_code":0}\n\n');
      throw new Error(`unexpected ${url}`);
    });
    const context = { sessionId: "same-logical-session", workspaceId: "workspace", environmentId: "env", workdir: "/workspace" };
    const env = { BOXRUN_URL: "http://provider.test" };
    const a = await sandboxFactory({ ...context, allocationId: "runtime_shared_prefix_a" }, env);
    const b = await sandboxFactory({ ...context, allocationId: "runtime_shared_prefix_b" }, env);
    const legacy = await sandboxFactory(context, env);
    await a.exec("initial"); await b.exec("initial"); await legacy.exec("initial");
    expect(names).toHaveLength(3);
    expect(names[0]).not.toBe(names[1]);
    expect(names[0]).toMatch(/^oma-[a-f0-9]{30,32}$/);
    expect(names[2]).toBe("oma-same-logical-session");
    expect(sandboxFactory.capabilities?.allocationIsolation).toBe(true);
    const deleting = a.destroy!(); await deletingStarted;
    expect(await b.exec("while old delete is pending")).toContain("ok");
    finishDelete(); await deleting;
    expect(deleted).toEqual(["box-1"]);
    expect(boxes.has("box-2")).toBe(true);
    expect(await b.exec("after old delete")).toContain("ok");
  });
  it("validates configuration and the factory maps provider settings", async () => {
    expect(() => new BoxRunSandbox({ baseUrl: "" })).toThrow("baseUrl required");
    await expect(sandboxFactory({ sessionId: "session-abcdefghijklmnopqrstuvwxyz12345" } as never, {})).rejects.toThrow("BOXRUN_URL");

    const instance = await sandboxFactory(
      { sessionId: "session-abcdefghijklmnopqrstuvwxyz12345" } as never,
      {
        BOXRUN_URL: "http://boxrun/v1/default/",
        SANDBOX_IMAGE: "custom:1",
        BOXRUN_CPUS: "4",
        BOXRUN_MEMORY_MIB: "1024",
        BOXRUN_TOKEN: "token",
      },
    );
    expect(instance).toBeInstanceOf(BoxRunSandbox);
    await expect(sandboxFactory({ sessionId: "short" } as never, { BOXRUN_URL: "http://boxrun" })).resolves.toBeInstanceOf(BoxRunSandbox);
  });

  it("factory prefers an Environment-selected catalog image over SANDBOX_IMAGE", async () => {
    const env = { BOXRUN_URL: "http://boxrun", SANDBOX_IMAGE: "custom:1" };
    const selected = await sandboxFactory(
      { sessionId: "session", workdir: "/w", image: { alias: "analytics", reference: "registry.example/analytics:1" } },
      env,
    );
    expect((selected as unknown as { opts: { image?: string } }).opts.image).toBe("registry.example/analytics:1");
    const fallback = await sandboxFactory({ sessionId: "session", workdir: "/w" }, env);
    expect((fallback as unknown as { opts: { image?: string } }).opts.image).toBe("custom:1");
  });

  it("creates once, forwards auth/env/resources, and decodes streamed output", async () => {
    const calls = installFetch((url, init) => {
      if (url.endsWith("/boxes")) return json({ box_id: "box-1" });
      if (url.endsWith("/exec")) return json({ execution_id: "exec-1" });
      if (url.endsWith("/output")) {
        return sse(
          "event: stdout\ndata: {\"data\":\"aGVs\"}\n\n",
          "event: stdout\ndata: {\"data\":\"bG8=\"}\n\n"
          + "event: stderr\ndata: {\"data\":\"YmFk\"}\n\n"
          + "event: ignored\ndata: {}\n\n"
          + "event: exit\ndata: {\"exit_code\":3}\n\n",
        );
      }
      throw new Error(`unexpected ${url} ${String(init.method)}`);
    });
    const logs: string[] = [];
    const sandbox = new BoxRunSandbox({
      baseUrl: "http://boxrun/v1/default/",
      bearerToken: "secret",
      image: "image:1",
      cpus: 2,
      memoryMib: 512,
      sessionId: "abcdefghijklmnopqrstuvwxyz1234567890",
      defaultTimeoutSecs: 9,
      logger: { log: (message) => logs.push(message), warn: vi.fn() },
    });
    await sandbox.setEnvVars({ A: "1" });
    await sandbox.setEnvVars({ B: "2" });
    await expect(sandbox.exec("echo hi")).resolves.toBe("exit=3\nhello[stderr:bad]");
    await expect(sandbox.exec("echo again", 4)).resolves.toBe("exit=3\nhello[stderr:bad]");

    expect(logs).toEqual(["box created box-1 (image:1)"]);
    const create = calls.mock.calls.find(([url]) => String(url).endsWith("/boxes"));
    expect(JSON.parse(String(create?.[1]?.body))).toEqual({
      image: "image:1",
      name: "oma-abcdefghijklmnopqrstuvwxyz1234",
      cpus: 2,
      memory_mib: 512,
    });
    expect(new Headers(create?.[1]?.headers).get("authorization")).toBe("Bearer secret");
    const execs = calls.mock.calls.filter(([url]) => String(url).endsWith("/exec"));
    expect(JSON.parse(String(execs[0]?.[1]?.body))).toMatchObject({ env: { A: "1", B: "2" }, timeout_seconds: 9 });
    expect(JSON.parse(String(execs[1]?.[1]?.body))).toMatchObject({ timeout_seconds: 4 });
  });

  it("handles malformed/empty SSE events and unknown exit codes", async () => {
    installFetch((url) => {
      if (url.endsWith("/boxes")) return json({ box_id: "box-1" });
      if (url.endsWith("/exec")) return json({ execution_id: "exec-1" });
      return sse(
        "event: stdout\n\n",
        ": keepalive\ndata: nope\n\n",
        "event: exit\ndata: {}\n\n",
        "event: stdout\ndata: {}\n\n",
        "event: stdout\ndata: {\"data\":\"eA==\"}\n\n",
      );
    });
    await expect(new BoxRunSandbox({ baseUrl: "http://boxrun" }).exec("x")).resolves.toBe("exit=?\nx");
  });

  it("reports create, exec-start, and stream failures", async () => {
    installFetch(() => new Response("create-error", { status: 500 }));
    await expect(new BoxRunSandbox({ baseUrl: "http://boxrun" }).exec("x")).rejects.toThrow("create failed: 500 create-error");

    installFetch((url) => url.endsWith("/boxes") ? json({ box_id: "box-1" }) : new Response("exec-error", { status: 409 }));
    await expect(new BoxRunSandbox({ baseUrl: "http://boxrun" }).exec("x")).rejects.toThrow("exec start failed: 409 exec-error");

    installFetch((url) => {
      if (url.endsWith("/boxes")) return json({ box_id: "box-1" });
      if (url.endsWith("/exec")) return json({ execution_id: "exec-1" });
      return new Response(null, { status: 200 });
    });
    await expect(new BoxRunSandbox({ baseUrl: "http://boxrun" }).exec("x")).rejects.toThrow("exec stream failed: 200");
  });

  it("round-trips text and binary files through tar and covers path shapes", async () => {
    let uploaded: Uint8Array | undefined;
    const calls = installFetch((url, init) => {
      if (url.endsWith("/boxes")) return json({ box_id: "box-1" });
      if (init.method === "PUT") {
        uploaded = init.body as Uint8Array;
        return new Response(null, { status: 204 });
      }
      if (url.includes("/files?")) return new Response(uploaded, { status: 200 });
      throw new Error(`unexpected ${url}`);
    });
    const sandbox = new BoxRunSandbox({ baseUrl: "http://boxrun" });
    await expect(sandbox.writeFile("/workspace/a.txt", "hello")).resolves.toBe("/workspace/a.txt");
    await expect(sandbox.readFile("/workspace/a.txt")).resolves.toBe("hello");
    await expect(sandbox.readFileBytes("/workspace/a.txt")).resolves.toEqual(new TextEncoder().encode("hello"));
    await expect(sandbox.writeFileBytes("name", new Uint8Array())).resolves.toBe("name");
    expect(calls.mock.calls.some(([url]) => String(url).includes("path=%2F&overwrite=true"))).toBe(true);
  });

  it("reports file transport and invalid archive failures", async () => {
    installFetch((url, init) => {
      if (url.endsWith("/boxes")) return json({ box_id: "box-1" });
      if (init.method === "PUT") return new Response("no", { status: 500 });
      return new Response("no", { status: 404 });
    });
    const sandbox = new BoxRunSandbox({ baseUrl: "http://boxrun" });
    await expect(sandbox.writeFile("/a", "x")).rejects.toThrow("writeFile /a failed: 500 no");
    await expect(sandbox.readFile("/a")).rejects.toThrow("readFile /a failed: 404");
    await expect(sandbox.readFileBytes("/a")).rejects.toThrow("readFileBytes /a failed: 404");

    installFetch((url) => url.endsWith("/boxes") ? json({ box_id: "box-2" }) : new Response(new Uint8Array(512), { status: 200 }));
    await expect(new BoxRunSandbox({ baseUrl: "http://boxrun" }).readFile("/a")).rejects.toThrow("no regular file");

    const nonRegular = new Uint8Array(1536);
    nonRegular[0] = 97;
    nonRegular[156] = 53;
    installFetch((url) => url.endsWith("/boxes") ? json({ box_id: "box-3" }) : new Response(nonRegular, { status: 200 }));
    await expect(new BoxRunSandbox({ baseUrl: "http://boxrun" }).readFileBytes("/a")).rejects.toThrow("no regular file");
  });

  it("creates an in-guest output directory while keeping host mounts unsupported", async () => {
    const sandbox = new BoxRunSandbox({ baseUrl: "http://boxrun" });
    expect(sandbox.sessionOutputMountCapabilities()).toEqual({ durability: "best_effort" });
    await expect(sandbox.mountMemoryStore({ storeName: "m", storeId: "1", readOnly: true })).rejects.toThrow("no mount primitive");
    installFetch((url) => {
      if (url.endsWith("/boxes")) return json({ box_id: "box-1" });
      if (url.endsWith("/exec")) return json({ execution_id: "exec-1" });
      return sse('event: exit\ndata: {"exit_code":0}\n\n');
    });
    await expect(sandbox.mountSessionOutputs({ tenantId: "t", sessionId: "s" })).resolves.toBeUndefined();
  });

  it("destroys idempotently and tolerates already-gone, create, HTTP, and transport failures", async () => {
    const warn = vi.fn();
    const logger = { log: vi.fn(), warn };
    const never = new BoxRunSandbox({ baseUrl: "http://boxrun", logger });
    await expect(never.destroy()).resolves.toBeUndefined();
    await expect(never.destroy()).resolves.toBeUndefined();

    let deleteStatus = 404;
    const calls = installFetch((url, init) => {
      if (url.endsWith("/boxes")) return json({ box_id: "box-1" });
      if (init.method === "PUT") return new Response(null, { status: 204 });
      if (init.method === "DELETE") return new Response(deleteStatus === 500 ? "bad" : null, { status: deleteStatus });
      throw new Error("unexpected");
    });
    const notFoundSandbox = new BoxRunSandbox({ baseUrl: "http://boxrun", logger });
    await notFoundSandbox.writeFile("/a", "x");
    await notFoundSandbox.destroy();
    await notFoundSandbox.destroy();
    expect(warn).not.toHaveBeenCalled();
    expect(calls.mock.calls.filter(([, init]) => init.method === "DELETE")).toHaveLength(1);

    deleteStatus = 500;
    const serverErrSandbox = new BoxRunSandbox({ baseUrl: "http://boxrun", logger });
    await serverErrSandbox.writeFile("/a", "x");
    await serverErrSandbox.destroy();
    expect(warn).toHaveBeenCalledWith("boxrun destroy non-OK: 500 bad");

    installFetch((url, init) => {
      if (url.endsWith("/boxes")) return json({ box_id: "box-2" });
      if (init.method === "PUT") return new Response(null, { status: 204 });
      throw new Error("offline");
    });
    const offlineSandbox = new BoxRunSandbox({ baseUrl: "http://boxrun", logger });
    await offlineSandbox.writeFile("/a", "x");
    await offlineSandbox.destroy();
    expect(warn).toHaveBeenCalledWith("boxrun destroy error: offline");

    installFetch((url, init) => {
      if (url.endsWith("/boxes")) return json({ box_id: "box-default-logger" });
      if (init.method === "PUT") return new Response(null, { status: 204 });
      if (init.method === "DELETE") return new Response("bad", { status: 500 });
      throw new Error("unexpected");
    });
    const defaultLogger = new BoxRunSandbox({ baseUrl: "http://boxrun" });
    await defaultLogger.writeFile("/a", "x");
    await defaultLogger.destroy();

    installFetch(() => new Response("bad", { status: 500 }));
    const failedCreate = new BoxRunSandbox({ baseUrl: "http://boxrun", logger });
    await expect(failedCreate.exec("x")).rejects.toThrow();
    await expect(failedCreate.destroy()).resolves.toBeUndefined();
  });

  it("retries cleanly after transient POST /boxes failure without permanent poisoning", async () => {
    let createAttempts = 0;
    installFetch((url) => {
      if (url.endsWith("/boxes")) {
        createAttempts += 1;
        if (createAttempts === 1) return new Response("service unavailable", { status: 503 });
        return json({ box_id: "box-recovered" });
      }
      if (url.endsWith("/exec")) return json({ execution_id: "exec-1" });
      if (url.endsWith("/output")) {
        return sse('event: stdout\ndata: {"data":"b2s="}\n\n', 'event: exit\ndata: {"exit_code":0}\n\n');
      }
      throw new Error(`unexpected ${url}`);
    });

    const sandbox = new BoxRunSandbox({ baseUrl: "http://boxrun" });
    await expect(sandbox.exec("echo 1")).rejects.toThrow("boxrun create failed: 503 service unavailable");
    await expect(sandbox.exec("echo 2")).resolves.toBe("exit=0\nok");
    expect(createAttempts).toBe(2);
  });

  it("fails closed after destroy() instead of silently resurrecting a zombie box", async () => {
    let createCalls = 0;
    let deleteCalls = 0;
    installFetch((url, init) => {
      if (url.endsWith("/boxes") && init.method === "POST") {
        createCalls += 1;
        return json({ box_id: `box-${createCalls}` });
      }
      if (init.method === "DELETE") {
        deleteCalls += 1;
        return new Response(null, { status: 204 });
      }
      if (url.endsWith("/exec")) return json({ execution_id: "exec-1" });
      if (url.endsWith("/output")) {
        return sse('event: stdout\ndata: {"data":"b2s="}\n\n', 'event: exit\ndata: {"exit_code":0}\n\n');
      }
      throw new Error(`unexpected ${url}`);
    });

    const sandbox = new BoxRunSandbox({ baseUrl: "http://boxrun" });
    await expect(sandbox.exec("echo ok")).resolves.toBe("exit=0\nok");
    await sandbox.destroy();
    await sandbox.destroy();

    await expect(sandbox.exec("echo zombie")).rejects.toThrow("BoxRunSandbox has been destroyed");
    await expect(sandbox.readFile("/a")).rejects.toThrow("BoxRunSandbox has been destroyed");
    await expect(sandbox.readFileBytes("/a")).rejects.toThrow("BoxRunSandbox has been destroyed");
    await expect(sandbox.writeFile("/a", "x")).rejects.toThrow("BoxRunSandbox has been destroyed");
    await expect(sandbox.writeFileBytes("/a", new Uint8Array([1]))).rejects.toThrow("BoxRunSandbox has been destroyed");
    await expect(sandbox.mountSessionOutputs({ tenantId: "t", sessionId: "s" })).rejects.toThrow(
      "BoxRunSandbox has been destroyed",
    );
    expect(createCalls).toBe(1);
    expect(deleteCalls).toBe(1);
  });

  it("destroys a box created while destroy() raced an in-flight POST /boxes without leaking", async () => {
    let finishCreate!: (res: Response) => void;
    let createStarted!: () => void;
    const started = new Promise<void>((resolve) => { createStarted = resolve; });
    const deleted: string[] = [];

    installFetch((url, init) => {
      if (url.endsWith("/boxes") && init.method === "POST") {
        createStarted();
        return new Promise<Response>((resolve) => { finishCreate = resolve; });
      }
      const match = /\/boxes\/([^/]+)$/.exec(url);
      if (init.method === "DELETE" && match) {
        deleted.push(match[1]!);
        return new Response(null, { status: 204 });
      }
      throw new Error(`unexpected ${url} ${String(init.method)}`);
    });

    const sandbox = new BoxRunSandbox({ baseUrl: "http://boxrun" });
    const pendingExec = sandbox.exec("echo racing");
    await started;

    const d1 = sandbox.destroy();
    const d2 = sandbox.destroy();
    await expect(sandbox.readFile("/during-destroy")).rejects.toThrow("BoxRunSandbox has been destroyed");

    finishCreate(json({ box_id: "box-raced" }));
    await expect(pendingExec).rejects.toThrow("BoxRunSandbox has been destroyed");
    await Promise.all([d1, d2]);

    expect(deleted).toEqual(["box-raced"]);
    await expect(sandbox.exec("echo after")).rejects.toThrow("BoxRunSandbox has been destroyed");
  });

  it("selects executionTransport from BOXRUN_EXEC_TRANSPORT and NODE_ENV", async () => {
    const sseExplicit = await sandboxFactory(
      { sessionId: "s", workdir: "/w" },
      { BOXRUN_URL: "http://boxrun", BOXRUN_EXEC_TRANSPORT: "sse" },
    );
    expect((sseExplicit as unknown as { opts: { executionTransport?: string } }).opts.executionTransport).toBe("sse");

    const wsExplicit = await sandboxFactory(
      { sessionId: "s", workdir: "/w" },
      { BOXRUN_URL: "http://boxrun", BOXRUN_EXEC_TRANSPORT: "websocket" },
    );
    expect((wsExplicit as unknown as { opts: { executionTransport?: string } }).opts.executionTransport).toBe("websocket");

    vi.stubEnv("NODE_ENV", "production");
    const prodDefault = await sandboxFactory(
      { sessionId: "s", workdir: "/w" },
      { BOXRUN_URL: "http://boxrun" },
    );
    expect((prodDefault as unknown as { opts: { executionTransport?: string } }).opts.executionTransport).toBe("websocket");
  });

  it("executes commands over WebSocket attach and handles frames, errors, and timeouts", async () => {
    const wss = new WebSocketServer({ port: 0 });
    await new Promise<void>((resolve) => wss.once("listening", resolve));
    const { port } = wss.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${port}/v1/default/`;

    let scenario:
      | "ok"
      | "exit-null"
      | "invalid-json"
      | "error-msg"
      | "error-default"
      | "close-early"
      | "hang" = "ok";
    const authHeaders: Array<string | undefined> = [];

    wss.on("connection", (ws, req) => {
      authHeaders.push(req.headers.authorization);
      if (scenario === "ok") {
        ws.send(Buffer.alloc(0), { binary: true });
        ws.send(Buffer.concat([Buffer.from([1]), Buffer.from("hello\n")]), { binary: true });
        ws.send(Buffer.concat([Buffer.from([2]), Buffer.from("warn")]), { binary: true });
        ws.send(Buffer.concat([Buffer.from([9]), Buffer.from("ignored")]), { binary: true });
        ws.send(JSON.stringify({ type: "keepalive" }));
        ws.send(JSON.stringify({ type: "exit", exit_code: 0 }));
        ws.close();
      } else if (scenario === "exit-null") {
        ws.send(JSON.stringify({ type: "exit" }));
        ws.close();
      } else if (scenario === "invalid-json") {
        ws.send("not-json");
      } else if (scenario === "error-msg") {
        ws.send(JSON.stringify({ type: "error", message: "boom" }));
      } else if (scenario === "error-default") {
        ws.send(JSON.stringify({ type: "error" }));
      } else if (scenario === "close-early") {
        ws.close();
      }
    });

    try {
      installFetch((url) => {
        if (url.endsWith("/boxes")) return json({ box_id: "box-ws" });
        if (url.endsWith("/exec")) return json({ execution_id: "exec-ws" });
        throw new Error(`unexpected ${url}`);
      });

      const withToken = new BoxRunSandbox({ baseUrl, bearerToken: "tok", executionTransport: "websocket" });
      await expect(withToken.exec("echo hi")).resolves.toBe("exit=0\nhello\n[stderr:warn]");
      expect(authHeaders[0]).toBe("Bearer tok");

      const withoutToken = new BoxRunSandbox({ baseUrl, executionTransport: "websocket", defaultTimeoutSecs: 10 });
      scenario = "exit-null";
      await expect(withoutToken.exec("x")).resolves.toBe("exit=?\n");
      expect(authHeaders[1]).toBeUndefined();

      scenario = "invalid-json";
      await expect(withoutToken.exec("x")).rejects.toThrow("invalid control frame");

      scenario = "error-msg";
      await expect(withoutToken.exec("x")).rejects.toThrow("boxrun exec attach failed: boom");

      scenario = "error-default";
      await expect(withoutToken.exec("x")).rejects.toThrow("boxrun exec attach failed: unknown error");

      scenario = "close-early";
      await expect(withoutToken.exec("x")).rejects.toThrow("closed before exit");

      scenario = "hang";
      await expect(withoutToken.exec("x", -4.95)).rejects.toThrow("timed out after -4.95s");
    } finally {
      for (const client of wss.clients) client.terminate();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
    }

    // Socket connection error against the now-closed port.
    installFetch((url) => {
      if (url.endsWith("/boxes")) return json({ box_id: "box-err" });
      if (url.endsWith("/exec")) return json({ execution_id: "exec-err" });
      throw new Error(`unexpected ${url}`);
    });
    const closedSandbox = new BoxRunSandbox({ baseUrl, executionTransport: "websocket" });
    await expect(closedSandbox.exec("x")).rejects.toThrow();
  });
});
