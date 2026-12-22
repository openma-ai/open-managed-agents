import { PassThrough } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import {
  RetryableSandboxError,
  SandboxGoneError,
  type SandboxPlan,
} from "@open-managed-agents/sandbox";
import { SandboxAssemblyError } from "@open-managed-agents/sandbox-port-kit/ports";

import {
  SpritesRuntime,
  type SpriteCommandPort,
  type SpriteFilesystemPort,
  type SpriteSdkPort,
  type SpritesClientPort,
} from "../src/sprites";
import {
  SPRITES_DEFAULT_IMAGE,
  SPRITES_MANAGED_LABEL,
  SPRITES_SESSION_LABEL_PREFIX,
  SPRITES_WORKSPACE_LABEL_PREFIX,
  createSpritesV2Adapter,
  firewallToSpritesNetworkPolicy,
} from "../src/v2";

function fakeCommand(code = 0): SpriteCommandPort {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  queueMicrotask(() => {
    stdout.end("ok");
    stderr.end("");
  });
  return {
    stdin,
    stdout,
    stderr,
    once(event, listener) {
      if (event === "spawn") queueMicrotask(listener);
      return this;
    },
    wait: vi.fn(async () => code),
    kill: vi.fn(),
    close: vi.fn(),
  };
}

function fakeSprite(name = "oma-sprite-1", overrides: Partial<SpriteSdkPort> = {}): SpriteSdkPort {
  const fs: SpriteFilesystemPort = {
    readFile: vi.fn(async (_p: string, enc?: "utf8" | null) => (enc === "utf8" ? "hello" : Buffer.from("hello"))) as SpriteFilesystemPort["readFile"],
    writeFile: vi.fn(async () => undefined),
    mkdir: vi.fn(async () => undefined),
  };
  return {
    name,
    id: `id-${name}`,
    status: "running",
    labels: [
      SPRITES_MANAGED_LABEL,
      `${SPRITES_WORKSPACE_LABEL_PREFIX}ws_1`,
      `${SPRITES_SESSION_LABEL_PREFIX}sess_1`,
    ],
    filesystem: vi.fn(() => fs),
    execFileHTTP: vi.fn(async (_cmd: string, args: string[] = []) => ({
      stdout: args[1] === "pwd" ? "/workspace\n" : "ok",
      stderr: "",
      exitCode: 0,
    })),
    spawn: vi.fn(() => fakeCommand()),
    check: vi.fn(async () => ({ status: "running" })),
    updateNetworkPolicy: vi.fn(async () => undefined),
    closeControlConnection: vi.fn(),
    delete: vi.fn(async () => undefined),
    ...overrides,
  };
}

const scope = { workspaceId: "ws_1", environmentId: "env_1", sessionId: "sess_1", workId: "work_1" };
const plan = (overrides: Partial<SandboxPlan> = {}): SandboxPlan => ({
  from: { image: SPRITES_DEFAULT_IMAGE },
  egress: null,
  stores: [],
  outputs: { bindingId: "out_1", mountPath: "/mnt/session/outputs" },
  idleMs: 60_000,
  labels: { workspaceId: "ws_1", sessionId: "sess_1" },
  ...overrides,
});

describe("createSpritesV2Adapter & startManagedProcess", () => {
  it("validates leaseMs and translates firewall rules", () => {
    expect(() => createSpritesV2Adapter({ leaseMs: 0 })).toThrow(SandboxAssemblyError);
    expect(() => createSpritesV2Adapter({ leaseMs: 1.5 })).toThrow(SandboxAssemblyError);

    expect(firewallToSpritesNetworkPolicy({
      mode: "open", allowHosts: [], allowCidrs: [], denyAlways: [], includesGateway: false,
    })).toEqual({ rules: [{ domain: "*", action: "allow" }] });

    expect(firewallToSpritesNetworkPolicy({
      mode: "allowlist", allowHosts: ["api.github.com"], allowCidrs: [], denyAlways: [], includesGateway: true,
    })).toEqual({
      rules: [
        { domain: "api.github.com", action: "allow" },
        { domain: "*", action: "deny" },
      ],
    });
  });

  it("acquires, applies egress, rejects unsupported image/snapshot, and aborts cleanly", async () => {
    const sprite = fakeSprite();
    const client: SpritesClientPort = {
      getSprite: vi.fn(async () => sprite),
      createSprite: vi.fn(async (name, opts) => ({ ...sprite, name, labels: opts?.labels ?? [] })),
      deleteSprite: vi.fn(async () => undefined),
    };
    const adapter = createSpritesV2Adapter({
      client,
      leaseMs: 120_000,
      channels: ["github.com"],
      createOptions: () => ({ config: { cpus: 2 } }),
      lifecycleRetry: { wait: async () => undefined },
    });
    expect(adapter.name).toBe("sprites");
    expect(adapter.lifecycle.handle).toBe("changes");
    expect(adapter.lifecycle.maxLifetimeMs).toBeNull();
    expect(adapter.lifecycle.snapshotEnvironment).toBeUndefined();

    // Environment snapshot -> gone
    expect(await adapter.lifecycle.acquire({
      scope,
      plan: plan({ from: { environmentSnapshot: { adapter: "sprites", ref: "snap" } } }),
      signal: new AbortController().signal,
    })).toBe("gone");

    // Custom OCI image rejected
    await expect(adapter.lifecycle.acquire({
      scope,
      plan: plan({ from: { image: "node:22-slim" } }),
      signal: new AbortController().signal,
    })).rejects.toThrow("does not support custom container image");

    // idleMs >= leaseMs rejected
    await expect(adapter.lifecycle.acquire({
      scope,
      plan: plan({ idleMs: 120_000 }),
      signal: new AbortController().signal,
    })).rejects.toThrow("must exceed plan idleMs");

    // Normal acquire with limited egress
    const acquired = await adapter.lifecycle.acquire({
      scope,
      plan: plan({
        egress: {
          scope: { workspaceId: "ws_1", sessionId: "sess_1", generation: 1 },
          networking: { type: "limited", hosts: ["api.example.com"], packageSources: [], mcpHosts: [] },
          substitutions: [],
        },
      }),
      signal: new AbortController().signal,
    });
    expect(acquired).not.toBe("gone");
    if (acquired === "gone") throw new Error("unexpected gone");
    expect(acquired.runtime).toBeInstanceOf(SpritesRuntime);
    expect(sprite.updateNetworkPolicy).toHaveBeenCalledWith({
      rules: [
        { domain: "api.example.com", action: "allow" },
        { domain: "github.com", action: "allow" },
        { domain: "*", action: "deny" },
      ],
    });

    // startManagedProcess on SpritesRuntime uses /usr/bin/env -i via duplex
    const managed = await acquired.runtime.startManagedProcess({
      command: "/usr/local/bin/worker",
      args: ["--flag"],
      env: { WORK_ID: "w1" },
    });
    expect(managed.id).toMatch(/^sprites_/);
    expect(sprite.spawn).toHaveBeenCalledWith(
      "/usr/bin/flock",
      ["--nonblock", "/run/openma-managed-agent.lock", "/usr/bin/env", "-i", "--", "WORK_ID=w1", "/usr/local/bin/worker", "--flag"],
      expect.objectContaining({ cwd: "/workspace", tty: false }),
    );
    await vi.waitFor(async () => expect(await managed.getStatus()).toBe("completed"));

    // Abort right after create deletes sprite
    const abortEarly = new AbortController();
    (client.createSprite as ReturnType<typeof vi.fn>).mockImplementationOnce(async (name: string) => {
      abortEarly.abort(new Error("aborted-early"));
      return { ...sprite, name };
    });
    await expect(adapter.lifecycle.acquire({ scope, plan: plan(), signal: abortEarly.signal }))
      .rejects.toThrow("aborted-early");
    expect(client.deleteSprite).toHaveBeenCalled();

    // Abort after platform dir setup deletes sprite
    const abortLate = new AbortController();
    (sprite.execFileHTTP as ReturnType<typeof vi.fn>)
      .mockResolvedValueOnce({ stdout: "/workspace\n", stderr: "", exitCode: 0 })
      .mockImplementationOnce(async () => {
        abortLate.abort(new Error("aborted-late"));
        return { stdout: "", stderr: "", exitCode: 0 };
      });
    await expect(adapter.lifecycle.acquire({ scope, plan: plan(), signal: abortLate.signal }))
      .rejects.toThrow("aborted-late");

    // Platform dir setup failure cleans up
    (sprite.execFileHTTP as ReturnType<typeof vi.fn>)
      .mockResolvedValueOnce({ stdout: "/workspace\n", stderr: "", exitCode: 0 })
      .mockResolvedValueOnce({ stdout: "", stderr: "mkdir failed", exitCode: 1 });
    (client.deleteSprite as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error("cleanup fail"));
    await expect(adapter.lifecycle.acquire({ scope, plan: plan(), signal: new AbortController().signal }))
      .rejects.toThrow("readiness probe failed: mkdir failed");

    // Create without createOptions callback
    const minimal = createSpritesV2Adapter({ client, leaseMs: 120_000, lifecycleRetry: { wait: async () => undefined } });
    expect(await minimal.lifecycle.acquire({ scope, plan: plan(), signal: new AbortController().signal })).not.toBe("gone");

    // Create transient failure maps to RetryableSandboxError
    (client.createSprite as ReturnType<typeof vi.fn>).mockRejectedValue(Object.assign(new Error("rate limited"), { statusCode: 429 }));
    await expect(adapter.lifecycle.acquire({ scope, plan: plan(), signal: new AbortController().signal }))
      .rejects.toBeInstanceOf(RetryableSandboxError);
  });

  it("supports attach, keepAlive, checkpoint, pause, resume, release, discard, list, and vendor primitives", async () => {
    const sprite = fakeSprite("oma-1");
    const listAllSprites = vi.fn(async () => [
      sprite,
      fakeSprite("oma-stopped", { status: "stopped" }),
      fakeSprite("oma-unmanaged", { labels: [] }),
      fakeSprite("oma-missing-labels", { labels: [SPRITES_MANAGED_LABEL] }),
      fakeSprite("oma-other-ws", {
        labels: [SPRITES_MANAGED_LABEL, `${SPRITES_WORKSPACE_LABEL_PREFIX}ws_2`, `${SPRITES_SESSION_LABEL_PREFIX}sess_2`],
        createdAt: new Date("2026-01-01T00:00:00Z"),
      }),
    ]);
    const client: SpritesClientPort = {
      getSprite: vi.fn(async () => sprite),
      createSprite: vi.fn(async () => sprite),
      deleteSprite: vi.fn(async () => undefined),
      listAllSprites,
    };
    const adapter = createSpritesV2Adapter({ client, lifecycleRetry: { wait: async () => undefined } });
    const signal = new AbortController().signal;

    // attach
    const attached = await adapter.lifecycle.attach({ scope, handle: { provider: "sprites", runtimeId: "oma-1" }, signal });
    expect(attached).not.toBe("gone");
    if (attached === "gone") throw new Error("unexpected gone");
    await expect(adapter.lifecycle.attach({ scope, handle: { provider: "e2b", runtimeId: "x" }, signal }))
      .rejects.toThrow("received a e2b reference");

    (client.getSprite as ReturnType<typeof vi.fn>).mockRejectedValueOnce({ statusCode: 404 });
    expect(await adapter.lifecycle.attach({ scope, handle: { provider: "sprites", runtimeId: "missing" }, signal })).toBe("gone");
    (client.getSprite as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error("bad"));
    await expect(adapter.lifecycle.attach({ scope, handle: { provider: "sprites", runtimeId: "err" }, signal }))
      .rejects.toThrow("bad");
    (sprite.check as ReturnType<typeof vi.fn>).mockResolvedValueOnce({ status: "deleted" });
    expect(await adapter.lifecycle.attach({ scope, handle: { provider: "sprites", runtimeId: "oma-1" }, signal })).toBe("gone");
    (sprite.check as ReturnType<typeof vi.fn>).mockRejectedValueOnce({ statusCode: 404 });
    expect(await adapter.lifecycle.attach({ scope, handle: { provider: "sprites", runtimeId: "oma-1" }, signal })).toBe("gone");
    (sprite.check as ReturnType<typeof vi.fn>).mockRejectedValueOnce("raw-err");
    await expect(adapter.lifecycle.attach({ scope, handle: { provider: "sprites", runtimeId: "oma-1" }, signal }))
      .rejects.toThrow("raw-err");

    // keepAlive
    expect(await adapter.lifecycle.keepAlive({ runtime: attached.runtime, handle: attached.handle })).toBe("alive");
    expect(await adapter.lifecycle.keepAlive({ runtime: attached.runtime, handle: attached.handle, ttlMs: 90_000 })).toBe("alive");
    (sprite.check as ReturnType<typeof vi.fn>).mockResolvedValueOnce({ status: "stopped" });
    expect(await adapter.lifecycle.keepAlive({ runtime: attached.runtime, handle: attached.handle })).toBe("gone");
    (sprite.execFileHTTP as ReturnType<typeof vi.fn>).mockRejectedValueOnce({ statusCode: 404 });
    expect(await adapter.lifecycle.keepAlive({ runtime: attached.runtime, handle: attached.handle })).toBe("gone");
    (sprite.execFileHTTP as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error("boom"));
    await expect(adapter.lifecycle.keepAlive({ runtime: attached.runtime, handle: attached.handle })).rejects.toThrow("boom");

    // checkpoint + pause + resume + discard
    const cp = await adapter.lifecycle.checkpoint({ scope, runtime: attached.runtime, handle: attached.handle, signal });
    expect(cp).toEqual({ provider: "sprites", ref: "oma-1", kind: "self" });
    const paused = await adapter.lifecycle.pause({ scope, runtime: attached.runtime, handle: attached.handle, signal });
    expect(paused).toEqual({ provider: "sprites", ref: "oma-1", kind: "self" });
    (sprite.execFileHTTP as ReturnType<typeof vi.fn>).mockResolvedValueOnce({ stdout: "", stderr: "", exitCode: 0 }).mockRejectedValueOnce({ statusCode: 404 });
    await expect(adapter.lifecycle.pause({ scope, runtime: attached.runtime, handle: attached.handle, signal }))
      .rejects.toBeInstanceOf(SandboxGoneError);

    expect(await adapter.lifecycle.resume({ scope, ref: paused, plan: plan(), signal })).not.toBe("gone");
    expect(await adapter.lifecycle.resume({ scope, ref: { provider: "sprites", ref: "snap", kind: "snapshot" }, plan: plan(), signal })).toBe("gone");
    await adapter.lifecycle.discard({ scope, ref: paused });

    // release
    await adapter.lifecycle.release({ scope, handle: attached.handle });
    (client.deleteSprite as ReturnType<typeof vi.fn>).mockRejectedValueOnce({ statusCode: 404 });
    await adapter.lifecycle.release({ scope, handle: attached.handle });
    (client.deleteSprite as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new RetryableSandboxError("busy", 500));
    await expect(adapter.lifecycle.release({ scope, handle: attached.handle })).rejects.toBeInstanceOf(RetryableSandboxError);

    // list
    expect(await adapter.lifecycle.list({ labels: { workspaceId: "ws_1", sessionId: "sess_1" }, signal })).toHaveLength(1);
    expect(await adapter.lifecycle.list({ labels: { sessionId: "sess_2" }, signal })).toHaveLength(1);
    listAllSprites.mockRejectedValueOnce(new Error("list failed"));
    await expect(adapter.lifecycle.list({ labels: {}, signal })).rejects.toThrow("list failed");
    const noList = createSpritesV2Adapter({ client: { ...client, listAllSprites: undefined } });
    expect(await noList.lifecycle.list({ labels: {}, signal })).toEqual([]);

    // vendor
    expect(adapter.vendor.sandboxIdentity!(attached.runtime)).toBe("oma-1");
    expect(adapter.vendor.asSandboxPort!(attached.runtime)).toBe(attached.runtime);
    await adapter.vendor.setEnv(attached.runtime, { K: "V" });
    expect(await adapter.vendor.exec(attached.runtime, "cat", { stdin: "hi", timeoutMs: 5_000 })).toEqual({ exitCode: 0, stdout: "ok", stderr: "" });
    expect(await adapter.vendor.exec(attached.runtime, "echo hi")).toEqual({ exitCode: 0, stdout: "ok", stderr: "" });
    await adapter.vendor.writeFile(attached.runtime, "/workspace/a.txt", new TextEncoder().encode("x"));
    expect(await adapter.vendor.readFile(attached.runtime, "/workspace/a.txt")).toEqual(new TextEncoder().encode("hello"));

    const fsMock = sprite.filesystem("/");
    (fsMock.readFile as ReturnType<typeof vi.fn>).mockRejectedValueOnce(Object.assign(new Error("missing"), { code: "ENOENT" }));
    expect(await adapter.vendor.readFile(attached.runtime, "/workspace/missing")).toBeNull();
    (fsMock.readFile as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error("no such file"));
    expect(await adapter.vendor.readFile(attached.runtime, "/workspace/missing2")).toBeNull();
    (fsMock.readFile as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error("permission denied"));
    await expect(adapter.vendor.readFile(attached.runtime, "/workspace/denied")).rejects.toThrow("permission denied");

    await adapter.vendor.applyFirewall!(attached.runtime, { mode: "open", allowHosts: [], allowCidrs: [], denyAlways: [], includesGateway: false });
    (sprite.updateNetworkPolicy as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error("policy fail"));
    await expect(adapter.vendor.applyFirewall!(attached.runtime, { mode: "open", allowHosts: [], allowCidrs: [], denyAlways: [], includesGateway: false }))
      .rejects.toThrow("policy fail");

    // Lazy client loader failure resets cache
    const lazy = createSpritesV2Adapter({ token: "" });
    await expect(lazy.lifecycle.release({ scope, handle: attached.handle })).rejects.toThrow("SPRITES_TOKEN");
  });
});
