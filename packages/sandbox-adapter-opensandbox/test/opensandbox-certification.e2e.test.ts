import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { SandboxManager } from "@alibaba-group/opensandbox";
import { createSandboxPorts } from "@open-managed-agents/sandbox-port-kit";
import { optionsFromEnvironment, type OpenSandbox } from "../src/index";
import { createOpenSandboxV2Adapter, type OpenSandboxBackend } from "../src/v2";

function certAdapter(env: Record<string, string | undefined> = process.env) {
  const backend = (env.OPENSANDBOX_RUNTIME ?? "docker") as OpenSandboxBackend;
  const connection = optionsFromEnvironment({ ...env, OPENSANDBOX_RUNTIME: backend });
  const leaseMs = Math.max(connection.timeoutSeconds * 1000, 300_000);
  const adapter = createOpenSandboxV2Adapter({
    connection,
    backend,
    deploymentId: `cert-${randomUUID().slice(0, 8)}`,
    leaseMs,
    networkEnforcement: false,
  });
  const image = backend === "fast" ? connection.templateId! : connection.image;
  return { adapter, backend, connection, leaseMs, image };
}

function certPlan(sessionId: string, image: string, idleMs = 60_000) {
  return {
    from: { image },
    egress: null,
    stores: [],
    outputs: { bindingId: `outputs:${sessionId}`, mountPath: "/mnt/session/outputs" as const },
    idleMs,
    labels: { workspaceId: "ws-cert", sessionId },
  };
}

it.skipIf(process.env.OMA_OPENSANDBOX_CERTIFICATION !== "1")("runs the SDK-backed adapter against a real OpenSandbox server", async () => {
  const sessionId = `sdk-certification-${randomUUID()}`;
  const scope = { workspaceId: "ws-cert", environmentId: "env-cert", sessionId, workId: sessionId };
  const signal = new AbortController().signal;
  const { adapter, image } = certAdapter();
  const marker = `OPENMA_OFFICIAL_SDK_${randomUUID()}`;
  const binary = Uint8Array.of(0, 255, 1, 0, 10, 13, 194, 169);
  let original: OpenSandbox | undefined;
  let attached: OpenSandbox | undefined;
  try {
    const acquired = await adapter.lifecycle.acquire({ scope, plan: certPlan(sessionId, image), signal });
    if (acquired === "gone") throw new Error("unexpected gone");
    original = acquired.runtime;
    if (process.env.OPENSANDBOX_RUNTIME === "fast") expect(original.id).toMatch(/^fsb-/);
    expect(await original.status()).toBe("running");
    expect(await original.exec(`printf '%s' '${marker}'`)).toBe(marker);
    expect(await original.exec("printf out; printf err >&2; exit 7")).toBe("out\nerr\n[exit 7]");
    await original.writeFile("/workspace/sdk-check.txt", marker);
    expect(await original.readFile("/workspace/sdk-check.txt")).toBe(marker);
    await original.writeFileBytes("/workspace/sdk-check.bin", binary);
    expect(await original.readFileBytes("/workspace/sdk-check.bin")).toEqual(binary);
    await original.renewLease({ ttlMs: 180_000 });
    const reattached = await adapter.lifecycle.attach({ scope, handle: acquired.handle, signal });
    if (reattached === "gone") throw new Error("unexpected gone on attach");
    attached = reattached.runtime;
    expect(await attached.readFileBytes("/workspace/sdk-check.bin")).toEqual(binary);

    const child = await attached.spawnDuplexProcess({
      command: "node", args: ["-e", "process.stdin.on('data', b => {process.stdout.write(b); process.stderr.write(b)}); process.stdin.on('end', () => process.exitCode = 7)"],
    });
    const stdout = new Response(child.stdout).arrayBuffer();
    const stderr = new Response(child.stderr).arrayBuffer();
    const writer = child.stdin.getWriter();
    await writer.write(binary);
    await writer.close();
    expect(new Uint8Array(await stdout)).toEqual(binary);
    expect(new Uint8Array(await stderr)).toEqual(binary);
    expect(await child.exited).toEqual({ code: 7, signal: null });

    const id = original.id;
    await attached.destroy();
    await original.destroy();
    expect(await original.status()).toBe("stopped");
    const manager = SandboxManager.create({ connectionConfig: {
      domain: process.env.OPENSANDBOX_DOMAIN,
      protocol: process.env.OPENSANDBOX_PROTOCOL === "https" ? "https" : "http",
      apiKey: process.env.OPENSANDBOX_API_KEY ?? process.env.OPEN_SANDBOX_API_KEY,
      disableMetrics: true,
    } });
    try {
      await expect.poll(async () => {
        try { return (await manager.getSandboxInfo(id)).status.state.toLowerCase(); }
        catch (error) { expect(error).toMatchObject({ statusCode: 404 }); return "deleted"; }
      }, { timeout: Number(process.env.OPENSANDBOX_READY_TIMEOUT_MS ?? 120_000), interval: 500 }).toMatch(/^(terminated|deleted)$/);
    }
    finally { await manager.close(); }
  } finally {
    try { await attached?.destroy(); }
    finally { await original?.destroy(); }
  }
}, 240_000);

function certificationManager() {
  return SandboxManager.create({ connectionConfig: {
    domain: process.env.OPENSANDBOX_DOMAIN,
    protocol: process.env.OPENSANDBOX_PROTOCOL === "https" ? "https" : "http",
    apiKey: process.env.OPENSANDBOX_API_KEY ?? process.env.OPEN_SANDBOX_API_KEY,
    disableMetrics: true,
  } });
}

it.skipIf(process.env.OMA_OPENSANDBOX_CERTIFICATION !== "1")("pauses, resumes, snapshots and restores against a real OpenSandbox server", async () => {
  const sessionId = `sdk-certification-${randomUUID()}`;
  const scope = { workspaceId: "ws-cert", environmentId: "env-cert", sessionId, workId: sessionId };
  const signal = new AbortController().signal;
  const { adapter, image } = certAdapter({ ...process.env, OPENSANDBOX_RUNTIME: process.env.OPENSANDBOX_RUNTIME ?? "docker" });
  const plan = certPlan(sessionId, image);
  const marker = `OPENMA_PAUSE_${randomUUID()}`;
  const binary = Uint8Array.of(0, 255, 1, 0, 10, 13, 194, 169);
  const manager = certificationManager();
  const owned: OpenSandbox[] = [];
  const snapshots: string[] = [];
  try {
    // Docker freeze and Fast Sandbox guest checkpoints retain processes.
    const acquired = await adapter.lifecycle.acquire({ scope, plan, signal });
    if (acquired === "gone") throw new Error("unexpected gone");
    const original = acquired.runtime;
    owned.push(original);
    await original.writeFile("/workspace/state.txt", marker);
    await original.writeFileBytes("/workspace/state.bin", binary);
    // A process plus in-memory state proves pause retains the same resource.
    await original.exec("nohup sh -c 'n=0; while true; do n=$((n+1)); echo $n > /workspace/counter; sleep 0.2; done' >/dev/null 2>&1 & echo $! > /workspace/loop.pid");
    const pid = (await original.readFile("/workspace/loop.pid")).trim();

    // In-place pause/resume on the same adapter object.
    const paused = await original.suspend({ kind: "memory" });
    expect(paused).toMatchObject({ provider: "opensandbox", scope: "runtime", checkpointId: original.id });
    expect(await original.status()).toBe("suspended");
    const frozen = (await manager.getSandboxInfo(original.id)).status.state;
    expect(frozen).toBe("Paused");
    await original.resume(paused);
    expect(await original.status()).toBe("running");
    expect(await original.readFile("/workspace/state.txt")).toBe(marker);
    expect(await original.readFileBytes("/workspace/state.bin")).toEqual(binary);
    expect(await original.exec(`kill -0 ${pid} && echo alive`)).toBe("alive");
    const before = Number(await original.readFile("/workspace/counter"));
    await new Promise(resolve => setTimeout(resolve, 1_000));
    expect(Number(await original.readFile("/workspace/counter"))).toBeGreaterThan(before);

    // Retained-runtime path: pause, then attach by persisted handle.
    await adapter.lifecycle.pause({ scope, runtime: original, handle: acquired.handle, signal });
    const reattached = await adapter.lifecycle.attach({ scope, handle: acquired.handle, signal });
    if (reattached === "gone") throw new Error("unexpected gone on attach");
    const attached = reattached.runtime;
    owned.push(attached);
    expect(await attached.status()).toBe("running");
    expect(await attached.readFile("/workspace/state.txt")).toBe(marker);
    expect(await attached.exec(`kill -0 ${pid} && echo alive`)).toBe("alive");

    // Portable filesystem snapshot and restore into a new runtime.
    await attached.writeFile("/workspace/snapshot.txt", `${marker}-snapshot`);
    const checkpoint = await adapter.lifecycle.checkpoint({ scope, runtime: attached, handle: acquired.handle, signal });
    snapshots.push(checkpoint.ref);
    expect(checkpoint.kind).toBe("snapshot");
    expect((await manager.getSnapshot(checkpoint.ref)).status.state).toBe("Ready");
    await attached.writeFile("/workspace/snapshot.txt", "changed-after-snapshot");
    const resumed = await adapter.lifecycle.resume({ scope, ref: checkpoint, plan, signal });
    if (resumed === "gone") throw new Error("unexpected gone on resume");
    const restored = resumed.runtime;
    owned.push(restored);
    expect(restored.id).not.toBe(original.id);
    expect(await restored.status()).toBe("running");
    expect(await restored.readFile("/workspace/snapshot.txt")).toBe(`${marker}-snapshot`);
    expect(await restored.readFile("/workspace/state.txt")).toBe(marker);
    expect(await restored.readFileBytes("/workspace/state.bin")).toEqual(binary);
    expect(await restored.exec("printf restored-ok")).toBe("restored-ok");
    // Fast Sandbox snapshots restore the VM, including running processes;
    // container filesystem snapshots restore files without the process.
    const frozenCounter = await restored.readFile("/workspace/counter");
    await new Promise(resolve => setTimeout(resolve, 1_000));
    if (process.env.OPENSANDBOX_RUNTIME === "fast") {
      expect(await restored.exec(`kill -0 ${pid} && echo alive`)).toBe("alive");
      expect(Number(await restored.readFile("/workspace/counter"))).toBeGreaterThan(Number(frozenCounter));
    } else {
      expect(await restored.readFile("/workspace/counter")).toBe(frozenCounter);
    }
  } finally {
    for (const sandbox of owned.reverse()) await sandbox.destroy().catch(() => undefined);
    for (const id of snapshots) await manager.deleteSnapshot(id).catch(() => undefined);
    await manager.close();
  }
}, 600_000);

it.skipIf(process.env.OMA_OPENSANDBOX_CERTIFICATION !== "1")("hot-pauses within the active window and resumes intact", async () => {
  const sessionId = `sdk-certification-${randomUUID()}`;
  const scope = { workspaceId: "ws-cert", environmentId: "env-cert", sessionId, workId: sessionId };
  const signal = new AbortController().signal;
  const marker = `OPENMA_TTL_${randomUUID()}`;
  // Pause does not freeze expires_at. Suspend renews to the normal active
  // window (not a long retention TTL), then pauses; expiry stays absolute.
  const { adapter, image } = certAdapter({ ...process.env, OPENSANDBOX_TIMEOUT_SECONDS: "300" });
  const manager = certificationManager();
  let sandbox: OpenSandbox | undefined;
  try {
    const acquired = await adapter.lifecycle.acquire({ scope, plan: certPlan(sessionId, image), signal });
    if (acquired === "gone") throw new Error("unexpected gone");
    sandbox = acquired.runtime;
    await sandbox.writeFile("/workspace/ttl.txt", marker);
    await sandbox.renewLease({ ttlMs: 60_000 });
    const checkpoint = await sandbox.suspend({ kind: "filesystem" });
    const paused = await manager.getSandboxInfo(sandbox.id);
    expect(paused.status.state).toBe("Paused");
    const remaining = paused.expiresAt!.getTime() - Date.now();
    expect(remaining).toBeGreaterThan(200_000);
    expect(remaining).toBeLessThanOrEqual(300_000);
    await new Promise(resolve => setTimeout(resolve, 90_000));
    expect((await manager.getSandboxInfo(sandbox.id)).status.state).toBe("Paused");
    await sandbox.resume(checkpoint);
    expect(await sandbox.readFile("/workspace/ttl.txt")).toBe(marker);
  } finally {
    await sandbox?.destroy().catch(() => undefined);
    await manager.close();
  }
}, 300_000);

it.skipIf(process.env.OMA_OPENSANDBOX_CERTIFICATION !== "1")("certifies Sandbox SDK v2 lifecycle, ownership list, Ready snapshot restore, and managed process against a real OpenSandbox server", async () => {
  const backend = (process.env.OPENSANDBOX_RUNTIME ?? "docker") as OpenSandboxBackend;
  const deploymentId = `cert-${randomUUID().slice(0, 8)}`;
  const scope = {
    workspaceId: `ws_cert_${randomUUID().slice(0, 8)}`,
    environmentId: "env_cert",
    sessionId: `sess_cert_${randomUUID().slice(0, 8)}_`,
    workId: `work_cert_${randomUUID().slice(0, 8)}`,
  };
  const signal = new AbortController().signal;
  const connection = optionsFromEnvironment({ ...process.env, OPENSANDBOX_RUNTIME: backend });
  const adapter = createOpenSandboxV2Adapter({
    connection,
    backend,
    deploymentId,
    leaseMs: Math.max(connection.timeoutSeconds * 1000, 1_200_000),
    networkEnforcement: process.env.OPENSANDBOX_NETWORK_ENFORCEMENT !== "false",
  });
  const plan = {
    from: { image: backend === "fast" ? connection.templateId! : connection.image },
    egress: null,
    stores: [],
    outputs: { bindingId: `outputs:${scope.sessionId}`, mountPath: "/mnt/session/outputs" },
    idleMs: 300_000,
    labels: { workspaceId: scope.workspaceId, sessionId: scope.sessionId },
  };
  const marker = `OPENMA_V2_${randomUUID()}`;
  const handles: Array<{ provider: string; runtimeId: string; metadata?: Readonly<Record<string, string | number | boolean | null>> }> = [];
  const refs: Array<{ provider: string; ref: string; kind: "self" | "snapshot"; metadata?: Readonly<Record<string, string | number | boolean | null>> }> = [];
  try {
    const acquired = await adapter.lifecycle.acquire({ scope, plan, signal });
    expect(acquired).not.toBe("gone");
    if (acquired === "gone") return;
    handles.push(acquired.handle);

    // Ownership-scoped orphan listing finds our sandbox
    const listed = await adapter.lifecycle.list({ labels: { workspaceId: scope.workspaceId }, signal });
    expect(listed.some((item) => item.handle.runtimeId === acquired.handle.runtimeId && item.labels.sessionId === scope.sessionId)).toBe(true);

    // File + exec + managed process
    await adapter.vendor.writeFile(acquired.runtime, "/workspace/v2.txt", new TextEncoder().encode(marker));
    expect(await adapter.vendor.readFile(acquired.runtime, "/workspace/missing-v2-file.txt")).toBeNull();
    const managed = await acquired.runtime.startManagedProcess({
      command: "/usr/bin/env",
      args: ["sh", "-c", "printf '%s' \"$MANAGED_TOKEN\" > /workspace/managed.txt"],
      env: { MANAGED_TOKEN: marker },
    });
    await expect.poll(() => managed.getStatus(), { timeout: 15_000 }).toBe("completed");
    expect(await acquired.runtime.readFile("/workspace/managed.txt")).toBe(marker);

    // Ready snapshot + pause + same-handle attach
    const snapRef = await adapter.lifecycle.checkpoint({ scope, runtime: acquired.runtime, handle: acquired.handle, signal });
    refs.push(snapRef);
    expect(snapRef.kind).toBe("snapshot");

    const pauseRef = await adapter.lifecycle.pause({ scope, runtime: acquired.runtime, handle: acquired.handle, signal });
    expect(pauseRef.kind).toBe("self");
    const attached = await adapter.lifecycle.attach({ scope, handle: acquired.handle, signal });
    expect(attached).not.toBe("gone");
    if (attached !== "gone") {
      expect(attached.handle.runtimeId).toBe(acquired.handle.runtimeId);
      expect(await attached.runtime.readFile("/workspace/v2.txt")).toBe(marker);
    }

    // Snapshot restore produces a changed handle with preserved files
    const restored = await adapter.lifecycle.resume({ scope, ref: snapRef, plan, signal });
    expect(restored).not.toBe("gone");
    if (restored !== "gone") {
      handles.push(restored.handle);
      expect(restored.handle.runtimeId).not.toBe(acquired.handle.runtimeId);
      expect(await restored.runtime.readFile("/workspace/v2.txt")).toBe(marker);
    }
  } finally {
    for (const handle of handles.reverse()) {
      await adapter.lifecycle.release({ scope, handle }).catch(() => undefined);
    }
    for (const ref of refs) {
      await adapter.lifecycle.discard({ scope, ref }).catch(() => undefined);
    }
  }
}, 600_000);

it.skipIf(
  process.env.OMA_OPENSANDBOX_CERTIFICATION !== "1"
  || process.env.OMA_OPENSANDBOX_NATIVE_VAULT_CERTIFICATION !== "1",
)("certifies opt-in native OpenSandbox Credential Vault attach, rotation, and revocation with synthetic tokens", async () => {
  const backend = (process.env.OPENSANDBOX_RUNTIME ?? "docker") as OpenSandboxBackend;
  const deploymentId = `cert-vault-${randomUUID().slice(0, 8)}`;
  const scope = {
    workspaceId: `ws_vault_${randomUUID().slice(0, 8)}`,
    environmentId: "env_vault",
    sessionId: `sess_vault_${randomUUID().slice(0, 8)}`,
    workId: `work_vault_${randomUUID().slice(0, 8)}`,
  };
  const fence = { ...scope, ownerId: "cert", generation: 1, token: "att-cert", expiresAt: "2099-01-01T00:00:00.000Z" };
  const signal = new AbortController().signal;
  const connection = optionsFromEnvironment({ ...process.env, OPENSANDBOX_RUNTIME: backend });
  const adapter = createOpenSandboxV2Adapter({
    connection,
    backend,
    deploymentId,
    leaseMs: Math.max(connection.timeoutSeconds * 1000, 1_200_000),
    egressMode: "native",
  });
  let currentToken = `oma_synthetic_tok_${randomUUID()}`;
  const { ports } = createSandboxPorts(adapter, {
    storage: {} as never,
    egress: {
      gateway: {
        endpoint: { url: "https://gw.invalid" },
        issueToken: async () => "oma_sbx_cert",
        authenticate: async () => null,
        handle: async () => new Response(null, { status: 404 }),
      },
      secrets: {
        read: async () => ({ value: currentToken, expiresAt: null }),
      },
    },
  });
  const targetHost = process.env.OMA_OPENSANDBOX_VAULT_TEST_HOST ?? "httpbin.org";
  const policy = {
    scope: { workspaceId: scope.workspaceId, sessionId: scope.sessionId, generation: 1 },
    networking: { type: "limited" as const, hosts: [targetHost], packageSources: [], mcpHosts: [] },
    substitutions: [{
      credentialId: "synthetic-cert",
      envName: "SYNTHETIC_API_KEY",
      placeholder: "oma_vault_synthetic_placeholder",
      hosts: [targetHost],
      inject: { header: true, body: false },
    }],
  };
  const plan = {
    from: { image: backend === "fast" ? connection.templateId! : connection.image },
    egress: policy,
    stores: [],
    outputs: { bindingId: `outputs:${scope.sessionId}`, mountPath: "/mnt/session/outputs" },
    idleMs: 300_000,
    labels: { workspaceId: scope.workspaceId, sessionId: scope.sessionId },
  };
  let handle: { provider: string; runtimeId: string; metadata?: Readonly<Record<string, string | number | boolean | null>> } | undefined;
  try {
    const acquired = await ports.sandbox.acquire({ scope, plan, signal });
    expect(acquired).not.toBe("gone");
    if (acquired === "gone") return;
    handle = acquired.handle;
    await ports.egress.attach({ runtime: acquired.runtime, scope, fence, policy, signal });
    // Sandbox env contains placeholder, never the synthetic secret
    const envOut = await acquired.runtime.exec("printf '%s' \"$SYNTHETIC_API_KEY\"");
    expect(envOut).toBe("oma_vault_synthetic_placeholder");

    // Rotate synthetic secret
    currentToken = `oma_synthetic_tok_rotated_${randomUUID()}`;
    await ports.egress.update({ runtime: acquired.runtime, scope, fence, policy, changedCredentialIds: ["synthetic-cert"] });

    // Revoke clears vault and placeholder env
    await ports.egress.revoke({ runtime: acquired.runtime, scope, fence, reason: "completed" });
    expect(await acquired.runtime.exec("printf '%s' \"$SYNTHETIC_API_KEY\"")).toBe("");
  } finally {
    if (handle) await ports.sandbox.release({ scope, handle }).catch(() => undefined);
  }
}, 300_000);
