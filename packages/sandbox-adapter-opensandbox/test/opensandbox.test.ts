import { afterEach, describe, expect, it, vi } from "vitest";
import { Sandbox as SdkSandbox } from "@alibaba-group/opensandbox";
import type { SandboxHandle } from "@open-managed-agents/sandbox";
import { OpenSandbox, openSandboxDurableMount, openSandboxVolumeIdentity, optionsFromEnvironment } from "../src/index";
import {
  createOpenSandboxV2Adapter,
  deploymentLabel,
  encodeMetadataLabel,
  OPENSANDBOX_BACKEND_LABEL,
  OPENSANDBOX_DEPLOYMENT_LABEL,
  OPENSANDBOX_MANAGED_LABEL,
  OPENSANDBOX_SESSION_LABEL,
  OPENSANDBOX_WORKSPACE_LABEL,
  type OpenSandboxBackend,
} from "../src/v2";
import { completed, mockSdkServer, sandboxInfo } from "./sdk-http";
import { sessionLabel } from "../src/opensandbox";

const DEPLOYMENT_ID = "test-deploy";
const scope = { workspaceId: "ws-test", environmentId: "env-test", sessionId: "session-test", workId: "work-test" };
const signal = new AbortController().signal;
const env = { OPENSANDBOX_DOMAIN: "control.test:8080", OPENSANDBOX_API_KEY: "provider-secret" };
const allocations: OpenSandbox[] = [];

function ownershipMetadata(backend: OpenSandboxBackend = "docker", s = scope) {
  return {
    [OPENSANDBOX_MANAGED_LABEL]: "true",
    [OPENSANDBOX_DEPLOYMENT_LABEL]: deploymentLabel(DEPLOYMENT_ID),
    [OPENSANDBOX_BACKEND_LABEL]: backend,
    [OPENSANDBOX_WORKSPACE_LABEL]: encodeMetadataLabel(s.workspaceId),
    [OPENSANDBOX_SESSION_LABEL]: encodeMetadataLabel(s.sessionId),
  };
}

function ownedHandle(runtimeId: string, backend: OpenSandboxBackend = "docker", s = scope): SandboxHandle {
  return {
    provider: "opensandbox",
    runtimeId,
    metadata: { deploymentId: DEPLOYMENT_ID, backend, workspaceId: s.workspaceId, sessionId: s.sessionId },
  };
}

function v2Adapter(extra: Record<string, string | undefined> = {}) {
  const connection = optionsFromEnvironment({ ...env, ...extra });
  const backend: OpenSandboxBackend = connection.runtime ?? "docker";
  const leaseMs = Math.max(connection.timeoutSeconds * 1000, 60_000);
  return {
    connection,
    backend,
    adapter: createOpenSandboxV2Adapter({
      connection,
      backend,
      deploymentId: DEPLOYMENT_ID,
      leaseMs,
      networkEnforcement: false,
    }),
  };
}

function v2Plan(image: string, s = scope) {
  return {
    from: { image },
    egress: null,
    stores: [],
    outputs: { bindingId: `outputs:${s.sessionId}`, mountPath: "/mnt/session/outputs" as const },
    idleMs: 30_000,
    labels: { workspaceId: s.workspaceId, sessionId: s.sessionId },
  };
}

async function create(extra: Record<string, string | undefined> = {}, imageOverride?: string) {
  const { adapter, connection, backend } = v2Adapter(extra);
  const image = imageOverride ?? (backend === "fast" ? (connection.templateId ?? "") : connection.image);
  const acquired = await adapter.lifecycle.acquire({ scope, plan: v2Plan(image), signal });
  if (acquired === "gone") throw new Error("unexpected gone");
  allocations.push(acquired.runtime);
  return acquired.runtime;
}
afterEach(async () => {
  vi.stubGlobal("fetch", vi.fn(async () => new Response(null, { status: 204 })));
  await Promise.all(allocations.splice(0).map(sandbox => sandbox.destroy().catch(() => undefined)));
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("OpenSandbox official SDK adapter", () => {
  it("keeps v2 allocations independent and reattaches each captured provider handle", async () => {
    const server = mockSdkServer(); const physical = new Set<string>(); let creates = 0;
    const meta = ownershipMetadata("docker");
    server.override = call => {
      if (call.method === "POST" && call.url.pathname.endsWith("/sandboxes")) {
        const id = `sb-${++creates}`; physical.add(id);
        return Response.json({ ...sandboxInfo(), id, metadata: meta }, { status: 202 });
      }
      const id = /\/sandboxes\/([^/]+)$/.exec(call.url.pathname)?.[1];
      if (id && call.method === "GET") return physical.has(id)
        ? Response.json({ ...sandboxInfo(), id, metadata: meta }) : Response.json({ message: "not found" }, { status: 404 });
      if (id && call.method === "DELETE") { physical.delete(id); return new Response(null, { status: 204 }); }
    };
    const { adapter, connection } = v2Adapter();
    const a = await adapter.lifecycle.acquire({ scope, plan: v2Plan(connection.image), signal });
    const b = await adapter.lifecycle.acquire({ scope, plan: v2Plan(connection.image), signal });
    if (a === "gone" || b === "gone") throw new Error("unexpected gone");
    allocations.push(a.runtime, b.runtime);
    expect(a.handle.runtimeId).toBe("sb-1");
    expect(b.handle.runtimeId).toBe("sb-2");
    const resumedA = await adapter.lifecycle.attach({ scope, handle: a.handle, signal });
    const resumedB = await adapter.lifecycle.attach({ scope, handle: b.handle, signal });
    if (resumedA === "gone" || resumedB === "gone") throw new Error("unexpected gone");
    allocations.push(resumedA.runtime, resumedB.runtime);
    expect(resumedA.handle).toEqual(a.handle);
    expect(resumedB.handle).toEqual(b.handle);
    await adapter.lifecycle.release({ scope, handle: a.handle });
    expect(physical).toEqual(new Set(["sb-2"]));
    expect(await resumedB.runtime.status()).toBe("running");
    expect(await b.runtime.exec("still running")).toBe("");
    expect(server.calls.filter(call => call.method === "DELETE").map(call => call.url.pathname)).toEqual(["/v1/sandboxes/sb-1"]);
  });
  it("creates, executes and transfers binary files through the real SDK", async () => {
    const server = mockSdkServer();
    server.commands = [{ type: "stdout", text: "hello\n" }, { type: "stderr", text: "warning\n" }, completed];
    const sandbox = await create();
    expect(sandbox.runtimeHandle()).toEqual({ provider: "opensandbox", runtimeId: "sb-1" });
    expect(sandbox.runtimeCapabilities()).toEqual({ lease: true, suspend: ["filesystem"], checkpoint: ["filesystem"] });
    await sandbox.setEnvVars({ COMMON: "yes" });
    sandbox.registerCommandSecrets("git", { TOKEN: "scoped-secret" });
    expect(await sandbox.exec("git status", 1234)).toBe("hello\nwarning");
    expect(await sandbox.writeFile("nested/hello.txt", "héllo")).toBe("/workspace/nested/hello.txt");
    expect(await sandbox.writeFileBytes("/workspace/raw.bin", Uint8Array.of(0, 255, 1))).toBe("/workspace/raw.bin");
    expect(await sandbox.readFileBytes("raw.bin")).toEqual(Uint8Array.of(0, 255, 1));
    expect(await sandbox.readFile("raw.bin")).toBe("\0�\x01");
    await sandbox.renewLease({ ttlMs: 60_000 });
    const creation = server.calls.find(call => call.url.pathname.endsWith("/sandboxes") && call.method === "POST")!;
    expect(creation.body).toMatchObject({
      image: { uri: "node:22-slim" }, timeout: 1800,
      resourceLimits: { cpu: "1", memory: "1Gi" },
      entrypoint: ["tail", "-f", "/dev/null"],
      metadata: ownershipMetadata("docker"),
      env: {},
    });
    expect(creation.headers.get("OPEN-SANDBOX-API-KEY")).toBe("provider-secret");
    expect(server.calls.find(call => call.url.pathname === "/command" && (call.body as { command: string }).command !== "pwd")!.body).toEqual({
      command: "git status", timeout: 1234, background: false, cwd: "/workspace", envs: { COMMON: "yes", TOKEN: "scoped-secret" },
    });
    for (const call of server.calls.filter(call => call.url.hostname === "exec.test")) {
      expect(call.headers.has("OPEN-SANDBOX-API-KEY")).toBe(false);
      expect(call.headers.get("X-EXECD-ACCESS-TOKEN")).toBe("runtime-token");
      expect(JSON.stringify(call.body) ?? "").not.toContain("provider-secret");
    }
    const upload = server.calls.filter(call => call.url.pathname === "/files/upload").at(-1)!.body as FormData;
    const metadata = upload.get("metadata") as File;
    expect(metadata).toBeInstanceOf(Blob);
    expect(metadata.name).toBeTruthy();
    expect(metadata.type).toBe("application/json");
    expect(JSON.parse(await metadata.text())).toEqual({ path: "/workspace/raw.bin", mode: 644 });
    expect(new Uint8Array(await (upload.get("file") as Blob).arrayBuffer())).toEqual(Uint8Array.of(0, 255, 1));
    expect(server.calls.some(call => call.url.pathname.endsWith("/renew-expiration"))).toBe(true);
  });

  it("works in the image WORKDIR and resolves relative paths there (ADR 0016)", async () => {
    const server = mockSdkServer();
    server.workdir = "/app";
    const sandbox = await create();
    expect(await sandbox.resolveWorkspaceRoot()).toBe("/app");
    expect(sandbox.resolvePath("src/a.ts")).toBe("/app/src/a.ts");
    expect(sandbox.resolvePath("/etc/hosts")).toBe("/etc/hosts");
    await sandbox.exec("ls");
    const ls = server.calls.find(call => call.url.pathname === "/command" && (call.body as { command: string }).command === "ls")!;
    expect((ls.body as { cwd: string }).cwd).toBe("/app");
  });

  it("falls back to /workspace when the image declares no WORKDIR", async () => {
    mockSdkServer();
    const sandbox = await create();
    expect(await sandbox.resolveWorkspaceRoot()).toBe("/workspace");
  });

  it("fails creation when the working directory cannot be resolved", async () => {
    const server = mockSdkServer();
    server.workdir = "relative/dir";
    await expect(create()).rejects.toThrow("invalid working directory");
  });

  it.each(["sse", "json"] as const)("delegates fragmented %s command streams to the SDK and still rejects truncation", async format => {
    const server = mockSdkServer();
    server.format = format;
    server.commands = [{ type: "stdout", text: "héllo\n" }, completed];
    const sandbox = await create();
    expect(await sandbox.exec("printf hello")).toBe("héllo");
    server.commands = [{ type: "stdout", text: "partial" }];
    await expect(sandbox.exec("true")).rejects.toThrow("before execution_complete");
  });

  it("restores line breaks the execd server strips from each output line", async () => {
    const server = mockSdkServer();
    // Framing observed from opensandbox/execd v1.1.0: one message per line,
    // line break removed, an empty line sent as a lone "\n".
    server.commands = [
      { type: "stdout", text: "x" }, { type: "stdout", text: "\n" }, { type: "stdout", text: "y" },
      { type: "stderr", text: "warn" }, completed,
    ];
    const sandbox = await create();
    expect(await sandbox.exec("printf 'x\\n\\ny\\n'; echo warn >&2")).toBe("x\n\ny\nwarn");
  });

  it("creates from the Environment's catalog image instead of SANDBOX_IMAGE", async () => {
    const server = mockSdkServer();
    await create({ SANDBOX_IMAGE: "node:22-slim" }, "alexgshaw/fix-git:20251031");
    const creation = server.calls.find(call => call.url.pathname.endsWith("/sandboxes") && call.method === "POST")!;
    expect(creation.body).toMatchObject({ image: { uri: "alexgshaw/fix-git:20251031" } });
  });

  it("refuses a catalog image on Fast Sandbox templates", async () => {
    mockSdkServer();
    await expect(create(
      { OPENSANDBOX_RUNTIME: "fast", OPENSANDBOX_TEMPLATE_ID: "tpl-node" },
      "alexgshaw/fix-git:20251031",
    )).rejects.toThrow(/cannot honour a different container image/);
  });

  it("preserves nonzero exits, command startup errors and scoped command environment", async () => {
    const server = mockSdkServer();
    const sandbox = await create();
    for (const code of [2, 3, 7]) {
      server.commands = [{ type: "error", error: { ename: "CommandExecError", evalue: String(code) } }];
      expect(await sandbox.exec("false")).toBe(`\n[exit ${code}]`);
    }
    server.commands = [{ type: "error", error: { evalue: "cannot start" } }, completed];
    await expect(sandbox.exec("missing")).rejects.toThrow("failed to execute");
    await sandbox.setEnvVars({ COMMON: "yes" });
    sandbox.registerCommandSecrets("git", { TOKEN: "private" });
    expect(sandbox.commandEnv("echo hello")).toEqual({ COMMON: "yes" });
    expect(sandbox.commandEnv("git status", { EXTRA: "value", OMIT: undefined })).toEqual({ COMMON: "yes", TOKEN: "private", EXTRA: "value" });
  });

  it("reattaches an existing runtime with the SDK and validates lifecycle handles", async () => {
    const server = mockSdkServer();
    server.override = call =>
      call.method === "GET" && call.url.pathname.endsWith("/sb-1")
        ? Response.json({ ...sandboxInfo(server.state), metadata: ownershipMetadata("docker") })
        : undefined;
    const { adapter } = v2Adapter();
    const attached = await adapter.lifecycle.attach({ scope, handle: ownedHandle("sb-1"), signal });
    if (attached === "gone") throw new Error("unexpected gone");
    const sandbox = attached.runtime;
    allocations.push(sandbox);
    expect(await sandbox.status()).toBe("running");
    expect(server.calls.some(call => call.method === "POST" && call.url.pathname.endsWith("/sandboxes"))).toBe(false);
    const own = { provider: "opensandbox", checkpointId: "sb-1", sourceRuntimeId: "sb-1", kind: "memory", scope: "runtime" } as const;
    await expect(sandbox.resume({ ...own, checkpointId: "other" })).rejects.toThrow("own runtime-scoped");
    await expect(sandbox.resume({ ...own, scope: "portable" })).rejects.toThrow("own runtime-scoped");
    await expect(sandbox.checkpoint({ kind: "memory" })).rejects.toThrow("require kind filesystem");
    await sandbox.resume(own);
    expect(server.calls.some(call => call.url.pathname.endsWith("/resume"))).toBe(false);
    server.state = "Failed";
    await expect(sandbox.resume(own)).rejects.toThrow("cannot be resumed from state stopped");
    await expect(adapter.lifecycle.attach({ scope, handle: { provider: "e2b", runtimeId: "x" }, signal })).rejects.toThrow(/incompatible handle/i);
  });

  it("pauses and resumes the same runtime through the SDK lifecycle API", async () => {
    const server = mockSdkServer();
    const sandbox = await create({ OPENSANDBOX_RUNTIME: "docker" });
    expect(sandbox.runtimeCapabilities().suspend).toEqual(["filesystem", "memory"]);
    const checkpoint = await sandbox.suspend({ kind: "memory" });
    expect(checkpoint).toEqual({ provider: "opensandbox", checkpointId: "sb-1", sourceRuntimeId: "sb-1", kind: "memory", scope: "runtime" });
    const pauseAt = server.calls.findIndex(call => call.method === "POST" && call.url.pathname === "/v1/sandboxes/sb-1/pause");
    const extendAt = server.calls.findIndex(call => call.url.pathname === "/v1/sandboxes/sb-1/renew-expiration");
    // A.10: idle suspend must not renew the provider lease.
    expect(extendAt).toBe(-1);
    expect(pauseAt).toBeGreaterThanOrEqual(0);
    server.state = "Paused";
    expect(await sandbox.status()).toBe("suspended");
    server.override = call => {
      if (call.method === "POST" && call.url.pathname === "/v1/sandboxes/sb-1/resume") { server.state = "Running"; return new Response(null, { status: 204 }); }
      return undefined;
    };
    server.calls.length = 0;
    await sandbox.resume(checkpoint);
    expect(await sandbox.status()).toBe("running");
    const restored = server.calls.find(call => call.url.pathname === "/v1/sandboxes/sb-1/renew-expiration");
    expect(Date.parse((restored!.body as { expiresAt: string }).expiresAt) - Date.now()).toBeLessThanOrEqual(1_800_000);
    expect(await sandbox.readFileBytes("x")).toEqual(Uint8Array.of(0, 255, 1));
  });

  it("resumes a paused retained runtime when attaching by handle", async () => {
    const server = mockSdkServer();
    server.state = "Paused";
    server.override = call => {
      if (call.method === "GET" && call.url.pathname.endsWith("/sb-1")) {
        return Response.json({ ...sandboxInfo(server.state), metadata: ownershipMetadata("docker") });
      }
      if (call.method === "POST" && call.url.pathname === "/v1/sandboxes/sb-1/resume") { server.state = "Running"; return new Response(null, { status: 204 }); }
      return undefined;
    };
    const { adapter } = v2Adapter();
    const attached = await adapter.lifecycle.attach({ scope, handle: ownedHandle("sb-1"), signal });
    if (attached === "gone") throw new Error("unexpected gone");
    const sandbox = attached.runtime;
    allocations.push(sandbox);
    expect(server.calls.some(call => call.url.pathname === "/v1/sandboxes/sb-1/resume")).toBe(true);
    expect(await sandbox.status()).toBe("running");
  });

  it("creates fast sandboxes from a template without container workload overrides", async () => {
    const server = mockSdkServer();
    const sandbox = await create({ OPENSANDBOX_RUNTIME: "fast", OPENSANDBOX_TEMPLATE_ID: "tpl-node", SANDBOX_IMAGE: "ignored", OPENSANDBOX_MEMORY: "99Gi" });
    expect(sandbox.runtimeCapabilities().suspend).toEqual(["filesystem", "memory"]);
    const creation = server.calls.find(call => call.method === "POST" && call.url.pathname === "/v1/sandboxes")!;
    expect(creation.body).toMatchObject({ templateId: "tpl-node", timeout: 1800, metadata: ownershipMetadata("fast") });
    for (const field of ["image", "snapshotId", "entrypoint", "resourceLimits", "volumes", "env"]) expect(creation.body).not.toHaveProperty(field);
  });

  it.each(["same-object", "handle"])("renews fast runtimes before %s resume and readiness", async mode => {
    const server = mockSdkServer();
    const fastEnv = { OPENSANDBOX_RUNTIME: "fast", OPENSANDBOX_TEMPLATE_ID: "tpl-node" };
    const sandbox = await create(fastEnv);
    const checkpoint = await sandbox.suspend({ kind: "memory" });
    server.calls.length = 0;
    server.override = call =>
      call.method === "GET" && call.url.pathname.endsWith("/sb-1")
        ? Response.json({ ...sandboxInfo(server.state), metadata: ownershipMetadata("fast") })
        : undefined;
    if (mode === "same-object") await sandbox.resume(checkpoint);
    else {
      const attached = await v2Adapter(fastEnv).adapter.lifecycle.attach({ scope, handle: ownedHandle("sb-1", "fast"), signal });
      if (attached === "gone") throw new Error("unexpected gone");
      allocations.push(attached.runtime);
    }
    const renewAt = server.calls.findIndex(call => call.url.pathname.endsWith("/renew-expiration"));
    const resumeAt = server.calls.findIndex(call => call.url.pathname.endsWith("/resume"));
    const readyAt = server.calls.findIndex(call => call.url.pathname.endsWith("/ping"));
    expect(renewAt).toBeGreaterThanOrEqual(0);
    expect(resumeAt).toBeGreaterThan(renewAt);
    expect(readyAt).toBeGreaterThan(resumeAt);
    expect(server.calls.filter(call => call.url.pathname.endsWith("/renew-expiration"))).toHaveLength(1);
  });

  it.each(["same-object", "handle"])("does not %s resume a fast runtime when renewal fails", async mode => {
    const server = mockSdkServer();
    const fastEnv = { OPENSANDBOX_RUNTIME: "fast", OPENSANDBOX_TEMPLATE_ID: "tpl-node" };
    const sandbox = await create(fastEnv);
    const checkpoint = await sandbox.suspend({ kind: "memory" });
    server.calls.length = 0;
    server.override = call => {
      if (call.method === "GET" && call.url.pathname.endsWith("/sb-1")) {
        return Response.json({ ...sandboxInfo(server.state), metadata: ownershipMetadata("fast") });
      }
      if (call.url.pathname.endsWith("/renew-expiration")) return new Response("provider-secret", { status: 409 });
      return undefined;
    };
    await expect(
      mode === "same-object"
        ? sandbox.resume(checkpoint)
        : v2Adapter(fastEnv).adapter.lifecycle.attach({ scope, handle: ownedHandle("sb-1", "fast"), signal }),
    ).rejects.toThrow("HTTP 409");
    expect(server.calls.some(call => call.url.pathname.endsWith("/resume"))).toBe(false);
    expect(server.state).toBe("Paused");
  });

  it("fails before allocation for missing fast templates, mixed backends or fast volumes", async () => {
    const server = mockSdkServer();
    await expect(create({ OPENSANDBOX_RUNTIME: "fast" })).rejects.toThrow("requires OPENSANDBOX_TEMPLATE_ID");
    expect(() => optionsFromEnvironment({ OPENSANDBOX_TEMPLATE_ID: "tpl-node" })).toThrow("requires OPENSANDBOX_RUNTIME=fast");
    expect(() => optionsFromEnvironment({ OPENSANDBOX_RUNTIME: "fast", OPENSANDBOX_TEMPLATE_ID: " " })).toThrow("must not be empty");
    await expect(create({ OPENSANDBOX_RUNTIME: "fast", OPENSANDBOX_TEMPLATE_ID: "tpl-node", OPENSANDBOX_VOLUMES: '[{"name":"ws","pvc":{"claimName":"ws"},"mountPath":"/workspace"}]' })).rejects.toThrow("does not support OPENSANDBOX_VOLUMES");
    expect(server.calls).toHaveLength(0);
  });

  it("restores fast snapshots without requiring a template or overriding the pool resources", async () => {
    const server = mockSdkServer();
    server.override = call =>
      call.method === "GET" && call.url.pathname === "/v1/snapshots/snap-fast"
        ? Response.json({ id: "snap-fast", sandboxId: "fsb-old", status: { state: "Ready" }, createdAt: "2026-10-26T08:00:00Z" })
        : undefined;
    const { adapter } = v2Adapter({ OPENSANDBOX_RUNTIME: "fast" });
    const resumed = await adapter.lifecycle.resume({
      scope,
      ref: {
        provider: "opensandbox",
        ref: "snap-fast",
        kind: "snapshot",
        metadata: { deploymentId: DEPLOYMENT_ID, backend: "fast", workspaceId: scope.workspaceId, sessionId: scope.sessionId, sourceRuntimeId: "fsb-old" },
      },
      plan: v2Plan("unused"),
      signal,
    });
    if (resumed === "gone") throw new Error("unexpected gone");
    allocations.push(resumed.runtime);
    const creation = server.calls.find(call => call.method === "POST" && call.url.pathname === "/v1/sandboxes")!;
    expect(creation.body).toMatchObject({ snapshotId: "snap-fast", resourceLimits: {} });
    expect(creation.body).not.toHaveProperty("templateId");
    expect(creation.body).not.toHaveProperty("image");
  });

  it("waits through asynchronous Pausing before returning a resumable handle", async () => {
    const server = mockSdkServer();
    const sandbox = await create({ OPENSANDBOX_RUNTIME: "docker" });
    let polls = 0;
    server.override = call => {
      if (call.url.pathname.endsWith("/pause")) { server.state = "Pausing"; return Response.json({}, { status: 202 }); }
      if (call.method === "GET" && call.url.pathname.endsWith("/sb-1")) server.state = ++polls < 2 ? "Pausing" : "Paused";
      return undefined;
    };
    const handle = await sandbox.suspend({ kind: "memory" });
    expect(polls).toBe(2);
    expect(await sandbox.status()).toBe("suspended");
    server.override = undefined;
    await sandbox.resume(handle);
    expect(await sandbox.status()).toBe("running");
  });

  it.each(["Pausing", "Failed"])("does not return a pause handle when the server stays %s", async state => {
    const server = mockSdkServer();
    const sandbox = await create({ OPENSANDBOX_READY_TIMEOUT_MS: "10" });
    server.override = call => {
      if (call.url.pathname.endsWith("/pause")) { server.state = state; return Response.json({}, { status: 202 }); }
      return undefined;
    };
    await expect(sandbox.suspend({ kind: "filesystem" })).rejects.toThrow(state === "Pausing" ? "pause did not complete in time" : "pause failed (state failed)");
  });

  it("creates a filesystem snapshot, waits until ready, and restores from it", async () => {
    const server = mockSdkServer();
    const sandbox = await create({ OPENSANDBOX_SNAPSHOT_POLL_MS: "1" });
    let polls = 0;
    const snapshot = (state: string) => Response.json({ id: "snap-1", sandboxId: "sb-1", name: "ckpt", status: { state }, createdAt: "2026-10-26T08:00:00Z" });
    server.override = call => {
      if (call.method === "POST" && call.url.pathname === "/v1/sandboxes/sb-1/snapshots") return snapshot("Creating");
      if (call.method === "GET" && call.url.pathname === "/v1/snapshots/snap-1") return snapshot(++polls < 2 ? "Creating" : "Ready");
      return undefined;
    };
    const checkpoint = await sandbox.checkpoint({ kind: "filesystem", name: "ckpt" });
    expect(checkpoint).toEqual({ provider: "opensandbox", checkpointId: "snap-1", sourceRuntimeId: "sb-1", kind: "filesystem", scope: "portable" });
    expect(server.calls.find(call => call.url.pathname === "/v1/sandboxes/sb-1/snapshots")!.body).toEqual({ name: "ckpt" });
    expect(polls).toBe(2);
    server.calls.length = 0;
    const prevOverride = server.override;
    server.override = call =>
      call.method === "POST" && call.url.pathname === "/v1/sandboxes"
        ? Response.json({ ...sandboxInfo("Running"), id: "sb-2", metadata: ownershipMetadata("docker") }, { status: 202 })
        : call.method === "GET" && call.url.pathname === "/v1/sandboxes/sb-2"
          ? Response.json({ ...sandboxInfo("Running"), id: "sb-2", metadata: ownershipMetadata("docker") })
          : prevOverride?.(call);
    const { adapter, connection } = v2Adapter();
    const resumed = await adapter.lifecycle.resume({
      scope,
      ref: {
        provider: "opensandbox",
        ref: checkpoint.checkpointId,
        kind: "snapshot",
        metadata: { deploymentId: DEPLOYMENT_ID, backend: "docker", workspaceId: scope.workspaceId, sessionId: scope.sessionId, sourceRuntimeId: "sb-1" },
      },
      plan: v2Plan(connection.image),
      signal,
    });
    if (resumed === "gone") throw new Error("unexpected gone");
    allocations.push(resumed.runtime);
    expect(resumed.handle.runtimeId).toBe("sb-2");
    const creation = server.calls.find(call => call.method === "POST" && call.url.pathname === "/v1/sandboxes");
    expect(creation!.body).toMatchObject({ snapshotId: "snap-1" });
    expect(creation!.body).not.toHaveProperty("image");
  });

  it("hands active duplex relays off before a snapshot and resumes them after", async () => {
    const server = mockSdkServer();
    const sandbox = await create();
    const order: string[] = [];
    const resume = vi.fn(async () => { order.push("resume"); });
    const suspend = vi.fn(async () => { order.push("suspend"); return resume; });
    const active = (sandbox as unknown as {
      activeDuplexProcesses: Set<{ suspendForCheckpoint(): Promise<() => Promise<void>> }>;
    }).activeDuplexProcesses;
    active.add({ suspendForCheckpoint: suspend });
    const snapshot = (state: string) => Response.json({ id: "snap-active", sandboxId: "sb-1", status: { state }, createdAt: "2026-10-26T08:00:00Z" });
    server.override = call => {
      if (call.method === "POST" && call.url.pathname.endsWith("/snapshots")) {
        order.push("snapshot");
        return snapshot("Ready");
      }
      return undefined;
    };
    await expect(sandbox.checkpoint({ kind: "filesystem" })).resolves.toMatchObject({ checkpointId: "snap-active" });
    expect(order).toEqual(["suspend", "snapshot", "resume"]);
    expect(suspend).toHaveBeenCalledOnce();
    expect(resume).toHaveBeenCalledOnce();
  });

  it("reports failed and timed-out snapshots without SDK error details", async () => {
    const server = mockSdkServer();
    const sandbox = await create({ OPENSANDBOX_SNAPSHOT_POLL_MS: "1", OPENSANDBOX_SNAPSHOT_TIMEOUT_MS: "1" });
    const snapshot = (state: string) => Response.json({ id: "snap-1", sandboxId: "sb-1", status: { state, message: "provider-secret" }, createdAt: "2026-10-26T08:00:00Z" });
    server.override = call => call.url.pathname.endsWith("/snapshots") ? snapshot("Failed") : undefined;
    await expect(sandbox.checkpoint({ kind: "filesystem" })).rejects.toThrow(/^OpenSandbox snapshot failed$/);
    server.override = call => call.url.pathname.includes("snap") ? snapshot("Creating") : undefined;
    await expect(sandbox.checkpoint({ kind: "filesystem" })).rejects.toThrow("did not become ready");
    server.override = call => call.url.pathname.endsWith("/snapshots") ? new Response("provider-secret", { status: 501 }) : undefined;
    await expect(sandbox.checkpoint({ kind: "filesystem" })).rejects.toThrow(/^OpenSandbox snapshot failed \(HTTP 501\)$/);
    server.override = call => call.url.pathname.endsWith("/pause") ? new Response("provider-secret", { status: 409 }) : undefined;
    await expect(sandbox.suspend({ kind: "filesystem" })).rejects.toThrow(/^OpenSandbox request failed \(HTTP 409\)$/);
    server.calls.length = 0;
    server.override = call => call.url.pathname.endsWith("/renew-expiration") ? new Response("provider-secret", { status: 409 }) : undefined;
    await expect(sandbox.suspend({ kind: "filesystem" })).resolves.toMatchObject({ scope: "runtime" });
    expect(server.calls.some(call => call.url.pathname.endsWith("/renew-expiration"))).toBe(false);
    expect(server.calls.some(call => call.url.pathname.endsWith("/pause"))).toBe(true);
  });

  it("waits for the fast source data plane after a snapshot becomes Ready", async () => {
    const server = mockSdkServer();
    const sandbox = await create({ OPENSANDBOX_RUNTIME: "fast", OPENSANDBOX_TEMPLATE_ID: "tpl-node" });
    let pings = 0;
    server.override = call => {
      if (call.url.pathname.endsWith("/snapshots")) return Response.json({ id: "snap-fast", sandboxId: "sb-1", status: { state: "Ready" }, createdAt: "2026-10-26T08:00:00Z" });
      if (call.url.pathname.endsWith("/ping") && ++pings === 1) return new Response(null, { status: 503 });
      return undefined;
    };
    expect(await sandbox.checkpoint({ kind: "filesystem" })).toMatchObject({ checkpointId: "snap-fast", scope: "portable" });
    expect(pings).toBe(2);
  });

  it("refuses memory suspend unless the operator declares a memory-retaining backend", async () => {
    const server = mockSdkServer();
    const sandbox = await create({ OPENSANDBOX_RUNTIME: "kubernetes" });
    expect(sandbox.runtimeCapabilities().suspend).toEqual(["filesystem"]);
    await expect(sandbox.suspend({ kind: "memory" })).rejects.toThrow("memory suspend requires");
    expect(server.calls.some(call => /\/(pause|renew-expiration)$/.test(call.url.pathname))).toBe(false);
    expect(optionsFromEnvironment({}).suspendKind).toBe("filesystem");
    expect(optionsFromEnvironment({ OPENSANDBOX_RUNTIME: "fast" }).suspendKind).toBe("memory");
    expect(optionsFromEnvironment({ OPENSANDBOX_RUNTIME: "docker", OPENSANDBOX_SUSPEND_KIND: "filesystem" }).suspendKind).toBe("filesystem");
    expect(() => optionsFromEnvironment({ OPENSANDBOX_SUSPEND_KIND: "memory" })).toThrow("requires OPENSANDBOX_RUNTIME");
    expect(() => optionsFromEnvironment({ OPENSANDBOX_RUNTIME: "kubernetes", OPENSANDBOX_SUSPEND_KIND: "memory" })).toThrow("requires OPENSANDBOX_RUNTIME");
    expect(() => optionsFromEnvironment({ OPENSANDBOX_RUNTIME: "vm" })).toThrow("OPENSANDBOX_RUNTIME");
    await sandbox.suspend({ kind: "filesystem" });
    expect(server.calls.some(call => call.url.pathname.endsWith("/pause"))).toBe(true);
  });

  it("passes official SDK volumes to create and exposes a credential-free durable mount", async () => {
    const server = mockSdkServer();
    const volumes = [
      { name: "ws", pvc: { claimName: "oma-ws" }, mountPath: "/workspace", subPath: "sessions/a" },
      { name: "out", ossfs: { bucket: "b", endpoint: "oss-cn-hangzhou.aliyuncs.com", accessKeyId: "AKID-secret", accessKeySecret: "SK-secret" }, mountPath: "/mnt/outputs", subPath: "prefix" },
    ];
    const volEnv = { OPENSANDBOX_VOLUMES: JSON.stringify(volumes) };
    const sandbox = await create(volEnv);
    const creation = server.calls.find(call => call.method === "POST" && call.url.pathname === "/v1/sandboxes");
    expect((creation!.body as { volumes: unknown[] }).volumes).toHaveLength(2);
    expect(JSON.stringify((creation!.body as { volumes: unknown }).volumes)).toContain("oma-ws");
    const mount = openSandboxDurableMount({ ...env, ...volEnv }, "/mnt/outputs");
    expect(mount.identity()).toBe("opensandbox:ossfs://b@oss-cn-hangzhou.aliyuncs.com/prefix#/mnt/outputs");
    expect(mount.identity()).not.toMatch(/secret/);
    expect(openSandboxVolumeIdentity(volumes[0]!)).toBe("opensandbox:pvc://oma-ws/sessions/a#/workspace");
    const signal = new AbortController().signal;
    await mount.attach({ runtime: sandbox, signal });
    await expect(mount.attach({ runtime: await create(), signal })).rejects.toThrow("missing durable volume");
    expect(() => openSandboxDurableMount(volEnv, "/nope")).toThrow("no volume mounted");
    for (const bad of ["{", "{}", '[{"name":"x","mountPath":"/a"}]', '[{"name":"x","mountPath":"rel","host":{"path":"/h"}}]',
      '[{"name":"x","mountPath":"/a","host":{"path":"/h"},"pvc":{"claimName":"c"}}]',
      '[{"name":"x","mountPath":"/a","ossfs":{"bucket":"b","endpoint":"e","accessKeyId":"AKID-secret"}}]']) {
      let message = "";
      try { optionsFromEnvironment({ OPENSANDBOX_VOLUMES: bad }); } catch (error) { message = (error as Error).message; }
      expect(message).toMatch(/OPENSANDBOX_VOLUMES/);
      expect(message).not.toMatch(/secret/);
    }
  });

  it("configures the SDK lifecycle API using only domain and protocol", async () => {
    const server = mockSdkServer();
    await create({ OPENSANDBOX_DOMAIN: "control.test:8443", OPENSANDBOX_PROTOCOL: "https" });
    expect(server.calls[0]!.url.href).toBe("https://control.test:8443/v1/sandboxes");
  });

  it("closes the SDK transport on idempotent destruction and leaves failed deletion retryable", async () => {
    const server = mockSdkServer();
    const close = vi.spyOn(SdkSandbox.prototype, "close");
    const sandbox = await create();
    let deletes = 0;
    server.override = call => call.method === "DELETE" && call.url.pathname.endsWith("/sb-1")
      ? new Response(null, { status: ++deletes === 1 ? 500 : 404 }) : undefined;
    await expect(sandbox.destroy()).rejects.toThrow("HTTP 500");
    expect(close).not.toHaveBeenCalled();
    await sandbox.destroy();
    await sandbox.destroy();
    expect(close).toHaveBeenCalledOnce();
    expect(deletes).toBe(2);
    expect(await sandbox.status()).toBe("stopped");
    await expect(sandbox.exec("true")).rejects.toThrow("destroyed");
  });

  it("does not disclose SDK error bodies or credentials", async () => {
    const server = mockSdkServer();
    server.override = () => new Response("provider-secret", { status: 401 });
    await expect(create()).rejects.toThrow(/^OpenSandbox create failed \(HTTP 401\)$/);
    server.override = undefined;
    const sandbox = await create();
    server.override = call => call.url.pathname.endsWith("/files/download") ? new Response("provider-secret", { status: 403 }) : undefined;
    await expect(sandbox.readFile("private")).rejects.toThrow(/^OpenSandbox request failed \(HTTP 403\)$/);
    server.override = () => new Response("provider-secret", { status: 401 });
    await expect(v2Adapter().adapter.lifecycle.attach({ scope, handle: ownedHandle("sb-1"), signal })).rejects.toThrow(/^OpenSandbox attach failed \(HTTP 401\)$/);
  });

  it("maps missing and paused runtimes without exposing SDK errors", async () => {
    const server = mockSdkServer();
    const sandbox = await create();
    server.override = call => call.url.pathname.endsWith("/sb-1") ? new Response(null, { status: 404 }) : undefined;
    expect(await sandbox.status()).toBe("stopped");
    server.override = undefined;
    server.state = "Paused";
    expect(await sandbox.status()).toBe("suspended");
    server.state = "Failed";
    expect(await sandbox.status()).toBe("stopped");
    await expect(v2Adapter().adapter.lifecycle.attach({ scope, handle: ownedHandle("sb-1"), signal })).resolves.toBe("gone");
  });

  it("cleans up a newly created allocation when SDK readiness fails", async () => {
    const server = mockSdkServer();
    server.override = call => call.url.pathname.endsWith("/ping") ? new Response(null, { status: 503 }) : undefined;
    await expect(create({ OPENSANDBOX_READY_TIMEOUT_MS: "20" })).rejects.toThrow("OpenSandbox create failed");
    expect(server.calls.some(call => call.method === "DELETE" && call.url.pathname.endsWith("/sb-1"))).toBe(true);
  });

  it("cleans up an allocation if workspace preparation fails", async () => {
    const server = mockSdkServer();
    server.override = call => call.url.pathname.endsWith("/directories") ? new Response(null, { status: 500 }) : undefined;
    await expect(create()).rejects.toThrow("HTTP 500");
    expect(server.calls.some(call => call.method === "DELETE" && call.url.pathname.endsWith("/sb-1"))).toBe(true);
  });

  it("validates endpoint schemes and lease durations", async () => {
    mockSdkServer();
    const endpoint = vi.spyOn(SdkSandbox.prototype, "getEndpoint").mockResolvedValue({ endpoint: "file:///etc/passwd" });
    const sandbox = await create();
    await expect(sandbox.serviceEndpoint(1234)).rejects.toThrow("invalid service endpoint");
    expect(endpoint).toHaveBeenCalled();
    await expect(sandbox.renewLease({ ttlMs: 0 })).rejects.toThrow("positive integer");
  });

  it("uses existing connection variables and validates configured time units", () => {
    expect(optionsFromEnvironment({})).toMatchObject({ domain: "localhost:8080", protocol: "http", timeoutSeconds: 1800 });
    expect(optionsFromEnvironment({ OPENSANDBOX_DOMAIN: "api.test:8443", OPEN_SANDBOX_API_KEY: "sdk-alias", SANDBOX_IMAGE: "custom", OPENSANDBOX_TIMEOUT_SECONDS: "60" })).toMatchObject({ domain: "api.test:8443", apiKey: "sdk-alias", image: "custom", timeoutSeconds: 60 });
    expect(optionsFromEnvironment({ OPENSANDBOX_PROTOCOL: "https", OPENSANDBOX_DOMAIN: "host" })).toMatchObject({ domain: "host", protocol: "https" });
    for (const value of ["-1", "0", "59", "1.5", "bad"]) expect(() => optionsFromEnvironment({ OPENSANDBOX_TIMEOUT_SECONDS: value })).toThrow("OPENSANDBOX_TIMEOUT_SECONDS");
    expect(() => optionsFromEnvironment({ OPENSANDBOX_PROTOCOL: "file" })).toThrow("OPENSANDBOX_PROTOCOL");
    for (const domain of ["", "https://host/v1", "user:pass@host", "host/v1", "host?key=value", "host#fragment"]) {
      expect(() => optionsFromEnvironment({ OPENSANDBOX_DOMAIN: domain })).toThrow("OPENSANDBOX_DOMAIN");
    }
  });
});

describe("sessionLabel", () => {
  it("normalises Session ids OpenSandbox would reject as metadata labels", () => {
    expect(sessionLabel("session_WaboXu65Gh283G4evtfj_")).toEqual({ "oma-session-id": "session_WaboXu65Gh283G4evtfj" });
    expect(sessionLabel("-a b-")).toEqual({ "oma-session-id": "a-b" });
    expect(sessionLabel("x".repeat(70))["oma-session-id"]).toHaveLength(63);
    expect(sessionLabel("__")).toEqual({});
  });
});
