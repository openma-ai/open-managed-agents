import { describe, expect, it, vi } from "vitest";
import {
  SandboxReadinessTimeoutError,
  withSandboxReadinessBarrier,
  type SandboxPort,
} from "../src";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

function fakeSandbox(overrides: Partial<SandboxPort> = {}): SandboxPort {
  return {
    exec: vi.fn(async (cmd: string) => `exec:${cmd}`),
    readFile: vi.fn(async (path: string) => `read:${path}`),
    readFileBytes: vi.fn(async (path: string) => new TextEncoder().encode(`bytes:${path}`)),
    writeFile: vi.fn(async (path: string, content: string) => `write:${path}:${content}`),
    writeFileBytes: vi.fn(async (path: string) => `writeBytes:${path}`),
    startProcess: vi.fn(async () => null),
    setEnvVars: vi.fn(async () => undefined),
    resolveWorkspaceRoot: vi.fn(async () => "/app"),
    ...overrides,
  };
}

describe("withSandboxReadinessBarrier", () => {
  it("shares one in-flight readiness wait across concurrent sandbox operations", async () => {
    const gate = deferred<SandboxPort>();
    const underlying = fakeSandbox();
    let live: SandboxPort | undefined;
    const ensureReady = vi.fn(async () => {
      const s = await gate.promise;
      live = s;
      return s;
    });
    const onReady = vi.fn();

    const barrier = withSandboxReadinessBarrier({
      ensureReady,
      current: () => live,
      onReady,
    });

    expect(barrier.ready).toBe(false);
    const p1 = barrier.sandbox.exec("echo one");
    const p2 = barrier.sandbox.writeFile("/app/a.txt", "hello");
    const p3 = barrier.sandbox.readFileBytes!("/app/b.bin");
    const p4 = barrier.sandbox.resolveWorkspaceRoot!();

    expect(ensureReady).toHaveBeenCalledOnce();
    expect(underlying.exec).not.toHaveBeenCalled();

    gate.resolve(underlying);
    const [r1, r2, r3, r4] = await Promise.all([p1, p2, p3, p4]);
    expect(r1).toBe("exec:echo one");
    expect(r2).toBe("write:/app/a.txt:hello");
    expect(new TextDecoder().decode(r3)).toBe("bytes:/app/b.bin");
    expect(r4).toBe("/app");
    expect(barrier.ready).toBe(true);
    expect(onReady).toHaveBeenCalledOnce();
    expect(onReady).toHaveBeenCalledWith(underlying);

    // Subsequent calls go directly to the ready sandbox without calling ensureReady again.
    await expect(barrier.sandbox.readFile("/app/a.txt")).resolves.toBe("read:/app/a.txt");
    expect(ensureReady).toHaveBeenCalledOnce();
  });

  it("does not poison the barrier after a provisioning failure and retries cleanly", async () => {
    const underlying = fakeSandbox();
    let live: SandboxPort | undefined;
    let attempt = 0;
    const ensureReady = vi.fn(async () => {
      attempt += 1;
      if (attempt === 1) throw new Error("provider unavailable");
      live = underlying;
      return underlying;
    });

    const barrier = withSandboxReadinessBarrier({
      ensureReady,
      current: () => live,
    });

    await expect(barrier.sandbox.exec("echo first")).rejects.toThrow("provider unavailable");
    expect(barrier.ready).toBe(false);

    await expect(barrier.sandbox.exec("echo second")).resolves.toBe("exec:echo second");
    expect(barrier.ready).toBe(true);
    expect(ensureReady).toHaveBeenCalledTimes(2);
  });

  it("bounds waiting with timeoutMs and raises SandboxReadinessTimeoutError without poisoning retries", async () => {
    const first = deferred<SandboxPort>();
    const underlying = fakeSandbox();
    let live: SandboxPort | undefined;
    const ensureReady = vi.fn(async () => {
      const s = await first.promise;
      live = s;
      return s;
    });

    const barrier = withSandboxReadinessBarrier({
      ensureReady,
      current: () => live,
      timeoutMs: 25,
    });

    await expect(barrier.sandbox.exec("echo slow")).rejects.toBeInstanceOf(
      SandboxReadinessTimeoutError,
    );

    // Once provisioning finishes, the next call succeeds cleanly.
    first.resolve(underlying);
    await expect(barrier.sandbox.exec("echo ready")).resolves.toBe("exec:echo ready");
  });

  it("unblocks immediately when the turn abort signal fires", async () => {
    const neverReady = deferred<SandboxPort>();
    const controller = new AbortController();
    const barrier = withSandboxReadinessBarrier({
      ensureReady: () => neverReady.promise,
      current: () => undefined,
      signal: controller.signal,
    });

    const call = barrier.sandbox.exec("echo wait");
    controller.abort("interrupt_requested");
    await expect(call).rejects.toThrow(/interrupt_requested/);
  });

  it("exposes non-allocating symbol/property introspection only once ready and is never thenable", async () => {
    const marker = Symbol("test-marker");
    const underlying = fakeSandbox();
    Reflect.set(underlying, marker, ["skill_1"]);
    let live: SandboxPort | undefined;
    const ensureReady = vi.fn(async () => {
      live = underlying;
      return underlying;
    });

    const barrier = withSandboxReadinessBarrier({
      ensureReady,
      current: () => live,
    });

    expect((barrier.sandbox as unknown as { then?: unknown }).then).toBeUndefined();
    expect(Reflect.get(barrier.sandbox, marker)).toBeUndefined();
    expect(ensureReady).not.toHaveBeenCalled();

    await barrier.waitUntilReady();
    expect(Reflect.get(barrier.sandbox, marker)).toEqual(["skill_1"]);
  });
});
