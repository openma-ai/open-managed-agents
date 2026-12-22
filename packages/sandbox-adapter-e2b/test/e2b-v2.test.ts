import { describe, expect, it } from "vitest";
import { attemptSandboxTokens, authenticateSandboxToken, issueSandboxCredential, type SandboxTokenStore } from "../../sandbox-gateway/src/index";
import { memorySandboxTokens } from "../../sandbox-gateway/test/memory-sandbox-token-store";
import { attemptOfFence } from "../../session-runtime/src/session-sandbox-fence";
import { RetryableSandboxError, SandboxGoneError } from "@open-managed-agents/sandbox";
import { createSandboxPorts } from "@open-managed-agents/sandbox-port-kit";
import { SandboxAssemblyError } from "@open-managed-agents/sandbox-port-kit/ports";
import { compileFirewall } from "@open-managed-agents/sandbox-port-kit/firewall";
import { createE2BV2Adapter, e2bNetwork, e2bObjectStorage, type E2BObjectStorageOptions, type E2BV2Module } from "../src/v2";

const scope = { workspaceId: "ws", environmentId: "env", sessionId: "sess", workId: "work" };
const fence = { ...scope, ownerId: "owner", generation: 1, token: "t", expiresAt: "2030-01-01T00:00:00.000Z" };
const outputs = { bindingId: "out", mountPath: "/mnt/session/outputs" as const };
const signal = new AbortController().signal;
const plan = { from: { image: "oma-template" }, egress: null, stores: [], outputs, idleMs: 60_000, labels: { workspaceId: "ws", sessionId: "sess" } };

function apiError(name: string, statusCode?: number): Error {
  const error = new Error(name) as Error & { statusCode?: number };
  error.name = name;
  if (statusCode !== undefined) error.statusCode = statusCode;
  return error;
}

interface Call { cmd: string; opts: Record<string, unknown> }

/** Just enough shell for the generic file sync over the fake filesystem. */
function shellOver(files: Map<string, Uint8Array>) {
  const quoted = (cmd: string) => [...cmd.matchAll(/'([^']*)'/gu)].map((m) => m[1]!);
  return (cmd: string) => {
    const ok = (stdout = "") => ({ stdout, stderr: "", exitCode: 0 });
    if (cmd === "id -u; id -g") return ok("1002\n1003\n");
    if (cmd.includes("EGRESS_READY:")) return ok(`EGRESS_READY:${JSON.stringify({ pid: 42, port: 18080, caFile: "/workspace/.oma-egress/ca.crt", caBundleFile: "/workspace/.oma-egress/ca-bundle.crt" })}\n`);
    if (cmd.includes("EGRESS_DIR:")) return ok("EGRESS_DIR:/workspace/.oma-egress\n");
    if (cmd.includes("echo EGRESS_DELIVERED")) return ok("EGRESS_DELIVERED\n");
    if (cmd.includes("find . -type f")) {
      const root = cmd.includes("cd /mnt/session/outputs") ? "/mnt/session/outputs" : quoted(cmd)[0]!;
      const names = [...files.keys()].filter((p) => p.startsWith(`${root}/`)).map((p) => `./${p.slice(root.length + 1)}`);
      return ok(names.length ? btoa(names.join("\0") + "\0") : "");
    }
    if (cmd.startsWith("if [ -f ")) return ok(files.has(quoted(cmd)[0]!) ? "1" : "0");
    if (cmd.includes("rm -rf -- ")) {
      const root = quoted(cmd).at(-2)!;
      for (const key of [...files.keys()]) if (key.startsWith(`${root}/`)) files.delete(key);
    }
    return ok();
  };
}


function fakeSdk() {
  const calls = { create: [] as Array<[string, Record<string, unknown>]>, commands: [] as Call[], kill: [] as string[], deleted: [] as string[], network: [] as unknown[], timeouts: [] as number[], paused: 0, listQueries: [] as unknown[], snapshotModes: [] as string[] };
  const files = new Map<string, Uint8Array>();
  const shell = shellOver(files);
  const errors: { create?: Error; connect?: Error; setTimeout?: Error; snapshot?: Error; kill?: Error; command?: Error; verifyMount?: { exitCode: number; stderr: string } } = {};
  const sandbox = (id: string) => ({
    sandboxId: id,
    commands: {
      async run(cmd: string, opts: Record<string, unknown> = {}) {
        if (errors.command) throw errors.command;
        calls.commands.push({ cmd, opts });
        if (errors.verifyMount && cmd.startsWith("mountpoint -q ")) return { stdout: "", ...errors.verifyMount };
        return shell(cmd.replace(/^cd \/workspace 2>\/dev\/null; /u, ""));
      },
    },
    files: {
      async read(path: string) {
        const bytes = files.get(path);
        if (bytes === undefined) throw apiError("FileNotFoundError", 404);
        return bytes as unknown as string;
      },
      async write(path: string, data: string | Uint8Array) { files.set(path, typeof data === "string" ? new TextEncoder().encode(data) : data); },
    },
    async kill() { return true; },
    async setTimeout(ms: number) { if (errors.setTimeout) throw errors.setTimeout; calls.timeouts.push(ms); },
    async pause() { calls.paused += 1; return true; },
    async createSnapshot(opts?: { name?: string; mode?: string }) { if (errors.snapshot) throw errors.snapshot; calls.snapshotModes.push(opts?.mode ?? "full"); return { snapshotId: `snap-${opts?.name ?? "anon"}`, names: [] }; },
    async updateNetwork(network: unknown) { calls.network.push(network); },
  });
  const sdk: E2BV2Module = {
    Sandbox: {
      async create(template: string, args: Record<string, unknown> = {}) {
        if (errors.create) throw errors.create;
        calls.create.push([template, args]);
        return sandbox(`sbx-${calls.create.length}`);
      },
      async connect(id: string) { if (errors.connect) throw errors.connect; return sandbox(id); },
      async kill(id: string) { if (errors.kill) throw errors.kill; calls.kill.push(id); return true; },
      async deleteSnapshot(id: string) { calls.deleted.push(id); return true; },
      list(opts?: { query?: unknown }) {
        calls.listQueries.push(opts?.query);
        let done = false;
        return {
          get hasNext() { return !done; },
          async nextItems() {
            done = true;
            return [
              { sandboxId: "a", metadata: { workspaceId: "ws", sessionId: "s1" }, startedAt: new Date("2026-01-01T00:00:00Z") },
              { sandboxId: "b", metadata: {}, startedAt: "2026-01-01T00:00:00Z" },
            ];
          },
        };
      },
    } as unknown as E2BV2Module["Sandbox"],
  };
  return { sdk, calls, files, errors };
}

function adapter(fake: ReturnType<typeof fakeSdk>, extra: Partial<Parameters<typeof createE2BV2Adapter>[0]> = {}) {
  return createE2BV2Adapter({ sdk: fake.sdk, connection: { apiKey: "e2b-key" }, leaseMs: 120_000, maxLifetimeMs: 3_600_000, user: "root", ...extra });
}

describe("E2B v2 lifecycle", () => {
  it.each(["SandboxNotRunningError", "RateLimitError", "TransportError"])("preserves unknown certainty through vendor exec for %s without another dispatch", async name => {
    const fake = fakeSdk();
    const ports = adapter(fake);
    const acquired = await ports.lifecycle.acquire({scope,plan,signal});
    if (acquired === "gone") throw new Error("unexpected gone");
    fake.errors.command = apiError(name, name === "RateLimitError" ? 429 : undefined);
    await expect(ports.vendor.exec(acquired.runtime, "effect")).rejects.toMatchObject({outcome:"dispatched_unknown"});
  });
  it("acquires with session labels, the lease timeout and pause-on-timeout, then runs setup as root", async () => {
    const fake = fakeSdk();
    const lifecycle = adapter(fake, { setup: "command -v s3fs || apt-get install -y s3fs" }).lifecycle;
    expect(lifecycle.handle).toBe("changes");
    const acquired = await lifecycle.acquire({ scope, plan, signal });
    expect(acquired).toMatchObject({ handle: { provider: "e2b", runtimeId: "sbx-1" } });
    const [template, args] = fake.calls.create[0]!;
    expect(template).toBe("oma-template");
    expect(args).toMatchObject({ apiKey: "e2b-key", metadata: { workspaceId: "ws", sessionId: "sess" }, timeoutMs: 120_000, lifecycle: { onTimeout: { action: "pause", keepMemory: true }, autoResume: true } });
    expect(fake.calls.commands.find((c) => c.cmd.includes("s3fs"))?.opts.user).toBe("root");
  });

  it("forwards readiness options so slow-starting sandboxes exceed the 10-attempt default and readiness=false skips probing", async () => {
    const fake = fakeSdk();
    let probes = 0;
    const baseCreate = fake.sdk.Sandbox.create.bind(fake.sdk.Sandbox);
    fake.sdk.Sandbox.create = async (template, args) => {
      const sb = await baseCreate(template, args);
      const baseRun = sb.commands.run.bind(sb.commands);
      sb.commands.run = async (cmd, opts) => {
        if (cmd === "true") {
          probes += 1;
          if (probes <= 12) throw new Error("[unavailable] envd starting");
        }
        return baseRun(cmd, opts);
      };
      return sb;
    };

    const acquired = await adapter(fake, { readiness: { attempts: 15, delayMs: 0 } }).lifecycle.acquire({ scope, plan, signal });
    expect(acquired).toMatchObject({ handle: { provider: "e2b", runtimeId: "sbx-1" } });
    expect(probes).toBe(13);

    const probesBeforeSkip = probes;
    const skipped = await adapter(fake, { readiness: false }).lifecycle.acquire({ scope, plan, signal });
    expect(skipped).toMatchObject({ handle: { provider: "e2b", runtimeId: "sbx-2" } });
    expect(probes).toBe(probesBeforeSkip);
  });

  it("requires maxLifetimeMs at assembly and keeps every plan's idle window below it (design §0.0 rule 11)", async () => {
    const fake = fakeSdk();
    expect(adapter(fake).lifecycle.maxLifetimeMs).toBe(3_600_000);
    const { maxLifetimeMs: _omit, ...withoutCap } = { sdk: fake.sdk, connection: { apiKey: "e2b-key" }, leaseMs: 120_000, maxLifetimeMs: 1 };
    expect(() => createE2BV2Adapter(withoutCap as never)).toThrow(SandboxAssemblyError);
    for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, "3600000"]) {
      expect(() => adapter(fake, { maxLifetimeMs: bad as never })).toThrow(/maxLifetimeMs is required/);
    }
    await expect(adapter(fake, { maxLifetimeMs: 60_000 }).lifecycle.acquire({ scope, plan, signal })).rejects.toThrow(/maxLifetimeMs \(60000\) must exceed the plan idleMs/);
    expect(fake.calls.create).toEqual([]);
  });

  it("refuses a lease that does not outlive the plan idle window", async () => {
    const fake = fakeSdk();
    await expect(adapter(fake, { leaseMs: 60_000 }).lifecycle.acquire({ scope, plan, signal })).rejects.toThrow(/must exceed/);
  });

  it("maps not-found to gone and throttling to RetryableSandboxError", async () => {
    const fake = fakeSdk();
    const lifecycle = adapter(fake).lifecycle;
    fake.errors.create = apiError("SandboxError", 404);
    expect(await lifecycle.acquire({ scope, plan: { ...plan, from: { environmentSnapshot: { adapter: "e2b", ref: "expired" } } }, signal })).toBe("gone");
    fake.errors.create = apiError("RateLimitError", 429);
    await expect(lifecycle.acquire({ scope, plan, signal })).rejects.toBeInstanceOf(RetryableSandboxError);
    fake.errors.create = apiError("ServiceBusyError", 503);
    await expect(lifecycle.acquire({ scope, plan, signal })).rejects.toMatchObject({ retryAfterMs: 1_000 });
    fake.errors.connect = apiError("SandboxNotFoundError");
    expect(await lifecycle.attach({ scope, handle: { provider: "e2b", runtimeId: "missing" }, signal })).toBe("gone");
    delete fake.errors.create;
    const acquired = await lifecycle.acquire({ scope, plan, signal });
    if (acquired === "gone") throw new Error("unexpected");
    fake.errors.setTimeout = apiError("SandboxNotFoundError");
    expect(await lifecycle.keepAlive(acquired)).toBe("gone");
    fake.errors.snapshot = apiError("SandboxNotFoundError");
    await expect(lifecycle.checkpoint({ scope, ...acquired, signal })).rejects.toBeInstanceOf(SandboxGoneError);
  });

  it("pauses in place, resumes by connect, checkpoints into snapshots and cleans up", async () => {
    const fake = fakeSdk();
    const lifecycle = adapter(fake).lifecycle;
    const acquired = await lifecycle.acquire({ scope, plan, signal });
    if (acquired === "gone") throw new Error("unexpected");
    expect(await lifecycle.keepAlive(acquired)).toBe("alive");
    expect(fake.calls.timeouts).toEqual([120_000]);
    const paused = await lifecycle.pause({ scope, ...acquired, signal });
    expect(paused).toEqual({ provider: "e2b", ref: "sbx-1", kind: "self" });
    expect(fake.calls.paused).toBe(1);
    expect(await lifecycle.resume({ scope, ref: paused, plan, signal })).toMatchObject({ handle: { runtimeId: "sbx-1" } });
    const snapshot = await lifecycle.checkpoint({ scope, ...acquired, signal });
    expect(snapshot.kind).toBe("snapshot");
    const restored = await lifecycle.resume({ scope, ref: snapshot, plan, signal });
    expect(fake.calls.create.at(-1)![0]).toBe(snapshot.ref);
    expect(restored).toMatchObject({ handle: { runtimeId: "sbx-2" } });
    const environment = await lifecycle.snapshotEnvironment!({ ...acquired, signal });
    expect(environment).toEqual({ adapter: "e2b", ref: "snap-oma-env-sbx-1" });
    expect(fake.calls.snapshotModes).toEqual(["full", "filesystem"]);
    await lifecycle.acquire({ scope, plan: { ...plan, from: { environmentSnapshot: environment } }, signal });
    expect(fake.calls.create.at(-1)![0]).toBe("snap-oma-env-sbx-1");
    await expect(lifecycle.acquire({ scope, plan: { ...plan, from: { environmentSnapshot: { adapter: "fake", ref: "x" } } }, signal })).rejects.toThrow(/adapter fake/);
    await lifecycle.discard({ scope, ref: paused });
    await lifecycle.deleteEnvironmentSnapshot!({ ref: environment });
    expect(fake.calls.deleted).toEqual(["snap-oma-env-sbx-1"]);
    await lifecycle.release({ scope, handle: acquired.handle });
    fake.errors.kill = apiError("SandboxNotFoundError");
    await expect(lifecycle.release({ scope, handle: acquired.handle })).resolves.toBeUndefined();
    expect(fake.calls.kill).toEqual(["sbx-1"]);
  });

  it("lists labelled sandboxes for orphan reaping", async () => {
    const fake = fakeSdk();
    expect(await adapter(fake).lifecycle.list({ labels: { workspaceId: "ws" }, signal })).toEqual([
      { handle: { provider: "e2b", runtimeId: "a" }, labels: { workspaceId: "ws", sessionId: "s1" }, createdAt: "2026-01-01T00:00:00.000Z" },
    ]);
    expect(fake.calls.listQueries).toEqual([{ metadata: { workspaceId: "ws" }, state: ["running", "paused"] }]);
  });

  it("lists without a metadata filter when no label is given (the SDK sends metadata= and E2B answers 400)", async () => {
    const fake = fakeSdk();
    expect(await adapter(fake).lifecycle.list({ labels: {}, signal })).toHaveLength(1);
    expect(fake.calls.listQueries).toEqual([{ state: ["running", "paused"] }]);
  });
});

describe("E2B v2 firewall", () => {
  it("denies metadata in open mode and turns a limited policy into an allowlist with platform channels", () => {
    expect(e2bNetwork(compileFirewall(null, { gateway: { hosts: [] }, channels: [] }), [])).toEqual({
      allowOut: [],
      denyOut: ["169.254.169.254/32", "100.100.100.200/32"],
    });
    const limited = compileFirewall({
      scope: { workspaceId: "ws", sessionId: "sess", generation: 1 },
      networking: { type: "limited", hosts: ["api.github.com"], packageSources: [], mcpHosts: [] },
      substitutions: [],
    }, { gateway: { hosts: [] }, channels: [] });
    expect(e2bNetwork(limited, ["acct.r2.cloudflarestorage.com"])).toEqual({
      allowOut: ["api.github.com", "acct.r2.cloudflarestorage.com"],
      denyOut: ["0.0.0.0/0"],
    });
  });
});

const TEST_CA_CERT = "-----BEGIN CERTIFICATE-----\nMIIBtestcert\n-----END CERTIFICATE-----\n";
const gatewayDeps = { gateway: { endpoint: { url: "https://control.example" }, issueToken: async () => "pass", issueEgressCredential: async () => ({ token: "pass", egressCaCert: TEST_CA_CERT }), authenticate: async () => null, handle: async () => new Response(null, { status: 404 }) } };

describe("E2B v2 storage", () => {
  const SANDBOX_TOKEN = "oma_sbx_attempt_token_value";
  const objectStorage = (sandboxToken: E2BObjectStorageOptions["sandboxToken"] = () => SANDBOX_TOKEN): E2BObjectStorageOptions => ({
    gatewayEndpoint: "https://control.example",
    sandboxToken,
    outputsPrefix: (s: { workspaceId: string; sessionId: string }) => `t/${s.workspaceId}/session-outputs/${s.sessionId}/`,
  });
  const stores = [{ storeName: "notes", storeId: "store_rw", readOnly: false }, { storeName: "docs", storeId: "store_ro", readOnly: true }];

  function assertNoObjectStoreCredentials(fake: ReturnType<typeof fakeSdk>) {
    for (const call of fake.calls.commands) {
      if (call.cmd.includes("OMA_RCLONE_DRAIN_V1")) {
        const specLine = call.cmd.split("\n").find((line) => line.startsWith("main(")) ?? "";
        expect(specLine).not.toMatch(/RCLONE_S3_|AWS_|:s3:/u);
      } else {
        expect(call.cmd).not.toMatch(/RCLONE_S3_|AWS_ACCESS_KEY|AWS_SECRET_ACCESS_KEY|AWS_SESSION_TOKEN|:s3:|--s3-no-check-bucket|passwd-s3fs/u);
      }
      const envs = (call.opts.envs ?? {}) as Record<string, string>;
      for (const key of Object.keys(envs)) {
        expect(key).not.toMatch(/^(?:RCLONE_S3_|AWS_)/u);
      }
    }
    for (const [path, bytes] of fake.files) {
      expect(path).not.toMatch(/passwd-s3fs|credentials/u);
      expect(new TextDecoder().decode(bytes)).not.toMatch(/RCLONE_S3_|AWS_ACCESS_KEY|AWS_SECRET_ACCESS_KEY|AWS_SESSION_TOKEN/u);
    }
  }

  it("native: mounts Memory and outputs through rclone-oma with OPENMA_SANDBOX_TOKEN only; zero R2/S3 credentials reach the sandbox", async () => {
    const fake = fakeSdk();
    let tokenReads = 0;
    const kit = adapter(fake, { objectStorage: objectStorage(() => { tokenReads += 1; return SANDBOX_TOKEN; }) });
    const { ports } = createSandboxPorts(kit, { storage: { memories: () => { throw new Error("sync not used"); }, authorize: async () => true, outputs: { read: () => { throw new Error("sync not used"); }, publish: async () => { throw new Error("sync not used"); } } }, egress: gatewayDeps });
    const acquired = await kit.lifecycle.acquire({ scope, plan, signal });
    if (acquired === "gone") throw new Error("unexpected");
    await ports.storage.attach({ runtime: acquired.runtime, scope, fence, stores, outputs, signal });
    const mounts = fake.calls.commands.filter((c) => c.cmd.includes("rclone-oma mount "));
    expect(mounts).toHaveLength(3);
    expect(tokenReads).toBe(1);
    // Every mount is verified right after startup.
    const verifies = fake.calls.commands.filter((c) => c.cmd.startsWith("mountpoint -q "));
    expect(verifies.map((c) => /^mountpoint -q '([^']+)'/u.exec(c.cmd)![1])).toEqual(["/mnt/session/outputs", "/mnt/memory/notes", "/mnt/memory/docs"]);
    for (const call of verifies) expect(call.cmd).toContain("ls -A");
    assertNoObjectStoreCredentials(fake);
    const [out, rw, ro] = mounts;
    expect(out!.cmd).toContain("/usr/local/bin/rclone-oma mount ':oma:outputs/t/ws/session-outputs/sess' '/mnt/session/outputs'");
    expect(rw!.cmd).toContain("/usr/local/bin/rclone-oma mount ':oma:memory/store_rw' '/mnt/memory/notes'");
    expect(ro!.cmd).toContain("/usr/local/bin/rclone-oma mount ':oma:memory/store_ro' '/mnt/memory/docs'");
    expect(ro!.cmd).toContain("'--read-only'");
    expect(rw!.cmd).not.toContain("--read-only");
    for (const call of mounts) {
      expect(call.cmd).toContain("--uid=1002");
      expect(call.cmd).toContain("--gid=1003");
      expect(call.cmd).not.toContain("--daemon");
      expect(call.cmd).not.toContain(SANDBOX_TOKEN);
      expect(call.cmd).not.toContain("OPENMA_SANDBOX_TOKEN");
      expect(call.opts).toMatchObject({
        user: "root",
        envs: {
          OMA_GATEWAY_ENDPOINT: "https://control.example",
          OMA_SESSION_ID: "sess",
          OPENMA_SANDBOX_TOKEN: SANDBOX_TOKEN,
        },
      });
      expect(Object.keys((call.opts.envs ?? {}) as Record<string, string>).sort()).toEqual([
        "OMA_GATEWAY_ENDPOINT",
        "OMA_SESSION_ID",
        "OPENMA_SANDBOX_TOKEN",
      ]);
    }
    // Idempotent while the attempt token is unchanged; turn_end drains without remounting.
    await ports.storage.attach({ runtime: acquired.runtime, scope, fence, stores, outputs, signal });
    await ports.storage.sync({ runtime: acquired.runtime, scope, fence, stores, outputs, reason: "turn_end", signal });
    expect(fake.calls.commands.filter((c) => c.cmd.includes("rclone-oma mount "))).toHaveLength(3);
    await ports.storage.detach({ runtime: acquired.runtime, scope });
    expect(fake.calls.commands.filter((c) => c.cmd.startsWith("umount"))).toHaveLength(3);
  });

  it("native: fails closed when gatewayEndpoint or sandboxToken is missing or invalid (no :s3: fallback)", () => {
    const fake = fakeSdk();
    const kit = adapter(fake);
    const prefix = () => "t/ws/session-outputs/sess/";
    expect(() => e2bObjectStorage(kit.vendor, { outputsPrefix: prefix } as unknown as E2BObjectStorageOptions))
      .toThrow(/require both gatewayEndpoint and sandboxToken/);
    expect(() => e2bObjectStorage(kit.vendor, { outputsPrefix: prefix, gatewayEndpoint: "https://control.example" } as unknown as E2BObjectStorageOptions))
      .toThrow(/require both gatewayEndpoint and sandboxToken/);
    expect(() => e2bObjectStorage(kit.vendor, { outputsPrefix: prefix, gatewayEndpoint: "https://control.example", sandboxToken: "   " }))
      .toThrow(/non-empty sandboxToken/);
    expect(() => e2bObjectStorage(kit.vendor, { outputsPrefix: prefix, gatewayEndpoint: "file:///tmp/storage", sandboxToken: SANDBOX_TOKEN }))
      .toThrow(/HTTP\(S\) URL/);
    expect(() => e2bObjectStorage(kit.vendor, { outputsPrefix: prefix, gatewayEndpoint: "https://control.example?token=leak", sandboxToken: SANDBOX_TOKEN }))
      .toThrow(/without credentials, query, or fragment/);
    expect(() => e2bObjectStorage(kit.vendor, { outputsPrefix: prefix, gatewayEndpoint: "https://user:pass@control.example", sandboxToken: SANDBOX_TOKEN }))
      .toThrow(/without credentials, query, or fragment/);
  });

  it("native: drains writable rclone-oma VFS write-back queues at turn/checkpoint/stop boundaries, skipping interval and read-only mounts", async () => {
    const fake = fakeSdk();
    const kit = adapter(fake, { objectStorage: objectStorage() });
    const { ports } = createSandboxPorts(kit, { storage: {} as never, egress: gatewayDeps });
    const acquired = await kit.lifecycle.acquire({ scope, plan, signal });
    if (acquired === "gone") throw new Error("unexpected");
    await ports.storage.attach({ runtime: acquired.runtime, scope, fence, stores, outputs, signal });

    await ports.storage.sync({ runtime: acquired.runtime, scope, fence, stores, outputs, reason: "interval", signal });
    expect(fake.calls.commands.filter((c) => c.cmd.includes("OMA_RCLONE_DRAIN_V1"))).toHaveLength(0);

    for (const reason of ["checkpoint", "turn_end", "before_stop"] as const) {
      await ports.storage.sync({ runtime: acquired.runtime, scope, fence, stores, outputs, reason, signal });
    }
    const drains = fake.calls.commands.filter((c) => c.cmd.includes("OMA_RCLONE_DRAIN_V1"));
    expect(drains).toHaveLength(3);
    for (const call of drains) {
      expect(call.opts.user).toBe("root");
      expect(call.opts.envs ?? {}).not.toHaveProperty("HTTPS_PROXY");
      expect(call.cmd).toContain(":oma:outputs/t/ws/session-outputs/sess");
      expect(call.cmd).toContain(":oma:memory/store_rw");
      expect(call.cmd).toContain('"endpoint":"https://control.example"');
      expect(call.cmd).toContain('"sessionId":"sess"');
      expect(call.cmd).not.toContain("/mnt/memory/docs");
      expect(call.cmd).not.toContain(":s3:");
    }
    assertNoObjectStoreCredentials(fake);
  });

  it("native: storage commands do not inherit the Session's relay env (HTTPS_PROXY / AWS_CA_BUNDLE / Vault placeholders)", async () => {
    const fake = fakeSdk();
    const kit = adapter(fake, { objectStorage: objectStorage() });
    const { ports } = createSandboxPorts(kit, { storage: {} as never, egress: gatewayDeps });
    const acquired = await kit.lifecycle.acquire({ scope, plan, signal });
    if (acquired === "gone") throw new Error("unexpected");
    // Execution order (design §0.0 rule 7): egress.attach, then storage.attach.
    const policy = {
      scope: { workspaceId: "ws", sessionId: "sess", generation: 1 },
      networking: { type: "unrestricted" as const },
      substitutions: [{ credentialId: "vault", envName: "API_TOKEN", placeholder: "oma_vault_x", hosts: [], inject: { header: true, body: false } }],
    };
    await ports.egress.attach({ runtime: acquired.runtime, scope, fence, policy, signal });
    await kit.native!.storage!({} as never).attach({ runtime: acquired.runtime, scope, fence, stores: [stores[0]!], outputs, signal });
    const storageCalls = fake.calls.commands.filter((c) => c.cmd.includes("rclone-oma mount ") || c.cmd.startsWith("mountpoint -q ") || c.cmd.startsWith("mkdir -p /mnt/session/outputs"));
    expect(storageCalls.length).toBeGreaterThanOrEqual(5);
    for (const call of storageCalls) {
      const envs = (call.opts.envs ?? {}) as Record<string, string>;
      for (const name of ["AWS_CA_BUNDLE", "SSL_CERT_FILE", "HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "API_TOKEN"]) expect(envs).not.toHaveProperty(name);
    }
    assertNoObjectStoreCredentials(fake);
    // The agent's own commands still see the relay env.
    await acquired.runtime.run("env");
    expect(fake.calls.commands.at(-1)!.opts.envs).toMatchObject({ API_TOKEN: "oma_vault_x", HTTPS_PROXY: "http://127.0.0.1:18080" });
  });

  it("native: remounts when the execution attempt's sandbox token rotates and skips remount when unchanged", async () => {
    const fake = fakeSdk();
    let currentToken = "oma_sbx_attempt_1";
    const kit = adapter(fake, { objectStorage: objectStorage(() => currentToken) });
    const acquired = await kit.lifecycle.acquire({ scope, plan, signal });
    if (acquired === "gone") throw new Error("unexpected");
    const storage = kit.native!.storage!({} as never);
    await storage.attach({ runtime: acquired.runtime, scope, fence, stores: [stores[0]!], outputs, signal });
    expect(fake.calls.commands.filter((c) => c.cmd.includes("rclone-oma mount "))).toHaveLength(2);

    // Same token: interval sync and re-attach do not remount.
    await storage.sync({ runtime: acquired.runtime, scope, fence, stores: [stores[0]!], outputs, reason: "interval", signal });
    await storage.attach({ runtime: acquired.runtime, scope, fence, stores: [stores[0]!], outputs, signal });
    expect(fake.calls.commands.filter((c) => c.cmd.includes("rclone-oma mount "))).toHaveLength(2);

    // New attempt rotates token: remounts both targets with the fresh token only in env.
    currentToken = "oma_sbx_attempt_2";
    await storage.sync({ runtime: acquired.runtime, scope, fence, stores: [stores[0]!], outputs, reason: "interval", signal });
    const mounts = fake.calls.commands.filter((c) => c.cmd.includes("rclone-oma mount "));
    expect(mounts).toHaveLength(4);
    for (const remount of mounts.slice(2)) {
      expect(remount.cmd).toMatch(/^\(mountpoint -q '\/mnt\//u);
      expect((remount.opts.envs as Record<string, string>).OPENMA_SANDBOX_TOKEN).toBe("oma_sbx_attempt_2");
    }
    assertNoObjectStoreCredentials(fake);
  });

  it("native: a mount process that exits 0 without a mountpoint fails attach (Memory and outputs)", async () => {
    for (const [stores_, expected] of [[[], "/mnt/session/outputs"], [[stores[0]!], "/mnt/session/outputs"]] as const) {
      const fake = fakeSdk();
      const kit = adapter(fake, { objectStorage: objectStorage() });
      const acquired = await kit.lifecycle.acquire({ scope, plan, signal });
      if (acquired === "gone") throw new Error("unexpected");
      const storage = kit.native!.storage!({} as never);
      // rclone-oma exits 0 or dies before mounting; verifyMount catches it.
      fake.errors.verifyMount = { exitCode: 90, stderr: "not a mountpoint" };
      await expect(storage.attach({ runtime: acquired.runtime, scope, fence, stores: [...stores_], outputs, signal }))
        .rejects.toThrow(`E2B storage mount ${expected} is not usable (exit 90): not a mountpoint`);
      expect(fake.calls.commands.filter((c) => c.cmd.includes("rclone-oma mount "))).toHaveLength(1);
    }
    // Outputs mounted, the Memory mount alone fails its listing (token rejected through FUSE).
    const fake = fakeSdk();
    const kit = adapter(fake, { objectStorage: objectStorage() });
    const acquired = await kit.lifecycle.acquire({ scope, plan, signal });
    if (acquired === "gone") throw new Error("unexpected");
    const storage = kit.native!.storage!({} as never);
    const run = acquired.runtime.run.bind(acquired.runtime);
    (acquired.runtime as unknown as { run: typeof run }).run = async (cmd, opts) =>
      cmd.startsWith("mountpoint -q '/mnt/memory/notes'") ? { exitCode: 2, stdout: "", stderr: "ls: reading directory: Input/output error" } : run(cmd, opts);
    await expect(storage.attach({ runtime: acquired.runtime, scope, fence, stores: [stores[0]!], outputs, signal }))
      .rejects.toThrow("E2B storage mount /mnt/memory/notes is not usable (exit 2): ls: reading directory: Input/output error");
  });

  it("without objectStorage there is no native storage: Memory is copied in and written back, outputs upload at turn_end, with zero S3/R2 credentials in the sandbox", async () => {
    const fake = fakeSdk();
    const kit = adapter(fake);
    expect(kit.native).toBeUndefined();
    const memory = new Map([["/a.md", "one"]]);
    const sha = async (text: string) => Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text))), (b) => b.toString(16).padStart(2, "0")).join("");
    const memories = {
      async list() { return Promise.all([...memory].map(async ([path, content]) => ({ id: path, path, contentSha256: await sha(content), content }))); },
      async create(input: { path: string; content: string }) { memory.set(input.path, input.content); return { type: "applied" as const }; },
      async update(input: { path: string; content: string }) { memory.set(input.path, input.content); return { type: "applied" as const }; },
      async delete(input: { memoryId: string }) { memory.delete(input.memoryId); return { type: "applied" as const }; },
    };
    const published: string[] = [];
    let failPublish = false;
    const { ports } = createSandboxPorts(kit, {
      storage: {
        memories: () => memories,
        authorize: async () => true,
        outputs: { async *read() {}, async publish(input) {
          if (failPublish) throw new Error("R2 put failed");
          for await (const [path] of input.files) published.push(path);
        } },
      },
      egress: gatewayDeps,
    });
    const acquired = await kit.lifecycle.acquire({ scope, plan, signal });
    if (acquired === "gone") throw new Error("unexpected");
    await ports.storage.attach({ runtime: acquired.runtime, scope, fence, stores: [stores[0]!], outputs, signal });
    expect(new TextDecoder().decode(fake.files.get("/mnt/memory/notes/a.md"))).toBe("one");
    expect(fake.calls.commands.some((c) => c.cmd.includes("rclone"))).toBe(false);
    fake.files.set("/mnt/memory/notes/b.md", new TextEncoder().encode("two"));
    fake.files.set("/mnt/session/outputs/report.md", new TextEncoder().encode("# done"));
    await ports.storage.sync({ runtime: acquired.runtime, scope, fence, stores: [stores[0]!], outputs, reason: "interval", signal });
    expect(memory.get("/b.md")).toBe("two");
    expect(published).toEqual([]);
    await ports.storage.sync({ runtime: acquired.runtime, scope, fence, stores: [stores[0]!], outputs, reason: "turn_end", signal });
    expect(published).toEqual(["report.md"]);
    assertNoObjectStoreCredentials(fake);
    failPublish = true;
    await expect(ports.storage.sync({ runtime: acquired.runtime, scope, fence, stores: [], outputs, reason: "turn_end", signal })).rejects.toThrow("R2 put failed");
  });

  it("copy sync: two Sessions sharing one Memory Store observe each other's synced edits without any S3/R2 credentials in either sandbox", async () => {
    const shared = new Map<string, string>([["/init.md", "seed"]]);
    const sha = async (text: string) => Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text))), (b) => b.toString(16).padStart(2, "0")).join("");
    const memories = {
      async list() { return Promise.all([...shared].map(async ([path, content]) => ({ id: path, path, contentSha256: await sha(content), content }))); },
      async create(input: { path: string; content: string }) { shared.set(input.path, input.content); return { type: "applied" as const }; },
      async update(input: { path: string; content: string }) { shared.set(input.path, input.content); return { type: "applied" as const }; },
      async delete(input: { memoryId: string }) { shared.delete(input.memoryId); return { type: "applied" as const }; },
    };
    const makeSession = async (sessionId: string) => {
      const fake = fakeSdk();
      const kit = adapter(fake);
      const { ports } = createSandboxPorts(kit, {
        storage: { memories: () => memories, authorize: async () => true, outputs: { async *read() {}, async publish() {} } },
        egress: gatewayDeps,
      });
      const sessionScope = { ...scope, sessionId };
      const sessionFence = { ...fence, sessionId };
      const acquired = await kit.lifecycle.acquire({ scope: sessionScope, plan: { ...plan, labels: { workspaceId: "ws", sessionId } }, signal });
      if (acquired === "gone") throw new Error("unexpected");
      await ports.storage.attach({ runtime: acquired.runtime, scope: sessionScope, fence: sessionFence, stores: [stores[0]!], outputs, signal });
      return { fake, ports, runtime: acquired.runtime, scope: sessionScope, fence: sessionFence };
    };

    const a = await makeSession("sess_a");
    const b = await makeSession("sess_b");
    expect(new TextDecoder().decode(a.fake.files.get("/mnt/memory/notes/init.md"))).toBe("seed");
    expect(new TextDecoder().decode(b.fake.files.get("/mnt/memory/notes/init.md"))).toBe("seed");

    a.fake.files.set("/mnt/memory/notes/from-a.md", new TextEncoder().encode("written by A"));
    await a.ports.storage.sync({ runtime: a.runtime, scope: a.scope, fence: a.fence, stores: [stores[0]!], outputs, reason: "turn_end", signal });
    await b.ports.storage.sync({ runtime: b.runtime, scope: b.scope, fence: b.fence, stores: [stores[0]!], outputs, reason: "turn_end", signal });
    expect(new TextDecoder().decode(b.fake.files.get("/mnt/memory/notes/from-a.md"))).toBe("written by A");

    b.fake.files.set("/mnt/memory/notes/from-b.md", new TextEncoder().encode("written by B"));
    await b.ports.storage.sync({ runtime: b.runtime, scope: b.scope, fence: b.fence, stores: [stores[0]!], outputs, reason: "turn_end", signal });
    await a.ports.storage.sync({ runtime: a.runtime, scope: a.scope, fence: a.fence, stores: [stores[0]!], outputs, reason: "turn_end", signal });
    expect(new TextDecoder().decode(a.fake.files.get("/mnt/memory/notes/from-b.md"))).toBe("written by B");

    assertNoObjectStoreCredentials(a.fake);
    assertNoObjectStoreCredentials(b.fake);
  });
});

describe("E2B v2 egress (generic forwarder over the E2B vendor)", () => {
  it("installs the relay against the gateway with a sandbox token, sets placeholders and allows only the gateway beyond the policy", async () => {
    const fake = fakeSdk();
    const kit = adapter(fake);
    const memory = memorySandboxTokens({ sessionId: "sess" });
    const hashes: string[] = [];
    const store: SandboxTokenStore = { ...memory.store, async replaceTokenHash(input) {
      const result = await memory.store.replaceTokenHash(input);
      if (result === "replaced") hashes.splice(0, hashes.length, input.tokenSha256);
      return result;
    } };
    const holder = attemptSandboxTokens();
    const attempt = attemptOfFence(fence)!;
    let issued = 0;
    const issue = async () => { issued++; return issueSandboxCredential(store, attempt, { scope: "all", egressCaCipher: memory.egressCaCipher }); };
    const harnessEnv = async () => ({ ANTHROPIC_AUTH_TOKEN: (await holder.credential(attempt, issue)).token });
    const { ports } = createSandboxPorts(kit, {
      storage: {} as never,
      egress: {
        gateway: {
          ...gatewayDeps.gateway,
          endpoint: { url: "https://control.example" },
          issueToken: async ({ attempt: current, sandbox }) => (await holder.relayCredential(current!, issue, sandbox)).token,
          issueEgressCredential: async ({ attempt: current, sandbox }) => {
            const cred = await holder.relayCredential(current!, issue, sandbox);
            return { token: cred.token, egressCaCert: cred.egressCaCertPem };
          },
        },
      },
    });
    const acquired = await kit.lifecycle.acquire({ scope, plan, signal });
    if (acquired === "gone") throw new Error("unexpected");
    const policy = {
      scope: { workspaceId: "ws", sessionId: "sess", generation: 1 },
      networking: { type: "limited" as const, hosts: ["pypi.org"], packageSources: [], mcpHosts: [] },
      substitutions: [{ credentialId: "cap_cli:GITHUB_TOKEN", envName: "GITHUB_TOKEN", placeholder: "__cap_managed__", hosts: [], inject: { header: true, body: false } }],
    };
    await ports.egress.attach({ runtime: acquired.runtime, scope, fence, policy, signal });
    expect(issued).toBe(1);
    const old = (await harnessEnv()).ANTHROPIC_AUTH_TOKEN;
    expect(hashes).toHaveLength(1);
    expect(fake.calls.network.at(-1)).toEqual({ allowOut: ["control.example", "pypi.org"], denyOut: ["0.0.0.0/0"] });
    expect(new TextDecoder().decode(fake.files.get("/workspace/.oma-egress/relay.cjs")).length).toBeGreaterThan(1_000);
    const staged = [...fake.files.keys()].filter((path) => /^\/workspace\/\.oma-egress\/binding\.[0-9a-f]{24}\.next\.json$/u.test(path));
    expect(staged).toHaveLength(1);
    const binding = JSON.parse(new TextDecoder().decode(fake.files.get(staged[0]!)));
    expect(binding).toEqual({
      endpoint: "https://control.example",
      sessionId: "sess",
      token: old,
      egressCaCert: expect.stringContaining("-----BEGIN CERTIFICATE-----"),
      networking: {
        type: "limited",
        allowedHosts: ["pypi.org"],
        packageHosts: [],
        mcpHosts: [],
        channelHosts: [],
      },
      deliveryId: expect.stringMatching(/^[0-9a-f]{24}$/u),
    });
    // Every generic exec runs from /workspace, where the installer's relative paths live.
    expect(fake.calls.commands.filter((c) => c.cmd.includes(".oma-egress")).every((c) => c.cmd.startsWith("cd /workspace 2>/dev/null; "))).toBe(true);
    const run = await acquired.runtime.run("env");
    void run;
    const envs = fake.calls.commands.at(-1)!.opts.envs as Record<string, string>;
    expect(envs).toMatchObject({ GITHUB_TOKEN: "__cap_managed__", HTTPS_PROXY: "http://127.0.0.1:18080", SSL_CERT_FILE: "/workspace/.oma-egress/ca-bundle.crt" });
    await ports.egress.attach({ runtime: acquired.runtime, scope, fence, policy, signal });
    expect(issued).toBe(1);
    const rebuilt = await kit.lifecycle.acquire({ scope, plan, signal });
    if (rebuilt === "gone") throw new Error("unexpected");
    await ports.egress.attach({ runtime: rebuilt.runtime, scope, fence, policy, signal });
    const fresh = (await harnessEnv()).ANTHROPIC_AUTH_TOKEN;
    expect(issued).toBe(2);
    expect(fresh).not.toBe(old);
    expect(hashes).toHaveLength(1);
    const deliveries = [...fake.files.entries()].filter(([path]) => path.endsWith(".next.json")).map(([, bytes]) => JSON.parse(new TextDecoder().decode(bytes)));
    expect(deliveries.at(-1).token).toBe(fresh);
    expect(deliveries.at(-1).egressCaCert).toBe(binding.egressCaCert);
    expect((await authenticateSandboxToken(store, { sessionId: "sess", token: old, channel: "api" })).type).toBe("rejected");
    expect((await authenticateSandboxToken(store, { sessionId: "sess", token: fresh, channel: "api" })).type).toBe("accepted");
    await ports.egress.revoke({ runtime: acquired.runtime, scope, fence, reason: "completed" });
    await acquired.runtime.run("env");
    expect((fake.calls.commands.at(-1)!.opts.envs as Record<string, string>).HTTPS_PROXY).toBe("");
  });

  it("installs no relay without substitutions", async () => {
    const fake = fakeSdk();
    const kit = adapter(fake);
    const { ports } = createSandboxPorts(kit, { storage: {} as never, egress: gatewayDeps });
    const acquired = await kit.lifecycle.acquire({ scope, plan, signal });
    if (acquired === "gone") throw new Error("unexpected");
    await ports.egress.attach({ runtime: acquired.runtime, scope, fence, policy: null, signal });
    expect(fake.files.has("/workspace/.oma-egress/relay.cjs")).toBe(false);
  });
});

describe("a deleted environment snapshot", () => {
  it("is gone for the error E2B really returns (SandboxError, status 404)", async () => {
    const error = apiError("SandboxError", 404);
    error.message = "404: template 'team/oma-env-1' not found";
    const { isGone } = await import("../src/v2");
    expect(isGone(error)).toBe(true);
  });

  it("acquire from it returns gone instead of throwing", async () => {
    const error = apiError("SandboxError", 404);
    const { createE2BV2Adapter } = await import("../src/v2");
    const sdk = { Sandbox: { create: async () => { throw error; } } };
    const adapter = createE2BV2Adapter({ sdk: sdk as never, connection: {}, leaseMs: 120_000, maxLifetimeMs: 3_600_000 });
    await expect(adapter.lifecycle.acquire({ scope: { workspaceId: "ws", sessionId: "sess", workId: "sess" } as never, plan: { ...plan, from: { environmentSnapshot: { adapter: "e2b", ref: "deleted" } } }, signal })).resolves.toBe("gone");
  });
});
