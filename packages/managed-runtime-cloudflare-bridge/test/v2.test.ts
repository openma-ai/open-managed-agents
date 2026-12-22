import { InMemoryBlobStore } from "@open-managed-agents/blob-store/adapters/in-memory";
import { describe, expect, it, vi } from "vitest";
import { RetryableSandboxError, type SandboxPlan } from "@open-managed-agents/sandbox";

import { CLOUDFLARE_BRIDGE_PROVIDER, CloudflareBridgeRuntime } from "../src/cloudflare-bridge";
import { createCloudflareBridgeV2Adapter } from "../src/v2";

const scope = { workspaceId: "ws_1", environmentId: "env_1", sessionId: "sess_1", workId: "work_1" };
const FIXED_IMAGE = "registry.example/runtime@sha256:fixed";

const plan = (overrides: Partial<SandboxPlan> = {}): SandboxPlan => ({
  from: { image: FIXED_IMAGE },
  egress: null,
  stores: [],
  outputs: { bindingId: "out_1", mountPath: "/mnt/session/outputs" },
  idleMs: 60_000,
  labels: { workspaceId: "ws_1", sessionId: "sess_1" },
  ...overrides,
});

function sseText(text: string): Response {
  return new Response(text, { status: 200, headers: { "content-type": "text/event-stream" } });
}

function makeFakeBridgeFetch(opts: { running?: boolean } = {}) {
  let seq = 0;
  const files = new Map<string, Uint8Array>();
  const running = new Map<string, boolean>();
  const requests: Array<{ method: string; url: string; body?: string }> = [];

  const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    const body = typeof init?.body === "string" ? init.body : undefined;
    requests.push({ method, url, body });

    if (url.endsWith("/v1/sandbox") && method === "POST") {
      const id = `sb_${++seq}`;
      running.set(id, opts.running ?? true);
      return Response.json({ id });
    }
    const match = /\/v1\/sandbox\/([^/?]+)(.*)$/u.exec(url);
    if (!match) return new Response("not found", { status: 404 });
    const id = decodeURIComponent(match[1]!);
    const rest = match[2] ?? "";

    if (rest === "/claim" && method === "POST") return new Response(null, { status: 204 });
    if (rest === "" && method === "DELETE") {
      running.set(id, false);
      return new Response(null, { status: 204 });
    }
    if (rest === "/running") return Response.json({ running: running.get(id) ?? false });
    if (rest.startsWith("/persist") && method === "POST") return new Response(new TextEncoder().encode("tar-archive"));
    if (rest === "/hydrate" && method === "POST") return new Response(null, { status: 204 });
    if (rest === "/session" && method === "POST") return Response.json({ ok: true });
    if (rest.startsWith("/session/") && method === "DELETE") return Response.json({ ok: true });
    if (rest === "/process" && method === "POST") return Response.json({ id: "proc_1" });
    if (rest === "/process/proc_1/stdin") return new Response(null, { status: 204 });
    if (rest === "/process/proc_1/events") return sseText('event: exit\ndata: {"exit_code":0}\n\n');
    if (rest === "/process/proc_1/signal") return Response.json({ exit_code: 143 });
    if (rest === "/exec" && method === "POST") {
      const parsed = body ? (JSON.parse(body) as { argv?: string[] }) : {};
      if (parsed.argv?.[0] === "pwd") {
        return sseText(
          `event: stdout\ndata: ${Buffer.from("/workspace\n").toString("base64")}\n\nevent: exit\ndata: {"exit_code":0}\n\n`,
        );
      }
      return sseText('event: stdout\ndata: b2s=\n\nevent: exit\ndata: {"exit_code":0}\n\n');
    }
    if (rest.startsWith("/file/")) {
      const key = `${id}:${rest}`;
      if (method === "PUT") {
        files.set(key, new Uint8Array(init?.body as ArrayBufferView extends never ? never : Uint8Array));
        return new Response(null, { status: 204 });
      }
      const value = files.get(key);
      if (value === undefined) return new Response("missing", { status: 404 });
      return new Response(value);
    }
    return new Response("unexpected", { status: 404 });
  });

  return { fetch, requests, running };
}

describe("createCloudflareBridgeV2Adapter & startManagedProcess", () => {
  it("acquires, enforces fixedImage, supports startManagedProcess & execRaw, and cleans up on abort", async () => {
    const store = new InMemoryBlobStore();
    const { fetch, requests } = makeFakeBridgeFetch();
    const adapter = createCloudflareBridgeV2Adapter({
      baseUrl: "https://bridge.example.test",
      apiKey: "bridge-key",
      checkpointStore: store,
      fixedImage: FIXED_IMAGE,
      fetch,
    });
    expect(adapter.name).toBe(CLOUDFLARE_BRIDGE_PROVIDER);
    expect(adapter.lifecycle.handle).toBe("changes");
    expect(adapter.lifecycle.maxLifetimeMs).toBeNull();
    expect(adapter.lifecycle.snapshotEnvironment).toBeUndefined();

    // Environment snapshot -> gone
    expect(await adapter.lifecycle.acquire({
      scope,
      plan: plan({ from: { environmentSnapshot: { adapter: CLOUDFLARE_BRIDGE_PROVIDER, ref: "snap" } } }),
      signal: new AbortController().signal,
    })).toBe("gone");

    // Wrong image rejected
    await expect(adapter.lifecycle.acquire({
      scope,
      plan: plan({ from: { image: "other:latest" } }),
      signal: new AbortController().signal,
    })).rejects.toThrow("fixed deployment image");

    // Acquire succeeds
    const acquired = await adapter.lifecycle.acquire({ scope, plan: plan(), signal: new AbortController().signal });
    expect(acquired).not.toBe("gone");
    if (acquired === "gone") throw new Error("unexpected gone");
    expect(acquired.runtime).toBeInstanceOf(CloudflareBridgeRuntime);
    expect(acquired.handle).toEqual({ provider: CLOUDFLARE_BRIDGE_PROVIDER, runtimeId: "sb_1" });

    // startManagedProcess launches /usr/bin/env -i via duplex
    await acquired.runtime.setEnvVars({ SESSION_ONLY: "1", OVERRIDDEN: "x" });
    const managed = await acquired.runtime.startManagedProcess({
      command: "/usr/local/bin/worker",
      args: ["--run"],
      env: { WORK_ID: "w1" },
    });
    expect(managed.id).toMatch(/^cloudflare-sandbox-bridge_/);
    const processPost = requests.find((r) => r.url.endsWith("/process") && r.method === "POST");
    expect(JSON.parse(processPost!.body!)).toEqual({
      argv: ["/usr/bin/env", "-i", "--", "WORK_ID=w1", "/usr/local/bin/worker", "--run"],
      cwd: "/workspace",
    });
    await vi.waitFor(async () => expect(await managed.getStatus()).toBe("completed"));

    // spawnDuplexProcess unsets keys with undefined value
    const proc = await acquired.runtime.spawnDuplexProcess({
      command: "echo",
      env: { OVERRIDDEN: undefined },
    });
    await proc.exited;

    // Vendor primitives: execRaw (with env & stdin), readFile/writeFile, 404 -> null
    expect(adapter.vendor.sandboxIdentity!(acquired.runtime)).toBe("sb_1");
    expect(adapter.vendor.asSandboxPort!(acquired.runtime)).toBe(acquired.runtime);
    await adapter.vendor.setEnv(acquired.runtime, { FOO: "bar" });
    expect(await adapter.vendor.exec(acquired.runtime, "cat", { stdin: "hello", timeoutMs: 5_000 }))
      .toEqual({ exitCode: 0, stdout: "ok", stderr: "" });
    const bare = new CloudflareBridgeRuntime({
      baseUrl: "https://bridge.example.test",
      apiKey: "bridge-key",
      runtimeId: "sb_1",
      checkpointStore: store,
      fetch,
    });
    expect(await adapter.vendor.exec(bare, "echo hi")).toEqual({ exitCode: 0, stdout: "ok", stderr: "" });
    await adapter.vendor.writeFile(acquired.runtime, "/workspace/a.txt", new TextEncoder().encode("abc"));
    expect(await adapter.vendor.readFile(acquired.runtime, "/workspace/a.txt")).toEqual(new TextEncoder().encode("abc"));
    expect(await adapter.vendor.readFile(acquired.runtime, "/workspace/missing.txt")).toBeNull();

    // Abort after create deletes sandbox (even if destroy fails)
    const abortCtrl = new AbortController();
    fetch
      .mockImplementationOnce(async () => {
        abortCtrl.abort(new Error("aborted-acquire"));
        return Response.json({ id: "sb_aborted" });
      })
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(new Response("cleanup-fail", { status: 500 }));
    await expect(adapter.lifecycle.acquire({ scope, plan: plan(), signal: abortCtrl.signal }))
      .rejects.toThrow("aborted-acquire");
  });

  it("supports attach, keepAlive, checkpoint, pause, resume, release, discard, list, and error mapping", async () => {
    const store = new InMemoryBlobStore();
    const { fetch, running } = makeFakeBridgeFetch();
    const adapter = createCloudflareBridgeV2Adapter({
      baseUrl: "https://bridge.example.test",
      apiKey: "bridge-key",
      checkpointStore: store,
      fetch,
    });
    const signal = new AbortController().signal;

    const acquired = await adapter.lifecycle.acquire({ scope, plan: plan(), signal });
    if (acquired === "gone") throw new Error("unexpected gone");

    // attach + keepAlive
    expect(await adapter.lifecycle.attach({ scope, handle: acquired.handle, signal })).not.toBe("gone");
    expect(await adapter.lifecycle.keepAlive({ runtime: acquired.runtime, handle: acquired.handle })).toBe("alive");
    await expect(adapter.lifecycle.attach({ scope, handle: { provider: "e2b", runtimeId: "x" }, signal }))
      .rejects.toThrow("received a e2b reference");

    // checkpoint + resume(snapshot) + discard
    const cp = await adapter.lifecycle.checkpoint({ scope, runtime: acquired.runtime, handle: acquired.handle, signal });
    expect(cp.kind).toBe("snapshot");
    const restored = await adapter.lifecycle.resume({ scope, ref: cp, plan: plan(), signal });
    expect(restored).not.toBe("gone");
    if (restored === "gone") throw new Error("unexpected gone");
    expect(restored.handle.runtimeId).toBe("sb_2");

    // resume(self) delegates to attach
    expect(await adapter.lifecycle.resume({
      scope,
      ref: { provider: CLOUDFLARE_BRIDGE_PROVIDER, ref: acquired.handle.runtimeId, kind: "self" },
      plan: plan(),
      signal,
    })).not.toBe("gone");

    // resume with incomplete metadata -> gone
    expect(await adapter.lifecycle.resume({
      scope,
      ref: { provider: CLOUDFLARE_BRIDGE_PROVIDER, ref: "sha256:bad", kind: "snapshot" },
      plan: plan(),
      signal,
    })).toBe("gone");

    // resume with snapshot lacking sourceRuntimeId still works using ref
    const withoutSource = { ...cp, metadata: { blobKey: cp.metadata!.blobKey!, contentHash: cp.metadata!.contentHash!, size: cp.metadata!.size! } };
    expect(await adapter.lifecycle.resume({ scope, ref: withoutSource, plan: plan(), signal })).not.toBe("gone");

    // discard removes blob; subsequent resume returns gone; discard(self) is no-op
    await adapter.lifecycle.discard({ scope, ref: { provider: CLOUDFLARE_BRIDGE_PROVIDER, ref: "sb_1", kind: "self" } });
    await adapter.lifecycle.discard({ scope, ref: cp });
    expect(await adapter.lifecycle.resume({ scope, ref: cp, plan: plan(), signal })).toBe("gone");

    // pause takes snapshot and destroys runtime
    const paused = await adapter.lifecycle.pause({ scope, runtime: acquired.runtime, handle: acquired.handle, signal });
    expect(paused.kind).toBe("snapshot");
    expect(await adapter.lifecycle.keepAlive({ runtime: acquired.runtime, handle: acquired.handle })).toBe("gone");
    expect(await adapter.lifecycle.attach({ scope, handle: acquired.handle, signal })).toBe("gone");

    // release + list
    await adapter.lifecycle.release({ scope, handle: restored.handle });
    expect(await adapter.lifecycle.list({ labels: {}, signal })).toEqual([]);

    // Error mapping: 404 -> gone, 503 -> RetryableSandboxError, other -> Error
    running.set("sb_err", true);
    const errHandle = { provider: CLOUDFLARE_BRIDGE_PROVIDER, runtimeId: "sb_err" };
    fetch.mockResolvedValueOnce(new Response("gone", { status: 404 }));
    expect(await adapter.lifecycle.attach({ scope, handle: errHandle, signal })).toBe("gone");

    fetch.mockResolvedValueOnce(new Response("busy", { status: 503 }));
    await expect(adapter.lifecycle.attach({ scope, handle: errHandle, signal })).rejects.toBeInstanceOf(RetryableSandboxError);

    fetch.mockResolvedValueOnce(new Response("busy", { status: 429 }));
    await expect(adapter.lifecycle.acquire({ scope, plan: plan(), signal })).rejects.toBeInstanceOf(RetryableSandboxError);

    // keepAlive on an un-destroyed runtime seeing 404 and 502
    expect(await adapter.lifecycle.keepAlive({ runtime: restored.runtime, handle: restored.handle })).toBe("gone");
    const liveRt = new CloudflareBridgeRuntime({
      baseUrl: "https://bridge.example.test",
      apiKey: "bridge-key",
      runtimeId: "sb_live",
      checkpointStore: store,
      fetch,
    });
    fetch.mockResolvedValueOnce(new Response("gone", { status: 404 }));
    expect(await adapter.lifecycle.keepAlive({ runtime: liveRt, handle: { provider: CLOUDFLARE_BRIDGE_PROVIDER, runtimeId: "sb_live" } })).toBe("gone");
    fetch.mockResolvedValueOnce(new Response("bad gw", { status: 502 }));
    await expect(adapter.lifecycle.keepAlive({ runtime: liveRt, handle: { provider: CLOUDFLARE_BRIDGE_PROVIDER, runtimeId: "sb_live" } }))
      .rejects.toBeInstanceOf(RetryableSandboxError);

    // checkpoint / pause / resume / release / readFile errors
    fetch.mockResolvedValueOnce(new Response("down", { status: 503 }));
    await expect(adapter.lifecycle.checkpoint({ scope, runtime: liveRt, handle: { provider: CLOUDFLARE_BRIDGE_PROVIDER, runtimeId: "sb_live" }, signal }))
      .rejects.toBeInstanceOf(RetryableSandboxError);

    fetch.mockResolvedValueOnce(new Response("down", { status: 500 }));
    await expect(adapter.lifecycle.pause({ scope, runtime: liveRt, handle: { provider: CLOUDFLARE_BRIDGE_PROVIDER, runtimeId: "sb_live" }, signal }))
      .rejects.toThrow("500: down");

    fetch
      .mockResolvedValueOnce(new Response(new TextEncoder().encode("tar")))
      .mockResolvedValueOnce(new Response("down", { status: 503 }));
    await expect(adapter.lifecycle.pause({ scope, runtime: liveRt, handle: { provider: CLOUDFLARE_BRIDGE_PROVIDER, runtimeId: "sb_live" }, signal }))
      .rejects.toBeInstanceOf(RetryableSandboxError);

    fetch.mockResolvedValueOnce(new Response("down", { status: 504 }));
    await expect(adapter.lifecycle.resume({ scope, ref: paused, plan: plan(), signal }))
      .rejects.toBeInstanceOf(RetryableSandboxError);

    fetch.mockResolvedValueOnce(new Response("down", { status: 503 }));
    await expect(adapter.lifecycle.release({ scope, handle: { provider: CLOUDFLARE_BRIDGE_PROVIDER, runtimeId: "sb_rel_err" } }))
      .rejects.toBeInstanceOf(RetryableSandboxError);

    fetch.mockResolvedValueOnce(new Response("forbidden", { status: 403 }));
    await expect(adapter.vendor.readFile(liveRt, "/workspace/secret.txt")).rejects.toThrow("403: forbidden");

    // Non-Error, generic Error, and RetryableSandboxError passthrough in mapError
    fetch.mockRejectedValueOnce("raw-boom");
    await expect(adapter.lifecycle.acquire({ scope, plan: plan(), signal })).rejects.toThrow("raw-boom");
    fetch.mockRejectedValueOnce(new Error("socket reset"));
    await expect(adapter.lifecycle.acquire({ scope, plan: plan(), signal })).rejects.toThrow("socket reset");
    fetch.mockRejectedValueOnce(new RetryableSandboxError("retry", 500));
    await expect(adapter.lifecycle.acquire({ scope, plan: plan(), signal })).rejects.toBeInstanceOf(RetryableSandboxError);
  });
});
