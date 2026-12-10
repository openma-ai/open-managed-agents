import { Buffer } from "node:buffer";
import { describe, expect, it } from "vitest";
import type { SandboxPlan } from "@open-managed-agents/sandbox";
import { FlooClient, FlooSandbox, imageFields, optionsFromEnvironment } from "../src/floo";
import { createFlooV2Adapter } from "../src/v2";

// A fake of Floo's sandbox wire, shaped from the official Python SDK
// (`floo-sandbox`): POST /v1/sandbox/<call>, a JSON argument line followed
// by raw bytes, answers in the same shape. Live behavior is certified by
// test/floo.live.test.ts against the real service.
function fakeFloo() {
  const files = new Map<string, Uint8Array>();
  const tags = new Map<string, Record<string, string>>();
  const calls: { name: string; args: Record<string, unknown> }[] = [];
  let nextSandbox = 0;
  const answer = (fields: Record<string, unknown>, payload: Uint8Array = new Uint8Array()) =>
    new Response(Buffer.concat([Buffer.from(`${JSON.stringify(fields)}\n`), payload]), { status: 200 });
  const fetchFn = (async (url: string, init: { body: Uint8Array; headers: Record<string, string> }) => {
    const name = String(url).split("/v1/sandbox/")[1]!;
    const body = Buffer.from(init.body);
    const newline = body.indexOf(0x0a);
    const args = JSON.parse(body.subarray(0, newline).toString()) as Record<string, unknown>;
    const payload = body.subarray(newline + 1);
    calls.push({ name, args });
    expect(init.headers.Authorization).toBe("Bearer test-key");
    expect(init.headers["Floo-Sandbox-Wire"]).toBe("1");
    switch (name) {
      case "app": return answer({ app_id: "app-1" });
      case "image": return answer({ built: true });
      case "create": return answer({ sandbox_id: `sb-${++nextSandbox}` });
      case "restore": return answer({ sandbox_id: `sb-${++nextSandbox}` });
      case "set_tags": tags.set(String(args.sandbox_id), args.tags as Record<string, string>); return answer({});
      case "get_tags": return answer({ tags: tags.get(String(args.sandbox_id)) ?? {} });
      case "list": return answer({ sandboxes: [...tags.keys()] });
      case "wait": return answer({ exit_code: null });
      case "pause": case "resume": case "forget": case "kill": case "stdin": return answer({});
      case "terminate": return answer({ exit_code: 0 });
      case "snapshot": return answer({ image_id: "im-snapshot1" });
      case "snapshot_memory": return answer({ snapshot_id: "snap-1" });
      case "write": files.set(String(args.path), new Uint8Array(payload)); return answer({});
      case "read": {
        const data = files.get(String(args.path));
        if (!data) return answer({ error: { raised: "NotFoundError", message: "no such file" } });
        return answer({}, data);
      }
      case "run": {
        const argv = args.args as string[];
        const out = Buffer.from(argv.join(" ").includes("uname") ? "Linux\n" : "ok\n");
        return answer(
          { process_id: "p-1", chunks: [[1, out.length]], ended: true, returncode: 0 },
          out,
        );
      }
      default: throw new Error(`unexpected call ${name}`);
    }
  }) as unknown as typeof fetch;
  return { fetchFn, calls, files };
}

const plan: SandboxPlan = {
  from: { image: "debian:bookworm-slim" },
  egress: null,
  stores: [],
  outputs: {} as SandboxPlan["outputs"],
  idleMs: 60_000,
  labels: { workspaceId: "ws-1", sessionId: "sess-1" },
};

describe("floo sandbox adapter", () => {
  it("reads FLOO_KEY and validates the API URL", () => {
    expect(optionsFromEnvironment({ FLOO_KEY: "k" }).apiKey).toBe("k");
    expect(optionsFromEnvironment({ FLOO_API_KEY: "k2" }).apiKey).toBe("k2");
    expect(() => optionsFromEnvironment({})).toThrow(/FLOO_KEY/);
    expect(() => optionsFromEnvironment({ FLOO_KEY: "k", FLOO_API_URL: "http://example.com" }))
      .toThrow(/HTTPS/);
  });

  it("maps image references to wire fields", () => {
    expect(imageFields("im-abc123")).toEqual({ image_id: "im-abc123" });
    expect(imageFields("debian:bookworm-slim")).toEqual({ dockerfile: "FROM debian:bookworm-slim\n" });
    expect(imageFields("FROM debian\nRUN true")).toEqual({ dockerfile: "FROM debian\nRUN true\n" });
  });

  it("acquires, execs, round-trips files, checkpoints, pauses and releases", async () => {
    const fake = fakeFloo();
    const adapter = createFlooV2Adapter({
      connection: { apiKey: "test-key", fetch: fake.fetchFn },
    });
    const acquired = await adapter.lifecycle.acquire({
      scope: {} as never,
      plan,
      signal: new AbortController().signal,
    });
    if (acquired === "gone") throw new Error("expected a sandbox");
    expect(acquired.handle).toEqual({ provider: "floo", runtimeId: "sb-1" });
    const create = fake.calls.find((c) => c.name === "create")!;
    expect(create.args).toMatchObject({
      app_id: "app-1",
      timeout: null,
      persistent: true,
      enable_snapshot: true,
      dockerfile: "FROM debian:bookworm-slim\n",
    });

    const runtime = acquired.runtime;
    expect((await runtime.exec("uname -s")).trim()).toBe("Linux");
    await runtime.writeFile("/workspace/check.txt", "hello");
    expect(await runtime.readFile("/workspace/check.txt")).toBe("hello");
    expect(await adapter.vendor.readFile(runtime, "/workspace/missing.txt")).toBeNull();

    const checkpoint = await adapter.lifecycle.checkpoint({
      scope: {} as never,
      runtime,
      handle: acquired.handle,
      signal: new AbortController().signal,
    });
    expect(checkpoint).toMatchObject({ provider: "floo", ref: "snap-1", kind: "snapshot" });

    const paused = await adapter.lifecycle.pause({
      scope: {} as never,
      runtime,
      handle: acquired.handle,
      signal: new AbortController().signal,
    });
    expect(paused).toMatchObject({ kind: "self", ref: "sb-1" });

    const listed = await adapter.lifecycle.list({
      labels: plan.labels,
      signal: new AbortController().signal,
    });
    expect(listed).toHaveLength(1);
    expect(listed[0]!.labels).toEqual(plan.labels);

    const envSnapshot = await adapter.lifecycle.snapshotEnvironment!({
      runtime,
      handle: acquired.handle,
      signal: new AbortController().signal,
    });
    expect(envSnapshot).toEqual({ adapter: "floo", ref: "im-snapshot1" });

    await adapter.lifecycle.release({ scope: {} as never, handle: acquired.handle });
    expect(fake.calls.some((c) => c.name === "terminate")).toBe(true);
  });

  it("duplex process streams stdout and reports the exit code", async () => {
    const fake = fakeFloo();
    const sandbox = new FlooSandbox(new FlooClient({ apiKey: "test-key", fetch: fake.fetchFn }), "sb-9");
    const proc = await sandbox.spawnDuplexProcess({ command: "/bin/echo", args: ["hi"] });
    const text = await new Response(proc.stdout).text();
    expect(text).toContain("ok");
    await expect(proc.exited).resolves.toEqual({ code: 0, signal: null });
    const managed = await sandbox.startManagedProcess({
      command: "/bin/true",
      env: { PATH: "/usr/bin:/bin" },
    });
    await expect(managed.getStatus()).resolves.toBeDefined();
  });
});
