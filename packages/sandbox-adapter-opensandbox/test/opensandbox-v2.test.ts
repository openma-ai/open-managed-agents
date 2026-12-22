import { afterEach, describe, expect, it, vi } from "vitest";
import {
  RetryableSandboxError,
  SandboxGoneError,
  type EgressPolicy,
  type ResumeRef,
  type SandboxHandle,
  type SandboxPlan,
} from "@open-managed-agents/sandbox";
import {
  compileFirewall,
  createSandboxPorts,
  type SandboxEgressDepsPort,
} from "@open-managed-agents/sandbox-port-kit";
import { optionsFromEnvironment } from "../src/opensandbox";
import {
  OPENSANDBOX_BACKEND_LABEL,
  OPENSANDBOX_DEPLOYMENT_LABEL,
  OPENSANDBOX_MANAGED_LABEL,
  OPENSANDBOX_SESSION_LABEL,
  OPENSANDBOX_WORKSPACE_LABEL,
  SandboxAssemblyError,
  applyOpenSandboxFirewall,
  createOpenSandboxV2Adapter,
  decodeEnvironmentSnapshotRef,
  decodeMetadataLabel,
  deploymentLabel,
  encodeEnvironmentSnapshotRef,
  encodeMetadataLabel,
  openSandboxNetworkPolicy,
  type OpenSandboxBackend,
  type OpenSandboxV2AdapterOptions,
} from "../src/v2";
import { completed, type RecordedRequest } from "./sdk-http";

const scope = {
  workspaceId: "ws_alpha",
  environmentId: "env_1",
  sessionId: "session_WaboXu65Gh283G4evtfj_",
  workId: "work_1",
};

const fence = {
  ...scope,
  ownerId: "owner-1",
  generation: 1,
  token: "att-1",
  expiresAt: "2099-01-01T00:00:00.000Z",
};

const baseEnv = {
  OPENSANDBOX_DOMAIN: "control.test:8080",
  OPENSANDBOX_API_KEY: "provider-secret",
  OPENSANDBOX_SNAPSHOT_POLL_MS: "1",
  OPENSANDBOX_READY_TIMEOUT_MS: "5000",
};

const LEASE_MS = 1_800_000;
const IDLE_MS = 300_000;

interface MockSandboxRecord {
  id: string;
  state: string;
  metadata: Record<string, string>;
  createdAt: string;
  expiresAt: string;
  image?: { uri: string };
  snapshotId?: string;
  templateId?: string;
  networkPolicy?: { defaultAction?: string; egress?: Array<{ action: string; target?: string }> };
  credentialProxy?: { enabled?: boolean };
  vault: {
    revision: number;
    credentials: Array<{ name: string; sourceType: string; revision: number; value?: string }>;
    bindings: Array<{ name: string; revision: number; match?: unknown; auth?: unknown }>;
  } | null;
}

interface MockSnapshotRecord {
  id: string;
  sandboxId: string;
  name?: string;
  state: string;
  pollsRemaining?: number;
}

function mockOpenSandboxServer() {
  let nextSandboxNum = 0;
  let nextSnapshotNum = 0;
  const sandboxes = new Map<string, MockSandboxRecord>();
  const snapshots = new Map<string, MockSnapshotRecord>();
  const files = new Map<string, Uint8Array>();
  const calls: RecordedRequest[] = [];
  const server = {
    calls,
    sandboxes,
    snapshots,
    files,
    commands: [completed] as unknown[],
    workdir: "/",
    snapshotPollsBeforeReady: 0,
    nextVaultPatchStatus: undefined as number | undefined,
    override: undefined as ((call: RecordedRequest) => Response | undefined) | undefined,
  };

  vi.stubGlobal("fetch", vi.fn(async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const request = new Request(input, init);
    const contentType = request.headers.get("content-type") ?? "";
    const body = contentType.startsWith("multipart/form-data")
      ? await request.clone().formData()
      : request.body
        ? await request.clone().json().catch(() => undefined)
        : undefined;
    const call: RecordedRequest = {
      url: new URL(request.url),
      method: request.method,
      headers: request.headers,
      body,
    };
    calls.push(call);
    const overridden = server.override?.(call);
    if (overridden) return overridden;

    const { pathname, hostname } = call.url;

    // ── Egress sidecar routes (port 18080) ────────────────────────────
    if (hostname.startsWith("egress-")) {
      const sbId = hostname.slice("egress-".length).split(".")[0]!;
      const rec = sandboxes.get(sbId);
      if (!rec) return Response.json({ message: "sandbox gone" }, { status: 404 });

      if (pathname === "/policy" && call.method === "GET") {
        return Response.json({
          policy: rec.networkPolicy ?? { defaultAction: "deny", egress: [] },
        });
      }
      if (pathname === "/policy" && call.method === "PATCH") {
        const incoming = (call.body as Array<{ action: string; target?: string }>) ?? [];
        const current = rec.networkPolicy ?? { defaultAction: "deny", egress: [] };
        const merged = [...(current.egress ?? [])];
        for (const rule of incoming) {
          const idx = merged.findIndex((r) => r.target?.toLowerCase() === rule.target?.toLowerCase());
          if (idx >= 0) merged[idx] = rule;
          else merged.push(rule);
        }
        rec.networkPolicy = { ...current, egress: merged };
        return new Response(null, { status: 204 });
      }
      if (pathname === "/policy" && call.method === "DELETE") {
        const targets = new Set(((call.body as string[]) ?? []).map((t) => t.toLowerCase()));
        const current = rec.networkPolicy ?? { defaultAction: "deny", egress: [] };
        rec.networkPolicy = {
          ...current,
          egress: (current.egress ?? []).filter((r) => !targets.has((r.target ?? "").toLowerCase())),
        };
        return new Response(null, { status: 204 });
      }
      if (pathname === "/credential-vault" && call.method === "GET") {
        if (!rec.vault) return Response.json({ code: "NOT_FOUND", message: "no vault" }, { status: 404 });
        return Response.json({
          revision: rec.vault.revision,
          credentials: rec.vault.credentials.map(({ name, sourceType, revision }) => ({ name, sourceType, revision })),
          bindings: rec.vault.bindings,
        });
      }
      if (pathname === "/credential-vault" && call.method === "POST") {
        if (rec.vault) return Response.json({ code: "CONFLICT", message: "already exists" }, { status: 409 });
        const payload = call.body as {
          credentials: Array<{ name: string; source: { type?: string; value?: string } }>;
          bindings: Array<{ name: string; match: unknown; auth: { type?: string } }>;
        };
        rec.vault = {
          revision: 1,
          credentials: payload.credentials.map((c) => ({
            name: c.name,
            sourceType: c.source.type ?? "inline",
            revision: 1,
            value: c.source.value,
          })),
          bindings: payload.bindings.map((b) => ({
            name: b.name,
            revision: 1,
            match: b.match,
            auth: { type: b.auth.type ?? "passthrough" },
          })),
        };
        return Response.json({
          revision: rec.vault.revision,
          credentials: rec.vault.credentials.map(({ name, sourceType, revision }) => ({ name, sourceType, revision })),
          bindings: rec.vault.bindings,
        }, { status: 201 });
      }
      if (pathname === "/credential-vault" && call.method === "PATCH") {
        if (server.nextVaultPatchStatus !== undefined) {
          const status = server.nextVaultPatchStatus;
          server.nextVaultPatchStatus = undefined;
          return Response.json({ code: "CONFLICT", message: "revision conflict" }, { status });
        }
        if (!rec.vault) return Response.json({ code: "NOT_FOUND", message: "no vault" }, { status: 404 });
        const payload = call.body as {
          expectedRevision?: number;
          credentials?: { add?: Array<{ name: string; source: { type?: string; value?: string } }>; replace?: Array<{ name: string; source: { type?: string; value?: string } }>; delete?: string[] };
          bindings?: { add?: Array<{ name: string; match: unknown; auth: { type?: string } }>; replace?: Array<{ name: string; match: unknown; auth: { type?: string } }>; delete?: string[] };
        };
        if (payload.expectedRevision !== undefined && payload.expectedRevision !== rec.vault.revision) {
          return Response.json({ code: "PRECONDITION_FAILED", message: "stale revision" }, { status: 412 });
        }
        rec.vault.revision += 1;
        const rev = rec.vault.revision;
        for (const del of payload.credentials?.delete ?? []) {
          rec.vault.credentials = rec.vault.credentials.filter((c) => c.name !== del);
        }
        for (const add of payload.credentials?.add ?? []) {
          rec.vault.credentials.push({ name: add.name, sourceType: add.source.type ?? "inline", revision: rev, value: add.source.value });
        }
        for (const rep of payload.credentials?.replace ?? []) {
          const idx = rec.vault.credentials.findIndex((c) => c.name === rep.name);
          const item = { name: rep.name, sourceType: rep.source.type ?? "inline", revision: rev, value: rep.source.value };
          if (idx >= 0) rec.vault.credentials[idx] = item;
          else rec.vault.credentials.push(item);
        }
        for (const del of payload.bindings?.delete ?? []) {
          rec.vault.bindings = rec.vault.bindings.filter((b) => b.name !== del);
        }
        for (const add of payload.bindings?.add ?? []) {
          rec.vault.bindings.push({ name: add.name, revision: rev, match: add.match, auth: { type: add.auth.type ?? "passthrough" } });
        }
        for (const rep of payload.bindings?.replace ?? []) {
          const idx = rec.vault.bindings.findIndex((b) => b.name === rep.name);
          const item = { name: rep.name, revision: rev, match: rep.match, auth: { type: rep.auth.type ?? "passthrough" } };
          if (idx >= 0) rec.vault.bindings[idx] = item;
          else rec.vault.bindings.push(item);
        }
        return Response.json({
          revision: rec.vault.revision,
          credentials: rec.vault.credentials.map(({ name, sourceType, revision }) => ({ name, sourceType, revision })),
          bindings: rec.vault.bindings,
        });
      }
      if (pathname === "/credential-vault" && call.method === "DELETE") {
        if (!rec.vault) return Response.json({ code: "NOT_FOUND", message: "no vault" }, { status: 404 });
        rec.vault = null;
        return new Response(null, { status: 204 });
      }
    }

    // ── Execd routes (port 44772) ─────────────────────────────────────
    if (hostname.startsWith("exec-")) {
      const sbId = hostname.slice("exec-".length).split(".")[0]!;
      const rec = sandboxes.get(sbId);
      if (!rec || rec.state === "Deleted" || rec.state === "Terminated") {
        return Response.json({ message: "sandbox gone" }, { status: 404 });
      }
      if (pathname === "/ping") return Response.json({ status: "ok" });
      if (pathname === "/command") {
        const cmd = (call.body as { command?: string } | undefined)?.command ?? "";
        const events = cmd === "pwd"
          ? [{ type: "stdout", text: server.workdir }, completed]
          : server.commands;
        const text = events.map((ev) => `data: ${JSON.stringify(ev)}\r\n\r\n`).join("");
        return new Response(text, { headers: { "Content-Type": "text/event-stream" } });
      }
      if (pathname === "/directories" || pathname === "/files") {
        return new Response(null, { status: 204 });
      }
      if (pathname === "/files/upload") {
        const form = call.body as FormData;
        const metaRaw = await (form.get("metadata") as Blob).text();
        const meta = JSON.parse(metaRaw) as { path: string };
        const data = new Uint8Array(await (form.get("file") as Blob).arrayBuffer());
        files.set(`${sbId}:${meta.path}`, data);
        return new Response(null, { status: 204 });
      }
      if (pathname === "/files/download") {
        const filePath = call.url.searchParams.get("path") ?? "";
        const data = files.get(`${sbId}:${filePath}`);
        if (!data) return Response.json({ message: "not found" }, { status: 404 });
        return new Response(Buffer.from(data));
      }
    }

    // ── Lifecycle API routes ──────────────────────────────────────────
    if (pathname === "/v1/sandboxes" && call.method === "POST") {
      const payload = (call.body as Record<string, unknown>) ?? {};
      const id = payload.templateId ? `fsb-${++nextSandboxNum}` : `sb-${++nextSandboxNum}`;
      const rec: MockSandboxRecord = {
        id,
        state: "Running",
        metadata: (payload.metadata as Record<string, string>) ?? {},
        createdAt: "2026-10-26T08:00:00.000Z",
        expiresAt: "2099-01-01T00:00:00.000Z",
        image: payload.image as { uri: string } | undefined,
        snapshotId: payload.snapshotId as string | undefined,
        templateId: payload.templateId as string | undefined,
        networkPolicy: payload.networkPolicy as MockSandboxRecord["networkPolicy"],
        credentialProxy: payload.credentialProxy as { enabled?: boolean } | undefined,
        vault: null,
      };
      sandboxes.set(id, rec);
      return Response.json({
        id: rec.id,
        status: { state: rec.state },
        createdAt: rec.createdAt,
        expiresAt: rec.expiresAt,
        image: rec.image ?? { uri: "node:22-slim" },
        entrypoint: ["tail", "-f", "/dev/null"],
        metadata: rec.metadata,
      }, { status: 202 });
    }

    if (pathname === "/v1/sandboxes" && call.method === "GET") {
      const page = Number(call.url.searchParams.get("page") ?? "1");
      const pageSize = Number(call.url.searchParams.get("pageSize") ?? "100");
      const all = [...sandboxes.values()].map((rec) => ({
        id: rec.id,
        status: { state: rec.state },
        createdAt: rec.createdAt,
        expiresAt: rec.expiresAt,
        image: rec.image ?? { uri: "node:22-slim" },
        entrypoint: ["tail", "-f", "/dev/null"],
        metadata: rec.metadata,
      }));
      const start = (page - 1) * pageSize;
      const items = all.slice(start, start + pageSize);
      return Response.json({
        items,
        pagination: {
          page,
          pageSize,
          totalItems: all.length,
          totalPages: Math.max(1, Math.ceil(all.length / pageSize)),
          hasNextPage: start + pageSize < all.length,
        },
      });
    }

    const endpointMatch = /^\/v1\/sandboxes\/([^/]+)\/endpoints\/(\d+)$/.exec(pathname);
    if (endpointMatch) {
      const [, sbId, port] = endpointMatch;
      const rec = sandboxes.get(sbId!);
      if (!rec) return Response.json({ message: "not found" }, { status: 404 });
      const prefix = port === "18080" ? "egress" : "exec";
      const headers: Record<string, string> = { "X-EXECD-ACCESS-TOKEN": "runtime-token" };
      const respHeaders = new Headers({ "content-type": "application/json" });
      if (rec.templateId) respHeaders.set("OPEN-SANDBOX-ORIGIN", "template");
      return new Response(
        JSON.stringify({ endpoint: `${prefix}-${sbId}.test:${port}`, headers }),
        { headers: respHeaders },
      );
    }

    const sandboxMatch = /^\/v1\/sandboxes\/([^/]+)(?:\/(.+))?$/.exec(pathname);
    if (sandboxMatch) {
      const [, sbId, action] = sandboxMatch;
      const rec = sandboxes.get(sbId!);
      if (!action) {
        if (call.method === "GET") {
          if (!rec) return Response.json({ message: "not found" }, { status: 404 });
          return Response.json({
            id: rec.id,
            status: { state: rec.state },
            createdAt: rec.createdAt,
            expiresAt: rec.expiresAt,
            image: rec.image ?? { uri: "node:22-slim" },
            entrypoint: ["tail", "-f", "/dev/null"],
            metadata: rec.metadata,
          });
        }
        if (call.method === "DELETE") {
          if (!rec) return Response.json({ message: "not found" }, { status: 404 });
          sandboxes.delete(sbId!);
          return new Response(null, { status: 204 });
        }
      }
      if (!rec) return Response.json({ message: "not found" }, { status: 404 });
      if (action === "pause" && call.method === "POST") {
        rec.state = "Paused";
        return new Response(null, { status: 204 });
      }
      if (action === "resume" && call.method === "POST") {
        rec.state = "Running";
        return new Response(null, { status: 204 });
      }
      if (action === "renew-expiration" && call.method === "POST") {
        return Response.json({ expiresAt: (call.body as { expiresAt?: string })?.expiresAt ?? rec.expiresAt });
      }
      if (action === "snapshots" && call.method === "POST") {
        const id = `snap-${++nextSnapshotNum}`;
        const snap: MockSnapshotRecord = {
          id,
          sandboxId: rec.id,
          name: (call.body as { name?: string })?.name,
          state: server.snapshotPollsBeforeReady > 0 ? "Creating" : "Ready",
          pollsRemaining: server.snapshotPollsBeforeReady,
        };
        snapshots.set(id, snap);
        return Response.json({
          id: snap.id,
          sandboxId: snap.sandboxId,
          name: snap.name,
          status: { state: snap.state },
          createdAt: "2026-10-26T08:00:00.000Z",
        }, { status: 202 });
      }
      // Template-backed control-plane networkpolicy/credential-vault routes
      if (action === "networkpolicy") {
        if (call.method === "GET") return Response.json({ policy: rec.networkPolicy ?? { defaultAction: "deny", egress: [] } });
        return new Response(null, { status: 204 });
      }
    }

    const snapshotMatch = /^\/v1\/snapshots\/([^/]+)$/.exec(pathname);
    if (snapshotMatch) {
      const snapId = snapshotMatch[1]!;
      const snap = snapshots.get(snapId);
      if (!snap) return Response.json({ message: "not found" }, { status: 404 });
      if (call.method === "GET") {
        if (snap.pollsRemaining && snap.pollsRemaining > 0) {
          snap.pollsRemaining -= 1;
          if (snap.pollsRemaining === 0) snap.state = "Ready";
        }
        return Response.json({
          id: snap.id,
          sandboxId: snap.sandboxId,
          name: snap.name,
          status: { state: snap.state },
          createdAt: "2026-10-26T08:00:00.000Z",
        });
      }
      if (call.method === "DELETE") {
        snapshots.delete(snapId);
        return new Response(null, { status: 204 });
      }
    }

    return Response.json({});
  }));

  return server;
}

function makePlan(overrides: Partial<SandboxPlan> = {}): SandboxPlan {
  return {
    from: { image: "node:22-slim" },
    egress: null,
    stores: [],
    outputs: { bindingId: `outputs:${scope.sessionId}`, mountPath: "/mnt/session/outputs" },
    idleMs: IDLE_MS,
    labels: { workspaceId: scope.workspaceId, sessionId: scope.sessionId },
    ...overrides,
  };
}

function makeAdapter(
  overrides: Partial<OpenSandboxV2AdapterOptions> = {},
  envOverrides: Record<string, string | undefined> = {},
) {
  const backend: OpenSandboxBackend = overrides.backend ?? "docker";
  const connection = optionsFromEnvironment({
    ...baseEnv,
    OPENSANDBOX_RUNTIME: backend,
    ...(backend === "fast" ? { OPENSANDBOX_TEMPLATE_ID: "tpl-node" } : {}),
    ...envOverrides,
  });
  return createOpenSandboxV2Adapter({
    connection,
    backend,
    deploymentId: "prod-us-east",
    leaseMs: LEASE_MS,
    ...overrides,
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("OpenSandbox v2 adapter: assembly, labels & backend contracts", () => {
  it("validates required backend, deploymentId, leaseMs, and incompatible backend combinations fail-closed", () => {
    const dockerConn = optionsFromEnvironment({ ...baseEnv, OPENSANDBOX_RUNTIME: "docker" });
    expect(() => createOpenSandboxV2Adapter({
      connection: dockerConn, backend: "vm" as never, deploymentId: "d1", leaseMs: LEASE_MS,
    })).toThrow(SandboxAssemblyError);
    expect(() => createOpenSandboxV2Adapter({
      connection: dockerConn, backend: "docker", deploymentId: "  ", leaseMs: LEASE_MS,
    })).toThrow(SandboxAssemblyError);
    expect(() => createOpenSandboxV2Adapter({
      connection: dockerConn, backend: "docker", deploymentId: "d1", leaseMs: 59_000,
    })).toThrow(SandboxAssemblyError);
    expect(() => createOpenSandboxV2Adapter({
      connection: dockerConn, backend: "docker", deploymentId: "d1", leaseMs: LEASE_MS, maxLifetimeMs: 0,
    })).toThrow(SandboxAssemblyError);
    expect(() => createOpenSandboxV2Adapter({
      connection: dockerConn, backend: "kubernetes", deploymentId: "d1", leaseMs: LEASE_MS,
    })).toThrow(/backend mismatch/i);
    expect(() => createOpenSandboxV2Adapter({
      connection: dockerConn, backend: "docker", deploymentId: "d1", leaseMs: LEASE_MS, egressMode: "native", networkEnforcement: false,
    })).toThrow(/requires networkEnforcement/i);
    expect(() => createOpenSandboxV2Adapter({
      connection: { ...optionsFromEnvironment({ ...baseEnv, OPENSANDBOX_RUNTIME: "kubernetes" }), suspendKind: "memory" },
      backend: "kubernetes",
      deploymentId: "d1",
      leaseMs: LEASE_MS,
    })).toThrow(/does not retain memory/i);
  });

  it("declares backend capabilities explicitly: environment snapshots on docker/kubernetes, omitted on fast", () => {
    const docker = makeAdapter({ backend: "docker" });
    const k8s = makeAdapter({ backend: "kubernetes" });
    const fast = makeAdapter({ backend: "fast" });
    const disabled = makeAdapter({ backend: "docker", environmentSnapshots: false });

    expect(docker.name).toBe("opensandbox");
    expect(docker.lifecycle.handle).toBe("changes");
    expect(docker.lifecycle.maxLifetimeMs).toBeNull();
    expect(docker.lifecycle.snapshotEnvironment).toBeTypeOf("function");
    expect(docker.lifecycle.deleteEnvironmentSnapshot).toBeTypeOf("function");
    expect(docker.native).toBeUndefined();

    expect(k8s.lifecycle.snapshotEnvironment).toBeTypeOf("function");
    expect(fast.lifecycle.snapshotEnvironment).toBeUndefined();
    expect(fast.lifecycle.deleteEnvironmentSnapshot).toBeUndefined();
    expect(disabled.lifecycle.snapshotEnvironment).toBeUndefined();
    expect(disabled.lifecycle.deleteEnvironmentSnapshot).toBeUndefined();
  });

  it("encodes and decodes OpenMA workspace/session labels losslessly within K8s 63-char limits", () => {
    for (const id of ["ws_alpha", "session_WaboXu65Gh283G4evtfj_", "-leading/slash-", "b64.literal"]) {
      const encoded = encodeMetadataLabel(id);
      expect(encoded.length).toBeLessThanOrEqual(63);
      expect(encoded).toMatch(/^[A-Za-z0-9](?:[A-Za-z0-9_.-]{0,61}[A-Za-z0-9])?$/u);
      expect(decodeMetadataLabel(encoded)).toBe(id);
    }
    expect(() => encodeMetadataLabel("")).toThrow();
    expect(() => encodeMetadataLabel(`bad/${"x".repeat(50)}`)).toThrow(/63-character/);
  });
});

describe("OpenSandbox v2 adapter: lifecycle, persistence, and ownership checks", () => {
  it("acquires, keeps alive, checkpoints to Ready, pauses without renewing, reattaches same handle, and restores snapshot to a changed handle", async () => {
    const server = mockOpenSandboxServer();
    server.snapshotPollsBeforeReady = 2;
    const adapter = makeAdapter({ backend: "docker" });
    const signal = new AbortController().signal;

    // 1. Acquire
    const acquired = await adapter.lifecycle.acquire({ scope, plan: makePlan(), signal });
    expect(acquired).not.toBe("gone");
    if (acquired === "gone") return;
    expect(acquired.handle).toEqual({
      provider: "opensandbox",
      runtimeId: "sb-1",
      metadata: {
        deploymentId: "prod-us-east",
        backend: "docker",
        workspaceId: scope.workspaceId,
        sessionId: scope.sessionId,
      },
    });
    // Sidecar active under default networkEnforcement -> forwarder relay uses 18081
    expect(await acquired.runtime.egressRelayPort()).toBe(18081);

    // Ownership labels stored on OpenSandbox server
    const createdRec = server.sandboxes.get("sb-1")!;
    expect(createdRec.metadata).toEqual({
      [OPENSANDBOX_MANAGED_LABEL]: "true",
      [OPENSANDBOX_DEPLOYMENT_LABEL]: deploymentLabel("prod-us-east"),
      [OPENSANDBOX_BACKEND_LABEL]: "docker",
      [OPENSANDBOX_WORKSPACE_LABEL]: encodeMetadataLabel(scope.workspaceId),
      [OPENSANDBOX_SESSION_LABEL]: encodeMetadataLabel(scope.sessionId),
    });
    // Unrestricted plan still explicitly denies cloud metadata
    expect(createdRec.networkPolicy).toEqual({
      defaultAction: "allow",
      egress: [
        { action: "deny", target: "169.254.169.254/32" },
        { action: "deny", target: "fd00:ec2::254/128" },
        { action: "deny", target: "100.100.100.200/32" },
        { action: "deny", target: "metadata.google.internal" },
      ],
    });

    // 2. keepAlive
    expect(await adapter.lifecycle.keepAlive({ runtime: acquired.runtime, handle: acquired.handle })).toBe("alive");
    expect(server.calls.some((c) => c.url.pathname === "/v1/sandboxes/sb-1/renew-expiration")).toBe(true);

    // 3. Checkpoint (polls until Ready)
    const snapRef = await adapter.lifecycle.checkpoint({
      scope, runtime: acquired.runtime, handle: acquired.handle, signal,
    });
    expect(snapRef).toEqual({
      provider: "opensandbox",
      ref: "snap-1",
      kind: "snapshot",
      metadata: {
        deploymentId: "prod-us-east",
        backend: "docker",
        workspaceId: scope.workspaceId,
        sessionId: scope.sessionId,
        sourceRuntimeId: "sb-1",
        snapshotState: "Ready",
      },
    });

    // 4. Pause (never renews expires_at — A.10)
    server.calls.length = 0;
    const pauseRef = await adapter.lifecycle.pause({
      scope, runtime: acquired.runtime, handle: acquired.handle, signal,
    });
    expect(pauseRef).toMatchObject({
      provider: "opensandbox",
      ref: "sb-1",
      kind: "self",
      metadata: { deploymentId: "prod-us-east", backend: "docker", retainsProcesses: true },
    });
    expect(server.calls.some((c) => c.url.pathname.endsWith("/renew-expiration"))).toBe(false);
    expect(createdRec.state).toBe("Paused");

    // 5. Same-handle attach wakes the paused sandbox in place
    const attached = await adapter.lifecycle.attach({ scope, handle: acquired.handle, signal });
    expect(attached).not.toBe("gone");
    if (attached === "gone") return;
    expect(attached.handle.runtimeId).toBe("sb-1");
    expect(createdRec.state).toBe("Running");

    // 6. Paused sandbox expires -> attach & self-resume return "gone"
    server.sandboxes.delete("sb-1");
    expect(await adapter.lifecycle.attach({ scope, handle: acquired.handle, signal })).toBe("gone");
    expect(await adapter.lifecycle.resume({ scope, ref: pauseRef, plan: makePlan(), signal })).toBe("gone");

    // 7. Restore from Ready snapshot produces a CHANGED handle
    const restored = await adapter.lifecycle.resume({ scope, ref: snapRef, plan: makePlan(), signal });
    expect(restored).not.toBe("gone");
    if (restored === "gone") return;
    expect(restored.handle.runtimeId).toBe("sb-2");
    expect(restored.handle.runtimeId).not.toBe(acquired.handle.runtimeId);
    expect(server.sandboxes.get("sb-2")?.snapshotId).toBe("snap-1");

    // 8. Discard snapshot & release sandbox are idempotent
    await adapter.lifecycle.discard({ scope, ref: pauseRef }); // self -> no-op
    expect(server.snapshots.has("snap-1")).toBe(true);
    await adapter.lifecycle.discard({ scope, ref: snapRef });
    await adapter.lifecycle.discard({ scope, ref: snapRef }); // 404 idempotent
    expect(server.snapshots.has("snap-1")).toBe(false);

    await adapter.lifecycle.release({ scope, handle: restored.handle });
    await adapter.lifecycle.release({ scope, handle: restored.handle }); // 404 idempotent
    expect(server.sandboxes.has("sb-2")).toBe(false);
  });

  it("enforces Fast template creation, refuses image overrides, renews before resume, and rejects environment snapshots", async () => {
    const server = mockOpenSandboxServer();
    const fast = makeAdapter({ backend: "fast" });
    const signal = new AbortController().signal;

    // Arbitrary container image refused on Fast
    await expect(fast.lifecycle.acquire({
      scope, plan: makePlan({ from: { image: "node:22-slim" } }), signal,
    })).rejects.toThrow(/OPENSANDBOX_TEMPLATE_ID only/);

    // Template ID succeeds
    const acquired = await fast.lifecycle.acquire({
      scope, plan: makePlan({ from: { image: "tpl-node" } }), signal,
    });
    expect(acquired).not.toBe("gone");
    if (acquired === "gone") return;
    expect(acquired.handle.runtimeId).toBe("fsb-1");
    expect(server.sandboxes.get("fsb-1")?.templateId).toBe("tpl-node");

    // Pause -> attach renews BEFORE resume on Fast
    await fast.lifecycle.pause({ scope, runtime: acquired.runtime, handle: acquired.handle, signal });
    server.calls.length = 0;
    const attached = await fast.lifecycle.attach({ scope, handle: acquired.handle, signal });
    expect(attached).not.toBe("gone");
    const renewAt = server.calls.findIndex((c) => c.url.pathname.endsWith("/renew-expiration"));
    const resumeAt = server.calls.findIndex((c) => c.url.pathname.endsWith("/resume"));
    expect(renewAt).toBeGreaterThanOrEqual(0);
    expect(resumeAt).toBeGreaterThan(renewAt);

    // Environment snapshots refused on Fast
    const envRef = encodeEnvironmentSnapshotRef({
      deploymentTag: deploymentLabel("prod-us-east"),
      backend: "fast",
      workspaceId: scope.workspaceId,
      snapshotId: "snap-1",
    });
    await expect(fast.lifecycle.acquire({
      scope, plan: makePlan({ from: { environmentSnapshot: { adapter: "opensandbox", ref: envRef } } }), signal,
    })).rejects.toThrow(/fast backend does not support environment snapshots/i);
  });

  it("enforces exact ownership/deployment/backend checks on attach, release, resume, discard, and list", async () => {
    const server = mockOpenSandboxServer();
    const adapter = makeAdapter({ backend: "docker", deploymentId: "deploy-a" });
    const otherDeploy = makeAdapter({ backend: "docker", deploymentId: "deploy-b" });
    const k8sAdapter = makeAdapter({ backend: "kubernetes", deploymentId: "deploy-a" });
    const signal = new AbortController().signal;

    const a = await adapter.lifecycle.acquire({ scope, plan: makePlan(), signal });
    const b = await otherDeploy.lifecycle.acquire({ scope, plan: makePlan(), signal });
    const k = await k8sAdapter.lifecycle.acquire({ scope, plan: makePlan(), signal });
    if (a === "gone" || b === "gone" || k === "gone") throw new Error("unexpected gone");

    // Wrong provider / deployment / backend / scope rejected on handle
    await expect(adapter.lifecycle.attach({ scope, handle: { ...a.handle, provider: "e2b" }, signal })).rejects.toThrow(/incompatible handle/i);
    await expect(adapter.lifecycle.attach({ scope, handle: b.handle, signal })).rejects.toThrow(/deploymentId/i);
    await expect(adapter.lifecycle.attach({ scope, handle: k.handle, signal })).rejects.toThrow(/backend/i);
    await expect(adapter.lifecycle.attach({
      scope: { ...scope, workspaceId: "ws_other" }, handle: a.handle, signal,
    })).rejects.toThrow(/ownership/i);

    // Forged handle metadata pointing at deploy-b's sandbox ID is caught via remote SandboxInfo metadata
    const forged: SandboxHandle = { ...a.handle, runtimeId: b.handle.runtimeId };
    await expect(adapter.lifecycle.attach({ scope, handle: forged, signal })).rejects.toThrow(/different deployment/i);
    await expect(adapter.lifecycle.release({ scope, handle: forged })).rejects.toThrow(/different deployment/i);
    expect(server.sandboxes.has(b.handle.runtimeId)).toBe(true); // deploy-b's sandbox untouched!

    // Unmanaged sandbox never listed or killed
    server.sandboxes.set("sb-foreign", {
      id: "sb-foreign", state: "Running", metadata: { foo: "bar" },
      createdAt: "2026-10-26T08:00:00.000Z", expiresAt: "2099-01-01T00:00:00.000Z", vault: null,
    });

    // list() returns ONLY deploy-a + docker sandboxes with decoded exact workspace/session IDs
    const listed = await adapter.lifecycle.list({ labels: {}, signal });
    expect(listed).toHaveLength(1);
    expect(listed[0]).toEqual({
      handle: a.handle,
      labels: { workspaceId: scope.workspaceId, sessionId: scope.sessionId },
      createdAt: "2026-10-26T08:00:00.000Z",
    });

    // Resume/discard reject mismatched refs
    const badRef: ResumeRef = {
      provider: "opensandbox", ref: "snap-1", kind: "snapshot",
      metadata: { deploymentId: "deploy-b", backend: "docker", workspaceId: scope.workspaceId, sessionId: scope.sessionId },
    };
    await expect(adapter.lifecycle.resume({ scope, ref: badRef, plan: makePlan(), signal })).rejects.toThrow(/deploymentId/i);
    await expect(adapter.lifecycle.discard({ scope, ref: badRef })).rejects.toThrow(/deploymentId/i);
  });

  it("enforces workspace-scoped environment snapshots and rejects cross-workspace/deployment/backend refs", async () => {
    const server = mockOpenSandboxServer();
    const adapter = makeAdapter({ backend: "docker", deploymentId: "deploy-a" });
    const signal = new AbortController().signal;

    const build = await adapter.lifecycle.acquire({ scope, plan: makePlan(), signal });
    if (build === "gone") throw new Error("unexpected gone");
    const envSnapshot = await adapter.lifecycle.snapshotEnvironment!({
      runtime: build.runtime, handle: build.handle, signal,
    });
    expect(envSnapshot.adapter).toBe("opensandbox");
    expect(decodeEnvironmentSnapshotRef(envSnapshot.ref)).toMatchObject({
      deploymentTag: deploymentLabel("deploy-a"),
      backend: "docker",
      workspaceId: scope.workspaceId,
      snapshotId: "snap-1",
    });

    // Same workspace boots from environment snapshot
    const hit = await adapter.lifecycle.acquire({
      scope, plan: makePlan({ from: { environmentSnapshot: envSnapshot } }), signal,
    });
    expect(hit).not.toBe("gone");

    // Different workspace is rejected fail-closed
    await expect(adapter.lifecycle.acquire({
      scope: { ...scope, workspaceId: "ws_other" },
      plan: makePlan({ from: { environmentSnapshot: envSnapshot }, labels: { workspaceId: "ws_other", sessionId: "s2" } }),
      signal,
    })).rejects.toThrow(/different workspace/i);

    // Different deployment is rejected on deleteEnvironmentSnapshot too
    const otherDeploy = makeAdapter({ backend: "docker", deploymentId: "deploy-b" });
    await expect(otherDeploy.lifecycle.deleteEnvironmentSnapshot!({ ref: envSnapshot })).rejects.toThrow(/different deployment/i);

    // Deleting snapshot makes subsequent env acquire return "gone"
    await adapter.lifecycle.deleteEnvironmentSnapshot!({ ref: envSnapshot });
    expect(server.snapshots.has("snap-1")).toBe(false);
    expect(await adapter.lifecycle.acquire({
      scope, plan: makePlan({ from: { environmentSnapshot: envSnapshot } }), signal,
    })).toBe("gone");
  });

  it("rejects non-Ready session snapshots cleanly and cleans up aborted allocations and snapshots", async () => {
    const server = mockOpenSandboxServer();
    const adapter = makeAdapter({ backend: "docker" });
    const signal = new AbortController().signal;
    const acquired = await adapter.lifecycle.acquire({ scope, plan: makePlan(), signal });
    if (acquired === "gone") throw new Error("unexpected gone");

    // Failed / Creating snapshots on session resume
    server.snapshots.set("snap-creating", { id: "snap-creating", sandboxId: "sb-1", state: "Creating" });
    server.snapshots.set("snap-failed", { id: "snap-failed", sandboxId: "sb-1", state: "Failed" });
    const baseRefMeta = {
      deploymentId: "prod-us-east", backend: "docker",
      workspaceId: scope.workspaceId, sessionId: scope.sessionId,
    };
    await expect(adapter.lifecycle.resume({
      scope, ref: { provider: "opensandbox", ref: "snap-creating", kind: "snapshot", metadata: baseRefMeta },
      plan: makePlan(), signal,
    })).rejects.toThrow(RetryableSandboxError);
    await expect(adapter.lifecycle.resume({
      scope, ref: { provider: "opensandbox", ref: "snap-failed", kind: "snapshot", metadata: baseRefMeta },
      plan: makePlan(), signal,
    })).rejects.toThrow(/not Ready \(state Failed\)/);

    // Aborting during snapshot polling deletes the unrecorded snapshot
    server.snapshotPollsBeforeReady = 10;
    const controller = new AbortController();
    const originalOverride = server.override;
    server.override = (call) => {
      if (call.method === "GET" && call.url.pathname.startsWith("/v1/snapshots/")) {
        controller.abort(new Error("fence lost"));
      }
      return originalOverride?.(call);
    };
    await expect(adapter.lifecycle.checkpoint({
      scope, runtime: acquired.runtime, handle: acquired.handle, signal: controller.signal,
    })).rejects.toThrow("fence lost");
    expect(server.snapshots.has("snap-1")).toBe(false);
  });

  it("distinguishes missing file (null) from gone sandbox (SandboxGoneError) and maps 429/503 to RetryableSandboxError without disclosing bodies", async () => {
    const server = mockOpenSandboxServer();
    const adapter = makeAdapter({ backend: "docker" });
    const signal = new AbortController().signal;
    const acquired = await adapter.lifecycle.acquire({ scope, plan: makePlan(), signal });
    if (acquired === "gone") throw new Error("unexpected gone");

    // Missing file on running sandbox -> null
    expect(await adapter.vendor.readFile(acquired.runtime, "/workspace/missing.txt")).toBeNull();
    // Write then read succeeds
    await adapter.vendor.writeFile(acquired.runtime, "/workspace/ok.bin", Uint8Array.of(1, 2, 3));
    expect(await adapter.vendor.readFile(acquired.runtime, "/workspace/ok.bin")).toEqual(Uint8Array.of(1, 2, 3));

    // Missing sandbox -> SandboxGoneError
    server.sandboxes.delete("sb-1");
    await expect(adapter.vendor.readFile(acquired.runtime, "/workspace/ok.bin")).rejects.toThrow(SandboxGoneError);
    expect(await adapter.lifecycle.keepAlive({ runtime: acquired.runtime, handle: acquired.handle })).toBe("gone");

    // 429 -> RetryableSandboxError without upstream secret body
    server.override = () => new Response("secret-upstream-token", { status: 429 });
    const err = await adapter.lifecycle.acquire({ scope, plan: makePlan(), signal }).catch((e) => e);
    expect(err).toBeInstanceOf(RetryableSandboxError);
    expect(err.message).toContain("HTTP 429");
    expect(err.message).not.toContain("secret-upstream-token");
  });
});

describe("OpenSandbox v2 adapter: network policy & selectable credential injection", () => {
  it("compiles firewall rules with metadata denies first, narrows by deleting stale rules first, and refuses runtime defaultAction flips", async () => {
    const server = mockOpenSandboxServer();
    const adapter = makeAdapter({ backend: "docker" });
    const signal = new AbortController().signal;

    const limitedPlan = makePlan({
      egress: {
        scope: { workspaceId: scope.workspaceId, sessionId: scope.sessionId, generation: 1 },
        networking: { type: "limited", hosts: ["api.github.com", "pypi.org"], packageSources: [], mcpHosts: [] },
        substitutions: [],
      },
    });
    const acquired = await adapter.lifecycle.acquire({ scope, plan: limitedPlan, signal });
    if (acquired === "gone") throw new Error("unexpected gone");

    // Narrow allowlist: remove pypi.org, keep api.github.com
    server.calls.length = 0;
    const narrowed = compileFirewall(
      {
        scope: { workspaceId: scope.workspaceId, sessionId: scope.sessionId, generation: 2 },
        networking: { type: "limited", hosts: ["api.github.com"], packageSources: [], mcpHosts: [] },
        substitutions: [],
      },
      { gateway: { hosts: [] }, channels: [] },
    );
    await applyOpenSandboxFirewall(acquired.runtime, narrowed);
    const deleteIdx = server.calls.findIndex((c) => c.url.pathname === "/policy" && c.method === "DELETE");
    const patchIdx = server.calls.findIndex((c) => c.url.pathname === "/policy" && c.method === "PATCH");
    expect(deleteIdx).toBeGreaterThanOrEqual(0);
    expect(patchIdx).toBeGreaterThan(deleteIdx);
    expect(server.calls[deleteIdx]!.body).toEqual(["pypi.org"]);

    // Flipping defaultAction (deny -> allow) fails closed
    const openRules = compileFirewall(null, { gateway: { hosts: [] }, channels: [] });
    await expect(applyOpenSandboxFirewall(acquired.runtime, openRules)).rejects.toThrow(/cannot change egress defaultAction/i);

    // OpenSandbox network policy translation keeps metadata denied even in open mode
    const openPolicy = openSandboxNetworkPolicy(openRules);
    expect(openPolicy.defaultAction).toBe("allow");
    expect(openPolicy.egress?.every((r) => r.action === "deny")).toBe(true);
    expect(openPolicy.egress?.map((r) => r.target)).toContain("169.254.169.254/32");
    expect(openPolicy.egress?.map((r) => r.target)).not.toContain("127.0.0.0/8");
  });

  it("uses OpenMA gateway substitution by default (native.egress omitted) and requires secrets in native mode", () => {
    const gatewayAdapter = makeAdapter({ backend: "docker" });
    expect(gatewayAdapter.native).toBeUndefined();

    const nativeAdapter = makeAdapter({ backend: "docker", egressMode: "native" });
    expect(nativeAdapter.native?.egress).toBeTypeOf("function");

    const depsWithoutSecrets: SandboxEgressDepsPort = {
      gateway: {
        endpoint: { url: "https://gw.openma.test" },
        issueToken: async () => "attempt-token",
        authenticate: async () => null,
        handle: async () => new Response(null, { status: 404 }),
      },
    };
    expect(() => createSandboxPorts(nativeAdapter, { storage: {} as never, egress: depsWithoutSecrets }))
      .toThrow(SandboxAssemblyError);
  });

  it("maps host-scoped header/body placeholders into OpenSandbox Credential Vault, rotates with 412 retry, swaps/removes bindings, and revokes before snapshot and teardown", async () => {
    const server = mockOpenSandboxServer();
    const nativeAdapter = makeAdapter({ backend: "docker", egressMode: "native" });
    const signal = new AbortController().signal;
    const secretStore = new Map<string, { value: string; expiresAt: number | null }>([
      ["cred-gh", { value: "ghp_synthetic_v1", expiresAt: null }],
      ["cred-alt", { value: "alt_synthetic_v1", expiresAt: null }],
    ]);
    const issuedTokens: unknown[] = [];

    const { ports } = createSandboxPorts(nativeAdapter, {
      storage: {} as never,
      egress: {
        gateway: {
          endpoint: { url: "https://gw.openma.test" },
          issueToken: async (input) => { issuedTokens.push(input.attempt); return "oma_sbx_bound"; },
          authenticate: async () => null,
          handle: async () => new Response(null, { status: 404 }),
        },
        secrets: {
          read: async (id) => {
            const found = secretStore.get(id);
            if (!found) throw new Error(`missing secret ${id}`);
            return found;
          },
        },
      },
    });

    const policyV1: EgressPolicy = {
      scope: { workspaceId: scope.workspaceId, sessionId: scope.sessionId, generation: 1 },
      networking: { type: "limited", hosts: ["api.github.com", "api.example.com"], packageSources: [], mcpHosts: [] },
      substitutions: [{
        credentialId: "cred-gh",
        envName: "GITHUB_TOKEN",
        placeholder: "oma_vault_gh_placeholder",
        hosts: ["api.github.com"],
        inject: { header: true, body: true },
      }],
    };

    const acquired = await ports.sandbox.acquire({ scope, plan: makePlan({ egress: policyV1 }), signal });
    if (acquired === "gone") throw new Error("unexpected gone");
    const rec = server.sandboxes.get("sb-1")!;
    expect(rec.credentialProxy).toEqual({ enabled: true });

    // 1. Attach provisions vault, binds attempt token, puts ONLY placeholder in sandbox env
    await ports.egress.attach({ runtime: acquired.runtime, scope, fence, policy: policyV1, signal });
    expect(issuedTokens).toHaveLength(1);
    expect(rec.vault?.revision).toBe(1);
    expect(rec.vault?.credentials).toHaveLength(1);
    expect(rec.vault?.credentials[0]!.value).toBe("ghp_synthetic_v1");
    expect(rec.vault?.bindings[0]).toMatchObject({
      match: { schemes: ["https"], hosts: ["api.github.com"] },
    });
    const postVault = server.calls.find((c) => c.url.pathname === "/credential-vault" && c.method === "POST")!;
    expect(postVault.body).toMatchObject({
      bindings: [{
        match: { schemes: ["https"], hosts: ["api.github.com"] },
        auth: {
          type: "passthrough",
          substitutions: [{ placeholder: "oma_vault_gh_placeholder", in: ["header", "body"] }],
        },
      }],
    });
    expect(acquired.runtime.commandEnv("gh api user")).toEqual({ GITHUB_TOKEN: "oma_vault_gh_placeholder" });
    expect(JSON.stringify(acquired.runtime.commandEnv("gh api user"))).not.toContain("ghp_synthetic_v1");

    // 2. Rotate secret value with 412 revision conflict retry
    secretStore.set("cred-gh", { value: "ghp_synthetic_v2", expiresAt: null });
    server.nextVaultPatchStatus = 412;
    await ports.egress.update({
      runtime: acquired.runtime, scope, fence, policy: policyV1, changedCredentialIds: ["cred-gh"],
    });
    expect(rec.vault?.credentials[0]!.value).toBe("ghp_synthetic_v2");
    expect(rec.vault?.revision).toBe(2);

    // 3. Swap to a different credential binding (adds new, deletes old, clears old env)
    const policyAlt: EgressPolicy = {
      ...policyV1,
      substitutions: [{
        credentialId: "cred-alt",
        envName: "ALT_TOKEN",
        placeholder: "oma_vault_alt_placeholder",
        hosts: ["api.example.com"],
        inject: { header: true, body: false },
      }],
    };
    await ports.egress.update({
      runtime: acquired.runtime, scope, fence, policy: policyAlt, changedCredentialIds: ["cred-gh", "cred-alt"],
    });
    expect(rec.vault?.credentials).toHaveLength(1);
    expect(rec.vault?.credentials[0]!.value).toBe("alt_synthetic_v1");
    expect(acquired.runtime.commandEnv("curl")).toEqual({ GITHUB_TOKEN: "", ALT_TOKEN: "oma_vault_alt_placeholder" });

    // 4. Live checkpoint revokes vault BEFORE creating snapshot and re-provisions after
    server.calls.length = 0;
    await ports.sandbox.checkpoint({ scope, runtime: acquired.runtime, handle: acquired.handle, signal });
    const vaultDeleteIdx = server.calls.findIndex((c) => c.url.pathname === "/credential-vault" && c.method === "DELETE");
    const snapCreateIdx = server.calls.findIndex((c) => c.url.pathname === "/v1/sandboxes/sb-1/snapshots" && c.method === "POST");
    const vaultRestoreIdx = server.calls.findIndex((c) => c.url.pathname === "/credential-vault" && c.method === "POST");
    expect(vaultDeleteIdx).toBeGreaterThanOrEqual(0);
    expect(snapCreateIdx).toBeGreaterThan(vaultDeleteIdx);
    expect(vaultRestoreIdx).toBeGreaterThan(snapCreateIdx);
    expect(rec.vault?.credentials[0]!.value).toBe("alt_synthetic_v1");

    // 5. Pause revokes vault permanently BEFORE pausing (no re-provision)
    server.calls.length = 0;
    await ports.sandbox.pause({ scope, runtime: acquired.runtime, handle: acquired.handle, signal });
    const pauseVaultDelete = server.calls.findIndex((c) => c.url.pathname === "/credential-vault" && c.method === "DELETE");
    const pauseCall = server.calls.findIndex((c) => c.url.pathname === "/v1/sandboxes/sb-1/pause" && c.method === "POST");
    expect(pauseVaultDelete).toBeGreaterThanOrEqual(0);
    expect(pauseCall).toBeGreaterThan(pauseVaultDelete);
    expect(rec.vault).toBeNull();
    expect(acquired.runtime.commandEnv("curl").ALT_TOKEN).toBe("");

    // 6. Revoke is idempotent when vault is already deleted (404)
    await ports.egress.revoke({ runtime: acquired.runtime, scope, fence, reason: "completed" });
  });

  it("rejects multiple substitutions, expiring credentials, unscoped/disallowed hosts, and empty surfaces fail-closed in native mode", async () => {
    const server = mockOpenSandboxServer();
    const nativeAdapter = makeAdapter({ backend: "docker", egressMode: "native" });
    const signal = new AbortController().signal;
    const readSpy = vi.fn(async (id: string) => (
      id === "expiring"
        ? { value: "short_lived_secret", expiresAt: Date.now() + 60_000 }
        : { value: "static_secret", expiresAt: null }
    ));

    const { ports } = createSandboxPorts(nativeAdapter, {
      storage: {} as never,
      egress: {
        gateway: {
          endpoint: { url: "https://gw.openma.test" },
          issueToken: async () => "oma_sbx_bound",
          authenticate: async () => null,
          handle: async () => new Response(null, { status: 404 }),
        },
        secrets: { read: readSpy },
      },
    });

    const limitedNetworking = { type: "limited" as const, hosts: ["api.github.com"], packageSources: [], mcpHosts: [] };
    const acquired = await ports.sandbox.acquire({
      scope,
      plan: makePlan({
        egress: {
          scope: { workspaceId: scope.workspaceId, sessionId: scope.sessionId, generation: 1 },
          networking: limitedNetworking,
          substitutions: [],
        },
      }),
      signal,
    });
    if (acquired === "gone") throw new Error("unexpected gone");
    const rec = server.sandboxes.get("sb-1")!;

    const basePolicy = (substitutions: EgressPolicy["substitutions"]): EgressPolicy => ({
      scope: { workspaceId: scope.workspaceId, sessionId: scope.sessionId, generation: 1 },
      networking: limitedNetworking,
      substitutions,
    });

    // Multiple substitutions rejected BEFORE reading secrets
    await expect(ports.egress.attach({
      runtime: acquired.runtime, scope, fence, signal,
      policy: basePolicy([
        { credentialId: "c1", envName: "A", placeholder: "p1", hosts: ["api.github.com"], inject: { header: true, body: false } },
        { credentialId: "c2", envName: "B", placeholder: "p2", hosts: ["api.github.com"], inject: { header: true, body: false } },
      ]),
    })).rejects.toThrow(/at most one substitution/i);
    expect(readSpy).not.toHaveBeenCalled();

    // Empty hosts rejected
    await expect(ports.egress.attach({
      runtime: acquired.runtime, scope, fence, signal,
      policy: basePolicy([{ credentialId: "c1", envName: "A", placeholder: "p1", hosts: [], inject: { header: true, body: false } }]),
    })).rejects.toThrow(/explicit host-scoped/i);

    // Host outside limited allowlist rejected
    await expect(ports.egress.attach({
      runtime: acquired.runtime, scope, fence, signal,
      policy: basePolicy([{ credentialId: "c1", envName: "A", placeholder: "p1", hosts: ["evil.example.com"], inject: { header: true, body: false } }]),
    })).rejects.toThrow(/outside the active network policy/i);

    // IP literal host rejected
    await expect(ports.egress.attach({
      runtime: acquired.runtime, scope, fence, signal,
      policy: basePolicy([{ credentialId: "c1", envName: "A", placeholder: "p1", hosts: ["169.254.169.254"], inject: { header: true, body: false } }]),
    })).rejects.toThrow(/IP literal/i);

    // Neither header nor body surface rejected
    await expect(ports.egress.attach({
      runtime: acquired.runtime, scope, fence, signal,
      policy: basePolicy([{ credentialId: "c1", envName: "A", placeholder: "p1", hosts: ["api.github.com"], inject: { header: false, body: false } }]),
    })).rejects.toThrow(/header and\/or body/i);

    // Expiring credential rejected BEFORE pushing to OpenSandbox vault
    await expect(ports.egress.attach({
      runtime: acquired.runtime, scope, fence, signal,
      policy: basePolicy([{ credentialId: "expiring", envName: "A", placeholder: "p1", hosts: ["api.github.com"], inject: { header: true, body: false } }]),
    })).rejects.toThrow(/expiring credentials/i);
    expect(rec.vault).toBeNull();
  });

  it("composes default gateway mode via createSandboxPorts with provider firewall, attempt token binding, and fenced sync storage", async () => {
    const server = mockOpenSandboxServer();
    const gatewayAdapter = makeAdapter({ backend: "kubernetes" });
    const signal = new AbortController().signal;
    const issuedTokens: unknown[] = [];
    const publishedOutputs: Array<Array<readonly [string, Uint8Array]>> = [];
    let fenceAuthorized = true;

    const { ports } = createSandboxPorts(gatewayAdapter, {
      storage: {
        memories: () => ({} as never),
        outputs: {
          read: async function* () {},
          publish: async ({ files }) => {
            const batch: Array<readonly [string, Uint8Array]> = [];
            for await (const entry of files) batch.push(entry);
            publishedOutputs.push(batch);
          },
        },
        authorize: async () => fenceAuthorized,
      },
      egress: {
        gateway: {
          endpoint: { url: "https://gw.openma.test" },
          issueToken: async (input) => { issuedTokens.push(input.attempt); return "oma_sbx_gateway"; },
          authenticate: async () => null,
          handle: async () => new Response(null, { status: 404 }),
        },
      },
    });

    const limitedPolicy: EgressPolicy = {
      scope: { workspaceId: scope.workspaceId, sessionId: scope.sessionId, generation: 1 },
      networking: { type: "limited", hosts: ["api.github.com"], packageSources: [], mcpHosts: [] },
      substitutions: [],
    };
    const acquired = await ports.sandbox.acquire({ scope, plan: makePlan({ egress: limitedPolicy }), signal });
    if (acquired === "gone") throw new Error("unexpected gone");
    const rec = server.sandboxes.get("sb-1")!;
    // Kubernetes never enables credentialProxy in gateway mode
    expect(rec.credentialProxy).toBeUndefined();
    expect(await acquired.runtime.egressRelayPort()).toBe(18081);

    // Pause on Kubernetes reports retainsProcesses: false and attach renews AFTER resume
    const pauseRef = await ports.sandbox.pause({ scope, runtime: acquired.runtime, handle: acquired.handle, signal });
    expect(pauseRef.metadata?.retainsProcesses).toBe(false);
    server.calls.length = 0;
    const reattached = await ports.sandbox.attach({ scope, handle: acquired.handle, signal });
    expect(reattached).not.toBe("gone");
    const resumeIdx = server.calls.findIndex((c) => c.url.pathname.endsWith("/resume"));
    const renewIdx = server.calls.findIndex((c) => c.url.pathname.endsWith("/renew-expiration"));
    expect(resumeIdx).toBeGreaterThanOrEqual(0);
    expect(renewIdx).toBeGreaterThan(resumeIdx);

    // Gateway egress attach binds attempt token and updates provider firewall
    await ports.egress.attach({ runtime: acquired.runtime, scope, fence, policy: limitedPolicy, signal });
    expect(issuedTokens).toHaveLength(1);
    expect(rec.vault).toBeNull();

    // Fenced storage sync publishes outputs when authorized and blocks when fence is lost
    server.commands = [{ type: "stdout", text: Buffer.from("./result.txt\0").toString("base64") }, completed];
    server.files.set("sb-1:/mnt/session/outputs/result.txt", new TextEncoder().encode("artifact-data"));
    await ports.storage.attach({
      runtime: acquired.runtime, scope, fence, stores: [],
      outputs: { bindingId: `outputs:${scope.sessionId}`, mountPath: "/mnt/session/outputs" },
      signal,
    });
    await ports.storage.sync({
      runtime: acquired.runtime, scope, fence, stores: [],
      outputs: { bindingId: `outputs:${scope.sessionId}`, mountPath: "/mnt/session/outputs" },
      reason: "turn_end",
      signal,
    });
    expect(publishedOutputs).toHaveLength(1);
    expect(publishedOutputs[0]![0]![0]).toBe("result.txt");
    expect(new TextDecoder().decode(publishedOutputs[0]![0]![1])).toBe("artifact-data");

    fenceAuthorized = false;
    await expect(ports.storage.sync({
      runtime: acquired.runtime, scope, fence, stores: [],
      outputs: { bindingId: `outputs:${scope.sessionId}`, mountPath: "/mnt/session/outputs" },
      reason: "turn_end",
      signal,
    })).rejects.toThrow(/fence/i);
  });

  it("paginates list across pages, passes stdin safely in vendor.exec, and suspends live duplex relays during v2 checkpoint (#566)", async () => {
    const server = mockOpenSandboxServer();
    const adapter = makeAdapter({ backend: "docker" });
    const signal = new AbortController().signal;

    const acquired = await adapter.lifecycle.acquire({ scope, plan: makePlan(), signal });
    if (acquired === "gone") throw new Error("unexpected gone");

    // 1. vendor.exec with stdin writes private 0600 file and runs command cleanly
    server.commands = [{ type: "stdout", text: "stdin-echo\n" }, completed];
    const execResult = await adapter.vendor.exec(acquired.runtime, "cat", { stdin: "hello-stdin", timeoutMs: 5_000 });
    expect(execResult).toEqual({ exitCode: 0, stdout: "stdin-echo", stderr: "" });
    const stdinUpload = server.calls.find((c) => c.url.pathname === "/files/upload");
    expect(stdinUpload).toBeDefined();
    const stdinMeta = JSON.parse(await ((stdinUpload!.body as FormData).get("metadata") as Blob).text()) as { path: string; mode: number };
    expect(stdinMeta.path).toMatch(/^\/tmp\/\.oma-stdin-[0-9a-f]+$/);
    expect(stdinMeta.mode).toBe(600);

    // 2. Active duplex relay suspend/resume handoff runs around v2 checkpoint
    const order: string[] = [];
    const resumeRelay = vi.fn(async () => { order.push("resume"); });
    const suspendRelay = vi.fn(async () => { order.push("suspend"); return resumeRelay; });
    const active = (acquired.runtime as unknown as {
      activeDuplexProcesses: Set<{ suspendForCheckpoint(): Promise<() => Promise<void>> }>;
    }).activeDuplexProcesses;
    active.add({ suspendForCheckpoint: suspendRelay });
    const prevOverride = server.override;
    server.override = (call) => {
      if (call.method === "POST" && call.url.pathname.endsWith("/snapshots")) order.push("snapshot");
      return prevOverride?.(call);
    };
    await adapter.lifecycle.checkpoint({ scope, runtime: acquired.runtime, handle: acquired.handle, signal });
    expect(order).toEqual(["suspend", "snapshot", "resume"]);

    // 3. Paginated list across multiple pages
    const page1 = {
      id: "sb-1", status: { state: "Running" }, createdAt: "2026-10-26T08:00:00.000Z",
      expiresAt: "2099-01-01T00:00:00.000Z", image: { uri: "node:22-slim" },
      entrypoint: ["tail", "-f", "/dev/null"],
      metadata: server.sandboxes.get("sb-1")!.metadata,
    };
    const page2 = {
      ...page1, id: "sb-page2",
      metadata: { ...page1.metadata, [OPENSANDBOX_SESSION_LABEL]: encodeMetadataLabel("session-page-2") },
    };
    const deleted = { ...page1, id: "sb-deleted", status: { state: "Deleted" } };
    server.override = (call) => {
      if (call.method === "GET" && call.url.pathname === "/v1/sandboxes") {
        const p = Number(call.url.searchParams.get("page") ?? "1");
        if (p === 1) {
          return Response.json({
            items: [page1, deleted],
            pagination: { page: 1, pageSize: 100, totalItems: 3, totalPages: 2, hasNextPage: true },
          });
        }
        return Response.json({
          items: [page2],
          pagination: { page: 2, pageSize: 100, totalItems: 3, totalPages: 2, hasNextPage: false },
        });
      }
      return undefined;
    };
    const listed = await adapter.lifecycle.list({ labels: {}, signal });
    expect(listed.map((i) => i.handle.runtimeId)).toEqual(["sb-1", "sb-page2"]);
    expect(listed.map((i) => i.labels.sessionId)).toEqual([scope.sessionId, "session-page-2"]);
  });
});
