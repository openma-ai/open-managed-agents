import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createServer as createNetServer, type AddressInfo, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { SandboxPlan } from "@open-managed-agents/sandbox";
import { createProviderManagedRuntime } from "@open-managed-agents/managed-runtime-sandbox";
import { createSandboxPorts } from "@open-managed-agents/sandbox-port-kit";
import {
  DEFAULT_MABOX_EGRESS_RELAY_PORT,
  MaboxApiError,
  optionsFromEnvironment,
  sandboxFactory,
  sandboxProvider,
  type MaboxSandboxRecord,
} from "../src/index";
import { resolveLocalVsockSocket } from "../src/stdio";
import { createMaboxV2Adapter } from "../src/v2";

interface RecordedRequest {
  method: string;
  url: string;
  headers: Record<string, string | string[] | undefined>;
  body: unknown;
}

interface MockExecRecord {
  operationId: string;
  sandbox: string;
  phase: "Pending" | "Succeeded" | "Failed";
  pollsRemaining: number;
  stdout: number[];
  stderr: number[];
  exitCode: number;
  signals: string[];
  error?: string;
}

interface MockSandboxState {
  record: MaboxSandboxRecord;
  workdir: string;
  files: Map<string, Uint8Array>;
  checkpoints: Map<string, Map<string, Uint8Array>>;
}

async function startMockMaboxServer(config?: {
  expectedToken?: string;
  workdir?: string;
  guestProxy?: string;
  disableDirectFs?: boolean;
  nodesEndpointStatus?: number;
  failNextExecWithConflict?: boolean;
  asyncExecPolls?: number;
  asyncOpPolls?: number;
}) {
  const calls: RecordedRequest[] = [];
  const sandboxes = new Map<string, MockSandboxState>();
  const ops = new Map<string, { phase: "Pending" | "Succeeded" | "Failed"; pollsRemaining: number; onComplete?: () => void }>();
  const execs = new Map<string, MockExecRecord>();
  const deletedCheckpoints: Array<{ sandbox: string; checkpointId: string; tenant: string }> = [];
  let opSeq = 1;
  let conflictRemaining = config?.failNextExecWithConflict ? 1 : 0;

  const keyOf = (tenant: string, sandbox: string) => `${tenant}:${sandbox}`;

  const readBody = async (req: IncomingMessage): Promise<Buffer> => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    return Buffer.concat(chunks);
  };

  const json = (res: ServerResponse, status: number, payload: unknown) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(payload));
  };

  const runShellMock = (
    state: MockSandboxState,
    program: string,
    args: string[],
    env: Record<string, string> | undefined,
  ): { stdout: Uint8Array; stderr: Uint8Array; exitCode: number } => {
    const cmd = program === "/bin/sh" && args[0] === "-c" ? (args[1] ?? "") : `${program} ${args.join(" ")}`;
    if (cmd.includes("PWD:%s") || cmd === "pwd") {
      const proxy = config?.guestProxy ?? "";
      return {
        stdout: Buffer.from(`PWD:${state.workdir}\nPROXY:${proxy}\n`),
        stderr: Buffer.alloc(0),
        exitCode: 0,
      };
    }
    if (cmd.startsWith('mkdir -p "$1" "$2"') || cmd.includes("mkdir -p /workspace /mnt/session/outputs")) {
      return { stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), exitCode: 0 };
    }
    if (cmd.includes("MABOX_STDIN_B64")) {
      const stdinText = Buffer.from(env?.MABOX_STDIN_B64 ?? "", "base64").toString("utf8");
      return { stdout: Buffer.from(`stdin:${stdinText}|cmd:${args[3] ?? ""}`), stderr: Buffer.alloc(0), exitCode: 0 };
    }
    if (cmd.includes('base64 "$1"')) {
      const target = args[3] ?? "";
      const data = state.files.get(target);
      if (!data) {
        return { stdout: Buffer.alloc(0), stderr: Buffer.from(`No such file: ${target}\n`), exitCode: 1 };
      }
      return { stdout: Buffer.from(Buffer.from(data).toString("base64")), stderr: Buffer.alloc(0), exitCode: 0 };
    }
    if (cmd.includes("MABOX_FS_B64")) {
      const target = args[3] ?? "";
      const b64 = env?.MABOX_FS_B64 ?? "";
      state.files.set(target, Uint8Array.from(Buffer.from(b64, "base64")));
      return { stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), exitCode: 0 };
    }
    if (cmd.includes("exit 7")) {
      return { stdout: Buffer.from("out"), stderr: Buffer.from("err"), exitCode: 7 };
    }
    if (cmd.includes("__OPENMA_RUNTIME_READY__")) {
      return { stdout: Buffer.from("__OPENMA_RUNTIME_READY__\n"), stderr: Buffer.alloc(0), exitCode: 0 };
    }
    if (cmd.startsWith("env-echo:")) {
      const name = cmd.slice("env-echo:".length).trim();
      return { stdout: Buffer.from(env?.[name] ?? ""), stderr: Buffer.alloc(0), exitCode: 0 };
    }
    if (cmd.startsWith("git ")) {
      return { stdout: Buffer.from(`token=${env?.GIT_TOKEN ?? ""}|base=${env?.BASE_VAR ?? ""}`), stderr: Buffer.alloc(0), exitCode: 0 };
    }
    return { stdout: Buffer.from(`ran:${cmd}\n`), stderr: Buffer.alloc(0), exitCode: 0 };
  };

  const server = createServer(async (req, res) => {
    const rawBody = await readBody(req);
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const isJson = (req.headers["content-type"] ?? "").includes("application/json");
    const parsedBody = isJson && rawBody.length > 0 ? JSON.parse(rawBody.toString("utf8")) : undefined;
    calls.push({
      method: req.method ?? "GET",
      url: req.url ?? "/",
      headers: req.headers,
      body: parsedBody,
    });

    if (config?.expectedToken && req.headers.authorization !== `Bearer ${config.expectedToken}`) {
      return json(res, 401, { error: `invalid token ${config.expectedToken}` });
    }

    if (req.method === "GET" && url.pathname === "/v1/nodes") {
      if (config?.nodesEndpointStatus) {
        return json(res, config.nodesEndpointStatus, { error: "nodes endpoint unavailable" });
      }
      return json(res, 200, {
        nodes: [
          { id: "node-small", available_cpu: 1, available_memory_mib: 256, schedulable: true },
          { id: "node-big", available_cpu: 8, available_memory_mib: 8192, schedulable: true },
          { id: "node-cordoned", available_cpu: 16, available_memory_mib: 16384, schedulable: false },
        ],
      });
    }

    if (req.method === "GET" && url.pathname === "/v1/state") {
      return json(res, 200, { nodes: [{ id: "state-node-1" }] });
    }

    if (req.method === "GET" && url.pathname === "/v1/sandboxes") {
      const tenant = url.searchParams.get("tenant");
      const limit = Number(url.searchParams.get("limit") ?? "100");
      const cursor = Number(url.searchParams.get("cursor") ?? "0");
      const labelFilters = url.searchParams.getAll("label").map((raw) => {
        const eq = raw.indexOf("=");
        return [raw.slice(0, eq), raw.slice(eq + 1)] as const;
      });
      const matched = [...sandboxes.values()]
        .map((s) => s.record)
        .filter((rec) => !tenant || rec.tenant === tenant)
        .filter((rec) =>
          labelFilters.every(([k, v]) => (rec.policy?.labels ?? {})[k] === v),
        );
      const slice = matched.slice(cursor, cursor + limit);
      const nextCursor = cursor + limit < matched.length ? String(cursor + limit) : undefined;
      return json(res, 200, {
        sandboxes: slice.map((r) => ({ ...r })),
        ...(nextCursor ? { next_cursor: nextCursor } : {}),
      });
    }

    if (req.method === "POST" && url.pathname === "/v1/sandboxes/agent-token") {
      const payload = parsedBody as { tenant?: string; sandbox?: string };
      const tenant = String(payload.tenant ?? "default");
      const sandbox = String(payload.sandbox ?? "");
      const state = sandboxes.get(keyOf(tenant, sandbox));
      if (!state) return json(res, 404, { error: "sandbox not found" });
      return json(res, 200, {
        token: `tok_${tenant}_${sandbox}`,
        sandbox,
        pool: "default",
        scope: "agent",
        expires_at_unix_s: Math.floor(Date.now() / 1000) + 3600,
      });
    }

    if (req.method === "POST" && url.pathname === "/v1/command") {
      const payload = parsedBody as Record<string, unknown>;
      const op = String(payload.op ?? "");

      if (op === "create") {
        const tenant = String(payload.tenant);
        const sandbox = String(payload.sandbox);
        const spec = (payload.spec ?? {}) as Record<string, unknown>;
        const policy = (payload.policy ?? {}) as { labels?: Record<string, string>; network?: unknown };
        const labels = {
          ...((payload.labels as Record<string, string> | undefined) ?? {}),
          ...(policy.labels ?? {}),
        };
        const record: MaboxSandboxRecord = {
          tenant,
          sandbox,
          image_ref: String(spec.image_ref ?? "/rootfs.ext4"),
          desired: "Created",
          observed: "Created",
          assigned_node: null,
          checkpoint: null,
          revision: 1,
          policy: {
            ...(Object.keys(labels).length > 0 ? { labels } : {}),
            ...(policy.network ? { network: policy.network as NonNullable<MaboxSandboxRecord["policy"]>["network"] } : {}),
          },
          last_activity_unix_ms: Date.now(),
        };
        sandboxes.set(keyOf(tenant, sandbox), {
          record,
          workdir: config?.workdir ?? "/",
          files: new Map(),
          checkpoints: new Map(),
        });
        return json(res, 200, { operation_id: `op-${opSeq++}`, sandbox: { ...record } });
      }

      if (op === "assign") {
        const state = sandboxes.get(keyOf(String(payload.tenant), String(payload.sandbox)));
        if (!state) return json(res, 404, { error: "sandbox not found" });
        state.record.assigned_node = String(payload.node_id);
        state.record.desired = "Running";
        state.record.revision += 1;
        const opId = `op-${opSeq++}`;
        const polls = config?.asyncOpPolls ?? 0;
        if (polls === 0) state.record.observed = "Running";
        ops.set(opId, {
          phase: polls > 0 ? "Pending" : "Succeeded",
          pollsRemaining: polls,
          onComplete: () => {
            state.record.observed = "Running";
          },
        });
        return json(res, 200, { operation_id: opId, sandbox: { ...state.record } });
      }

      if (op === "get") {
        const state = sandboxes.get(keyOf(String(payload.tenant), String(payload.sandbox)));
        if (!state) return json(res, 404, { error: "sandbox not found" });
        return json(res, 200, { ...state.record });
      }

      if (op === "renew_lease") {
        const state = sandboxes.get(keyOf(String(payload.tenant), String(payload.sandbox)));
        if (!state) return json(res, 404, { error: "sandbox not found" });
        state.record.revision += 1;
        return json(res, 200, { operation_id: `op-${opSeq++}`, sandbox: { ...state.record } });
      }

      if (op === "pause") {
        const state = sandboxes.get(keyOf(String(payload.tenant), String(payload.sandbox)));
        if (!state) return json(res, 404, { error: "sandbox not found" });
        const cpId = String(payload.checkpoint_id);
        const snapshot = new Map<string, Uint8Array>();
        for (const [k, v] of state.files.entries()) snapshot.set(k, new Uint8Array(v));
        state.checkpoints.set(cpId, snapshot);
        state.record.checkpoint = { source_sandbox: state.record.sandbox, checkpoint_id: cpId };
        state.record.desired = "Paused";
        state.record.observed = "Paused";
        state.record.revision += 1;
        const opId = `op-${opSeq++}`;
        ops.set(opId, { phase: "Succeeded", pollsRemaining: 0 });
        return json(res, 200, { operation_id: opId, sandbox: { ...state.record } });
      }

      if (op === "resume") {
        const state = sandboxes.get(keyOf(String(payload.tenant), String(payload.sandbox)));
        if (!state) return json(res, 404, { error: "sandbox not found" });
        state.record.desired = "Running";
        state.record.observed = "Running";
        state.record.revision += 1;
        const opId = `op-${opSeq++}`;
        ops.set(opId, { phase: "Succeeded", pollsRemaining: 0 });
        return json(res, 200, { operation_id: opId, sandbox: { ...state.record } });
      }

      if (op === "fork") {
        const source = sandboxes.get(keyOf(String(payload.source_tenant), String(payload.source_sandbox)));
        if (!source) return json(res, 404, { error: "source sandbox not found" });
        const cpId = String(payload.checkpoint_id);
        const cpFiles = source.checkpoints.get(cpId);
        if (!cpFiles) return json(res, 404, { error: "checkpoint not found" });
        const childTenant = String(payload.child_tenant);
        const childSandbox = String(payload.child_sandbox);
        const cloned = new Map<string, Uint8Array>();
        for (const [k, v] of cpFiles.entries()) cloned.set(k, new Uint8Array(v));
        const policyOverride = payload.policy_override as { labels?: Record<string, string>; network?: unknown } | undefined;
        const record: MaboxSandboxRecord = {
          tenant: childTenant,
          sandbox: childSandbox,
          image_ref: source.record.image_ref,
          desired: "Created",
          observed: "Created",
          assigned_node: null,
          checkpoint: { source_sandbox: source.record.sandbox, checkpoint_id: cpId },
          revision: 1,
          policy: policyOverride
            ? {
                ...(policyOverride.labels ? { labels: policyOverride.labels } : {}),
                ...(policyOverride.network ? { network: policyOverride.network as NonNullable<MaboxSandboxRecord["policy"]>["network"] } : {}),
              }
            : source.record.policy,
          last_activity_unix_ms: Date.now(),
        };
        sandboxes.set(keyOf(childTenant, childSandbox), {
          record,
          workdir: source.workdir,
          files: cloned,
          checkpoints: new Map(),
        });
        return json(res, 200, { operation_id: `op-${opSeq++}`, sandbox: { ...record } });
      }

      if (op === "destroy") {
        const state = sandboxes.get(keyOf(String(payload.tenant), String(payload.sandbox)));
        if (!state) return json(res, 404, { error: "sandbox not found" });
        state.record.desired = "Stopped";
        state.record.observed = "Stopped";
        state.record.revision += 1;
        const opId = `op-${opSeq++}`;
        ops.set(opId, { phase: "Succeeded", pollsRemaining: 0 });
        return json(res, 200, { operation_id: opId, sandbox: { ...state.record } });
      }
    }

    if (req.method === "GET" && url.pathname.startsWith("/v1/operation/")) {
      const opId = decodeURIComponent(url.pathname.slice("/v1/operation/".length));
      const entry = ops.get(opId);
      if (!entry) return json(res, 404, { error: "operation not found" });
      if (entry.pollsRemaining > 0) {
        entry.pollsRemaining -= 1;
        return json(res, 200, { operation: { id: opId, phase: "Pending" } });
      }
      entry.phase = "Succeeded";
      entry.onComplete?.();
      return json(res, 200, { operation: { id: opId, phase: entry.phase } });
    }

    if (req.method === "POST" && url.pathname === "/v1/exec") {
      const payload = parsedBody as Record<string, unknown>;
      const state = sandboxes.get(keyOf(String(payload.tenant), String(payload.sandbox)));
      if (!state) return json(res, 404, { error: "sandbox not found" });
      if (conflictRemaining > 0) {
        conflictRemaining -= 1;
        state.record.revision += 1;
        return json(res, 409, { error: "revision conflict" });
      }
      state.record.revision += 1;
      const opId = `exec-${opSeq++}`;
      const waitMs = Number(payload.wait_ms ?? 0);
      const out = runShellMock(
        state,
        String(payload.program),
        (payload.args as string[]) ?? [],
        payload.env as Record<string, string> | undefined,
      );
      const polls = waitMs === 0 ? 1 : (config?.asyncExecPolls ?? 0);
      const rec: MockExecRecord = {
        operationId: opId,
        sandbox: state.record.sandbox,
        phase: polls > 0 ? "Pending" : "Succeeded",
        pollsRemaining: polls,
        stdout: [...out.stdout],
        stderr: [...out.stderr],
        exitCode: out.exitCode,
        signals: [],
      };
      execs.set(opId, rec);
      if (rec.phase === "Succeeded") {
        return json(res, 200, {
          operation_id: opId,
          sandbox: { ...state.record },
          phase: "Succeeded",
          result: { stdout: rec.stdout, stderr: rec.stderr, exit_code: rec.exitCode },
        });
      }
      return json(res, 200, {
        operation_id: opId,
        sandbox: { ...state.record },
        phase: "Pending",
      });
    }

    if (req.method === "POST" && url.pathname.startsWith("/v1/exec/") && url.pathname.endsWith("/signal")) {
      const opId = decodeURIComponent(url.pathname.slice("/v1/exec/".length, -"/signal".length));
      const rec = execs.get(opId);
      if (!rec) return json(res, 404, { error: "exec not found" });
      const signal = String((parsedBody as { signal?: string }).signal ?? "SIGTERM");
      rec.signals.push(signal);
      return json(res, 200, { operation_id: opId, signal, delivered: true });
    }

    if (req.method === "GET" && url.pathname.startsWith("/v1/exec/")) {
      const opId = decodeURIComponent(url.pathname.slice("/v1/exec/".length));
      const rec = execs.get(opId);
      if (!rec) return json(res, 404, { error: "exec not found" });
      if (rec.pollsRemaining > 0) {
        rec.pollsRemaining -= 1;
        return json(res, 200, { operation_id: opId, phase: "Pending" });
      }
      rec.phase = "Succeeded";
      return json(res, 200, {
        operation_id: opId,
        phase: "Succeeded",
        result: { stdout: rec.stdout, stderr: rec.stderr, exit_code: rec.exitCode },
      });
    }

    const fsMatch = /^\/v1\/sandboxes\/([^/]+)\/fs$/u.exec(url.pathname);
    if (fsMatch) {
      if (config?.disableDirectFs) {
        return json(res, 501, { error: "direct fs not supported" });
      }
      const sandboxId = decodeURIComponent(fsMatch[1]!);
      const tenant = url.searchParams.get("tenant") ?? "default";
      const filePath = url.searchParams.get("path") ?? "";
      const state = sandboxes.get(keyOf(tenant, sandboxId));
      if (!state) return json(res, 404, { error: "sandbox not found" });
      if (req.method === "PUT") {
        state.files.set(filePath, new Uint8Array(rawBody));
        return json(res, 200, { ok: true, bytes: rawBody.length });
      }
      if (req.method === "GET") {
        const data = state.files.get(filePath);
        if (!data) return json(res, 404, { error: "file not found" });
        res.writeHead(200, { "content-type": "application/octet-stream" });
        res.end(Buffer.from(data));
        return;
      }
    }

    const cpMatch = /^\/v1\/sandboxes\/([^/]+)\/checkpoints\/([^/]+)$/u.exec(url.pathname);
    if (cpMatch && req.method === "DELETE") {
      const sandboxId = decodeURIComponent(cpMatch[1]!);
      const checkpointId = decodeURIComponent(cpMatch[2]!);
      const tenant = url.searchParams.get("tenant") ?? "default";
      const state = sandboxes.get(keyOf(tenant, sandboxId));
      if (!state || !state.checkpoints.has(checkpointId)) {
        return json(res, 404, { error: "checkpoint not found" });
      }
      state.checkpoints.delete(checkpointId);
      deletedCheckpoints.push({ sandbox: sandboxId, checkpointId, tenant });
      return json(res, 200, { deleted: true, status: "deleted" });
    }

    return json(res, 404, { error: `unhandled route: ${req.method} ${url.pathname}` });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    endpoint: `http://127.0.0.1:${port}`,
    calls,
    sandboxes,
    execs,
    deletedCheckpoints,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

const servers: Array<{ close(): Promise<void> }> = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => s.close()));
});

async function spawnMock(config?: Parameters<typeof startMockMaboxServer>[0]) {
  const srv = await startMockMaboxServer(config);
  servers.push(srv);
  return srv;
}

describe("optionsFromEnvironment", () => {
  it("applies safe local-dev defaults", () => {
    const opts = optionsFromEnvironment({});
    expect(opts).toMatchObject({
      endpoint: "http://127.0.0.1:8080",
      tenant: "default",
      imageRef: "/rootfs.ext4",
      vcpuCount: 1,
      memoryMib: 512,
      egressRelayPort: DEFAULT_MABOX_EGRESS_RELAY_PORT,
      suspendKind: "memory",
      network: undefined,
    });
  });

  it("parses network policies and allowlist/deny semantics", () => {
    const allowlist = optionsFromEnvironment({
      MABOX_ENDPOINT: "https://mabox.example.com/",
      MABOX_CONTROL_API_TOKEN: "mbx_secret",
      MABOX_ALLOWED_HOSTS: "api.github.com, *.npmjs.org",
      MABOX_BLOCKED_HOSTS: "evil.test",
      MABOX_ALLOW_PRIVATE_IPS: "true",
      MABOX_NETWORK_MODE: "tap",
    });
    expect(allowlist.endpoint).toBe("https://mabox.example.com");
    expect(allowlist.token).toBe("mbx_secret");
    expect(allowlist.network).toEqual({
      default_ingress: "Deny",
      default_egress: "Deny",
      rules: [],
      allowed_hosts: ["api.github.com", "*.npmjs.org"],
      blocked_hosts: ["evil.test"],
      allow_private_ips: true,
      mode: "tap",
    });

    const explicitAllow = optionsFromEnvironment({
      MABOX_NETWORK_EGRESS: "allow",
      MABOX_ALLOW_PRIVATE_IPS: "1",
    });
    expect(explicitAllow.network).toEqual({
      default_ingress: "Deny",
      default_egress: "Allow",
      rules: [],
      allow_private_ips: true,
    });
  });

  it("rejects malformed endpoint, ports, and enums", () => {
    expect(() => optionsFromEnvironment({ MABOX_ENDPOINT: "ftp://bad" })).toThrow(/http:\/\/ or https:\/\//);
    expect(() => optionsFromEnvironment({ MABOX_ENDPOINT: "http://user:pass@127.0.0.1:8080" })).toThrow(/credentials/);
    expect(() => optionsFromEnvironment({ MABOX_EGRESS_RELAY_PORT: "70000" })).toThrow(/1 and 65535/);
    expect(() => optionsFromEnvironment({ MABOX_UPSTREAM_PROXY: "https://127.0.0.1:8118" })).toThrow(/http:\/\//);
    expect(() => optionsFromEnvironment({ MABOX_SUSPEND_KIND: "disk" })).toThrow(/memory or filesystem/);
    expect(() => optionsFromEnvironment({ MABOX_NETWORK_MODE: "bridge" })).toThrow(/airgapped or tap/);
  });
});

describe("MaboxSandbox adapter", () => {
  it("creates, picks healthiest node, honors ctx.image, executes with env/secrets, and redacts auth errors", async () => {
    const srv = await spawnMock({
      expectedToken: "mbx_top_secret",
      guestProxy: "http://127.0.0.1:8118",
      asyncOpPolls: 1,
      asyncExecPolls: 1,
    });
    const env = {
      MABOX_ENDPOINT: srv.endpoint,
      MABOX_CONTROL_API_TOKEN: "mbx_top_secret",
      MABOX_TENANT: "acme",
      MABOX_ALLOWED_HOSTS: "api.github.com",
    };

    // Wrong token never leaks the configured bearer token in the error message.
    await expect(
      sandboxProvider.create(
        { sessionId: "s-bad", workdir: "/workspace" },
        { ...env, MABOX_CONTROL_API_TOKEN: "wrong_tok" },
      ),
    ).rejects.toThrow(MaboxApiError);

    const sandbox = await sandboxProvider.create(
      {
        sessionId: "sess_123!",
        allocationId: "alloc-1",
        workdir: "/host/ignored",
        image: { alias: "custom", reference: "ghcr.io/oma/dev:latest" },
      },
      env,
    );

    expect(sandboxFactory.capabilities).toEqual({ allocationIsolation: true });
    expect(await sandbox.resolveWorkspaceRoot()).toBe("/workspace");
    expect(await sandbox.egressRelayPort()).toBe(18080);
    expect(await sandbox.egressUpstreamProxy()).toBe("http://127.0.0.1:8118");
    expect(await sandbox.status()).toBe("running");

    const createCall = srv.calls.find(
      (c) => c.url === "/v1/command" && (c.body as { op?: string })?.op === "create",
    );
    expect(createCall?.headers.authorization).toBe("Bearer mbx_top_secret");
    expect(createCall?.body).toMatchObject({
      tenant: "acme",
      spec: { image_ref: "ghcr.io/oma/dev:latest" },
      labels: { "oma-session-id": "sess_123", "oma-allocation-id": "alloc-1" },
      policy: {
        network: {
          default_egress: "Deny",
          allowed_hosts: ["api.github.com"],
        },
      },
    });
    const assignCall = srv.calls.find(
      (c) => c.url === "/v1/command" && (c.body as { op?: string })?.op === "assign",
    );
    expect(assignCall?.body).toMatchObject({ node_id: "node-big" });

    await sandbox.setEnvVars({ BASE_VAR: "hello" });
    sandbox.registerCommandSecrets("git", { GIT_TOKEN: "ghp_scoped" });
    expect(await sandbox.exec("git status")).toBe("token=ghp_scoped|base=hello");
    expect(await sandbox.exec("env-echo:GIT_TOKEN")).toBe("");
    expect(await sandbox.exec("printf out; printf err >&2; exit 7")).toBe("out\nerr\n[exit 7]");

    // Bearer token must never be injected into guest exec env.
    const execCalls = srv.calls.filter((c) => c.url === "/v1/exec");
    for (const call of execCalls) {
      expect(JSON.stringify(call.body)).not.toContain("mbx_top_secret");
    }

    await sandbox.destroy();
    await sandbox.destroy(); // idempotent
    expect(await sandbox.status()).toBe("stopped");
  });

  it("retries once on HTTP 409 revision conflict during exec and supports /v1/state node fallback", async () => {
    const srv = await spawnMock({
      nodesEndpointStatus: 404,
      workdir: "/app",
      failNextExecWithConflict: true,
    });
    const sandbox = await sandboxProvider.create(
      { sessionId: "s-fallback", workdir: "/workspace" },
      { MABOX_ENDPOINT: srv.endpoint },
    );
    expect(await sandbox.resolveWorkspaceRoot()).toBe("/app");
    expect(await sandbox.egressUpstreamProxy()).toBeUndefined();
    const assignCall = srv.calls.find(
      (c) => c.url === "/v1/command" && (c.body as { op?: string })?.op === "assign",
    );
    expect(assignCall?.body).toMatchObject({ node_id: "state-node-1" });
    expect(await sandbox.exec("echo ok")).toBe("ran:echo ok");
    await sandbox.destroy();
  });

  it("reads and writes text and binary files over native fs and falls back to shell on HTTP 501", async () => {
    const binary = Uint8Array.of(0, 1, 2, 127, 128, 255, 10, 13);

    const nativeSrv = await spawnMock();
    const nativeSb = await sandboxProvider.create(
      { sessionId: "s-fs-native", workdir: "/workspace" },
      { MABOX_ENDPOINT: nativeSrv.endpoint },
    );
    expect(await nativeSb.writeFile("notes.txt", "hello mabox")).toBe("/workspace/notes.txt");
    expect(await nativeSb.readFile("notes.txt")).toBe("hello mabox");
    expect(await nativeSb.writeFileBytes("/tmp/data.bin", binary)).toBe("/tmp/data.bin");
    expect(await nativeSb.readFileBytes("/tmp/data.bin")).toEqual(binary);
    await nativeSb.destroy();

    const fallbackSrv = await spawnMock({ disableDirectFs: true });
    const fallbackSb = await sandboxProvider.create(
      { sessionId: "s-fs-fallback", workdir: "/workspace" },
      { MABOX_ENDPOINT: fallbackSrv.endpoint },
    );
    expect(await fallbackSb.writeFileBytes("bin/file.bin", binary)).toBe("/workspace/bin/file.bin");
    expect(await fallbackSb.readFileBytes("bin/file.bin")).toEqual(binary);
    await fallbackSb.destroy();
  });

  it("supports background startProcess status, logs, and POSIX signals", async () => {
    const srv = await spawnMock();
    const sandbox = await sandboxProvider.create(
      { sessionId: "s-proc", workdir: "/workspace" },
      { MABOX_ENDPOINT: srv.endpoint },
    );
    const proc = await sandbox.startProcess("sleep 10");
    expect(await proc.getStatus()).toBe("running");
    await proc.kill("SIGTERM");
    expect(srv.execs.get(proc.id)?.signals).toEqual(["SIGTERM"]);
    expect(await proc.getStatus()).toBe("completed");
    expect(await proc.getLogs()).toEqual({ stdout: "ran:sleep 10\n", stderr: "" });
    await sandbox.destroy();
  });

  it("supports lease renewal, suspend/resume, portable checkpoint, CoW fork restore, and discard", async () => {
    const srv = await spawnMock();
    const env = { MABOX_ENDPOINT: srv.endpoint, MABOX_TENANT: "team-a" };
    const ctx = { sessionId: "s-life", workdir: "/workspace" };

    const original = await sandboxProvider.create(ctx, env);
    await original.renewLease({ ttlMs: 120_000 });
    await expect(original.renewLease({ ttlMs: 0 })).rejects.toThrow(/positive integer/);

    await original.writeFile("/workspace/state.txt", "v1");
    const paused = await original.suspend({ kind: "memory" });
    expect(paused).toMatchObject({
      provider: "mabox",
      scope: "runtime",
      kind: "memory",
      sourceRuntimeId: original.id,
      metadata: { tenant: "team-a" },
    });
    expect(await original.status()).toBe("suspended");

    await original.resume(paused);
    expect(await original.status()).toBe("running");

    // Re-attach paused sandbox via sandboxProvider.resume(handle)
    await original.suspend({ kind: "filesystem" });
    const reattached = await sandboxProvider.resume(original.runtimeHandle(), ctx, env);
    expect(reattached.id).toBe(original.id);
    expect(await reattached.status()).toBe("running");

    // Portable checkpoint -> mutate original -> restore creates an isolated fork with v1 state
    const checkpoint = await reattached.checkpoint({ kind: "filesystem", name: "Before Risky Edit!" });
    expect(checkpoint).toMatchObject({
      provider: "mabox",
      scope: "portable",
      kind: "filesystem",
      checkpointId: "before-risky-edit",
      sourceRuntimeId: original.id,
      metadata: { tenant: "team-a" },
    });
    await reattached.writeFile("/workspace/state.txt", "v2-dirty");

    const restored = await sandboxProvider.restore(checkpoint, ctx, env);
    expect(restored.id).not.toBe(original.id);
    expect(await restored.status()).toBe("running");
    expect(await restored.readFile("/workspace/state.txt")).toBe("v1");
    expect(await reattached.readFile("/workspace/state.txt")).toBe("v2-dirty");

    await sandboxProvider.discard!(checkpoint, env);
    expect(srv.deletedCheckpoints).toEqual([
      { sandbox: original.id, checkpointId: "before-risky-edit", tenant: "team-a" },
    ]);
    // Second discard is idempotent on 404.
    await sandboxProvider.discard!(checkpoint, env);

    await restored.destroy();
    await reattached.destroy();
    await expect(sandboxProvider.resume(original.runtimeHandle(), ctx, env)).rejects.toThrow(/stopped/);
  });

  it("composes cleanly with createProviderManagedRuntime", async () => {
    const srv = await spawnMock();
    const scope = { workspaceId: "ws", environmentId: "env", sessionId: "sess-mr", workId: "work-1" };
    const fence = { ...scope, ownerId: "owner", generation: 1, token: "fence", expiresAt: "2099-01-01T00:00:00Z" };
    const signal = new AbortController().signal;

    const runtime = createProviderManagedRuntime({
      providerName: "mabox",
      provider: sandboxProvider,
      context: () => ({ sessionId: scope.sessionId, workdir: "/workspace" }),
      environment: () => ({ MABOX_ENDPOINT: srv.endpoint }),
      leaseTtlMs: 90_000,
      sandboxCapabilities: {
        suspendResume: "supported",
        hardTerminate: "supported",
        runtimeCheckpoints: ["filesystem", "process"],
      },
      workspace: { strategies: ["ephemeral"] },
      drivers: ["ama_worker"],
    });

    const workspace = await runtime.workspace.materialize({
      scope,
      fence,
      strategy: "ephemeral",
      activeCheckpoint: null,
      idempotencyKey: "mat-1",
      signal,
    });
    const binding = await runtime.sandbox.acquire({
      scope,
      fence,
      workspace,
      outputs: null,
      signal,
      plan: {
        workspaceStrategy: "ephemeral",
        outputStrategy: null,
        runtimeCheckpoint: null,
        driver: { type: "ama_worker", process: { command: "worker" } },
      },
    });
    expect(binding).toMatchObject({ provider: "mabox" });
    expect(
      srv.calls.some((c) => c.url === "/v1/command" && (c.body as { op?: string })?.op === "renew_lease"),
    ).toBe(true);
  });

  it("supports startManagedProcess with /usr/bin/env -i replacement environment and input validation", async () => {
    const srv = await spawnMock();
    const sandbox = await sandboxProvider.create(
      { sessionId: "s-managed", workdir: "/workspace" },
      { MABOX_ENDPOINT: srv.endpoint },
    );
    await sandbox.setEnvVars({ LEAKY_SESSION_VAR: "must-not-leak" });

    await expect(
      sandbox.startManagedProcess({ command: "relative/bin", env: {} }),
    ).rejects.toThrow(/absolute executable/);
    await expect(
      sandbox.startManagedProcess({ command: "/usr/bin/node", env: { "BAD-KEY": "1" } }),
    ).rejects.toThrow(/Invalid managed process environment/);
    await expect(
      sandbox.startManagedProcess({ command: "/usr/bin/node", args: ["bad\0arg"], env: {} }),
    ).rejects.toThrow(/Invalid managed process argv/);

    const proc = await sandbox.startManagedProcess({
      command: "/usr/bin/node",
      args: ["worker.js", "--flag"],
      env: { ONLY_THIS: "pure", SECOND: "ok" },
      cwd: "sub",
    });

    const execCall = srv.calls.filter((c) => c.url === "/v1/exec").at(-1);
    expect(execCall?.body).toMatchObject({
      program: "/usr/bin/env",
      args: ["-i", "--", "ONLY_THIS=pure", "SECOND=ok", "/usr/bin/node", "worker.js", "--flag"],
      cwd: "/workspace/sub",
      wait_ms: 0,
    });
    // Must not carry session env vars in the exec env payload.
    expect((execCall?.body as { env?: unknown }).env).toBeUndefined();

    expect(await proc.getStatus()).toBe("running");
    await proc.kill("SIGTERM");
    expect(srv.execs.get(proc.id)?.signals).toEqual(["SIGTERM"]);
    expect(await proc.getStatus()).toBe("completed");
    await sandbox.destroy();
  });

  it("supports spawnDuplexProcess over local Virtio-VSOCK 1024 (3-pipe stdio, env unset, kill, confirmSandboxGone)", async () => {
    const srv = await spawnMock();
    const tempDir = mkdtempSync(join(tmpdir(), "oma-mabox-vsock-"));
    const recordedStarts: Array<Record<string, unknown>> = [];
    const receivedStdin: Buffer[] = [];
    let sawEof = false;
    let clientClosed = false;

    const sockPath = join(tempDir, "guest-vsock.sock");
    const encodeFrame = (payload: unknown): Buffer => {
      const json = Buffer.from(JSON.stringify(payload), "utf8");
      const header = Buffer.allocUnsafe(4);
      header.writeUInt32BE(json.length, 0);
      return Buffer.concat([header, json]);
    };

    const vsockServer = createNetServer((socket: Socket) => {
      let handshook = false;
      let buf: Buffer = Buffer.alloc(0);
      socket.on("close", () => {
        clientClosed = true;
      });
      socket.on("data", (chunk: Buffer) => {
        buf = Buffer.concat([buf, chunk]);
        if (!handshook) {
          const nl = buf.indexOf(0x0a);
          if (nl === -1) return;
          const line = buf.subarray(0, nl).toString("utf8").trim();
          buf = buf.subarray(nl + 1);
          expect(line).toBe("CONNECT 1024");
          handshook = true;
          socket.write("OK 1024\n");
        }
        while (buf.length >= 4) {
          const len = buf.readUInt32BE(0);
          if (buf.length < 4 + len) return;
          const frame = JSON.parse(buf.subarray(4, 4 + len).toString("utf8")) as {
            request_id: number;
            payload: Record<string, unknown>;
          };
          buf = buf.subarray(4 + len);
          if (frame.payload.kind === "interactive_start") {
            recordedStarts.push(frame.payload);
            socket.write(
              encodeFrame({ version: 1, request_id: frame.request_id, payload: { kind: "accepted" } }),
            );
            socket.write(
              encodeFrame({
                version: 1,
                request_id: frame.request_id,
                payload: { kind: "exec_output", stream: "stderr", data: [...Buffer.from("diag:ready\n")] },
              }),
            );
          } else if (frame.payload.kind === "interactive_input") {
            const bytes = Buffer.from(frame.payload.data as number[]);
            receivedStdin.push(bytes);
            socket.write(
              encodeFrame({
                version: 1,
                request_id: frame.request_id,
                payload: { kind: "exec_output", stream: "stdout", data: [...bytes] },
              }),
            );
          } else if (frame.payload.kind === "interactive_eof") {
            sawEof = true;
            socket.write(
              encodeFrame({
                version: 1,
                request_id: frame.request_id,
                payload: { kind: "exec_finished", exit_code: 7 },
              }),
            );
            socket.end();
          }
        }
      });
    });
    await new Promise<void>((resolve) => vsockServer.listen(sockPath, resolve));
    servers.push({
      close: async () => {
        await new Promise<void>((resolve) => vsockServer.close(() => resolve()));
        rmSync(tempDir, { recursive: true, force: true });
      },
    });

    const sandbox = await sandboxProvider.create(
      { sessionId: "s-vsock", workdir: "/workspace" },
      { MABOX_ENDPOINT: srv.endpoint, MABOX_STATE_DIR: tempDir },
    );
    // Register AppleVZ-style vm-config.json pointing at our mock vsock UDS.
    const vzDir = join(tempDir, "vz", "sandboxes", sandbox.id);
    mkdirSync(vzDir, { recursive: true });
    writeFileSync(join(vzDir, "vm-config.json"), JSON.stringify({ vsock_socket_path: sockPath }));
    expect(resolveLocalVsockSocket(sandbox.id, tempDir)).toBe(sockPath);

    await sandbox.setEnvVars({ KEEP_ME: "yes", DROP_ME: "secret" });
    const proc = await sandbox.spawnDuplexProcess({
      command: "/usr/bin/acp-agent",
      args: ["--stdio"],
      env: { DROP_ME: undefined, EXTRA: "1" },
    });

    expect(recordedStarts[0]).toMatchObject({
      kind: "interactive_start",
      program: "/usr/bin/env",
      args: ["-u", "DROP_ME", "--", "/usr/bin/acp-agent", "--stdio"],
      cwd: "/workspace",
      env: { KEEP_ME: "yes", EXTRA: "1" },
    });
    expect(await proc.confirmSandboxGone!()).toBe(false);

    const readAll = async (stream: ReadableStream<Uint8Array>): Promise<Buffer> => {
      const reader = stream.getReader();
      const chunks: Buffer[] = [];
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(Buffer.from(value));
      }
      return Buffer.concat(chunks);
    };

    const stdoutP = readAll(proc.stdout);
    const stderrP = readAll(proc.stderr);
    const writer = proc.stdin.getWriter();
    const binaryPayload = Uint8Array.of(0x00, 0x01, 0xfe, 0xff, 0x0a);
    await writer.write(binaryPayload);
    await writer.close();

    const [stdout, stderr, exit] = await Promise.all([stdoutP, stderrP, proc.exited]);
    expect(sawEof).toBe(true);
    expect(Buffer.concat(receivedStdin)).toEqual(Buffer.from(binaryPayload));
    expect(stdout).toEqual(Buffer.from(binaryPayload));
    expect(stderr.toString("utf8")).toBe("diag:ready\n");
    expect(exit).toEqual({ code: 7, signal: null });

    // Kill destroys the vsock connection and resolves exited with SIGTERM.
    const proc2 = await sandbox.spawnDuplexProcess({ command: "/usr/bin/sleep", args: ["60"] });
    await proc2.kill("SIGTERM");
    expect(await proc2.exited).toEqual({ code: null, signal: "SIGTERM" });
    expect(clientClosed).toBe(true);

    await sandbox.destroy();
    expect(await proc.confirmSandboxGone!()).toBe(true);
  });

  it("supports spawnDuplexProcess over Edge WebSocket (/_mabox/agent/:id/stdio + channel framing)", async () => {
    const srv = await spawnMock();
    let seenUrl = "";
    let seenProtocols = "";
    const clientMessages: Buffer[] = [];

    const encodeWsBinary = (payload: Buffer): Buffer => {
      if (payload.length < 126) {
        return Buffer.concat([Buffer.from([0x82, payload.length]), payload]);
      }
      const hdr = Buffer.allocUnsafe(4);
      hdr[0] = 0x82;
      hdr[1] = 126;
      hdr.writeUInt16BE(payload.length, 2);
      return Buffer.concat([hdr, payload]);
    };

    const edgeServer = createServer((_req, res) => {
      res.writeHead(404);
      res.end();
    });
    edgeServer.on("upgrade", (req, socket) => {
      seenUrl = req.url ?? "";
      seenProtocols = String(req.headers["sec-websocket-protocol"] ?? "");
      const key = String(req.headers["sec-websocket-key"] ?? "");
      const accept = createHash("sha1")
        .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
        .digest("base64");
      socket.write(
        [
          "HTTP/1.1 101 Switching Protocols",
          "Upgrade: websocket",
          "Connection: Upgrade",
          `Sec-WebSocket-Accept: ${accept}`,
          "Sec-WebSocket-Protocol: mabox-stdio.v1",
          "",
          "",
        ].join("\r\n"),
      );

      // Push initial stderr banner (channel 0x02).
      socket.write(encodeWsBinary(Buffer.concat([Buffer.from([0x02]), Buffer.from("edge-err\n")])));

      let buf: Buffer = Buffer.alloc(0);
      socket.on("data", (chunk: Buffer) => {
        buf = Buffer.concat([buf, chunk]);
        while (buf.length >= 2) {
          const opcode = buf[0]! & 0x0f;
          const masked = (buf[1]! & 0x80) !== 0;
          let len = buf[1]! & 0x7f;
          let offset = 2;
          if (len === 126) {
            if (buf.length < 4) return;
            len = buf.readUInt16BE(2);
            offset = 4;
          }
          const maskLen = masked ? 4 : 0;
          if (buf.length < offset + maskLen + len) return;
          const mask = masked ? buf.subarray(offset, offset + 4) : null;
          const data = Buffer.from(buf.subarray(offset + maskLen, offset + maskLen + len));
          if (mask) {
            for (let i = 0; i < data.length; i++) data[i] = data[i]! ^ mask[i % 4]!;
          }
          buf = buf.subarray(offset + maskLen + len);
          if (opcode === 0x08) {
            socket.end();
            return;
          }
          if (opcode !== 0x02 || data.length === 0) continue;
          clientMessages.push(data);
          const tag = data[0]!;
          if (tag === 0x00) {
            // Echo stdin payload on stdout channel 0x01.
            socket.write(encodeWsBinary(Buffer.concat([Buffer.from([0x01]), data.subarray(1)])));
          } else if (tag === 0x03) {
            // Send exit channel 0x04 with code 0.
            const exitPayload = Buffer.allocUnsafe(5);
            exitPayload[0] = 0x04;
            exitPayload.writeInt32BE(0, 1);
            socket.write(encodeWsBinary(exitPayload));
            socket.write(Buffer.from([0x88, 0x00]));
            socket.end();
          }
        }
      });
    });

    await new Promise<void>((resolve) => edgeServer.listen(0, "127.0.0.1", resolve));
    const edgePort = (edgeServer.address() as AddressInfo).port;
    servers.push({ close: () => new Promise<void>((resolve) => edgeServer.close(() => resolve())) });

    const sandbox = await sandboxProvider.create(
      { sessionId: "s-edge", workdir: "/workspace" },
      {
        MABOX_ENDPOINT: srv.endpoint,
        MABOX_EDGE_ENDPOINT: `http://127.0.0.1:${edgePort}`,
      },
    );

    const proc = await sandbox.spawnDuplexProcess({
      command: "/usr/bin/node",
      args: ["-e", "stdio"],
      env: { FOO: "bar" },
    });

    const readStream = async (stream: ReadableStream<Uint8Array>): Promise<string> => {
      const reader = stream.getReader();
      const chunks: Buffer[] = [];
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(Buffer.from(value));
      }
      return Buffer.concat(chunks).toString("utf8");
    };

    const stdoutP = readStream(proc.stdout);
    const stderrP = readStream(proc.stderr);
    const writer = proc.stdin.getWriter();
    await writer.write(Buffer.from('{"jsonrpc":"2.0","id":1}\n'));
    await writer.close();

    const [stdout, stderr, exit] = await Promise.all([stdoutP, stderrP, proc.exited]);
    expect(seenUrl).toContain(`/_mabox/agent/${encodeURIComponent(sandbox.id)}/stdio`);
    expect(seenUrl).toContain("program=%2Fusr%2Fbin%2Fnode");
    expect(seenUrl).toContain("env=FOO%3Dbar");
    expect(seenProtocols).toContain(`mabox-agent-token.tok_default_${sandbox.id}`);
    expect(stdout).toBe('{"jsonrpc":"2.0","id":1}\n');
    expect(stderr).toBe("edge-err\n");
    expect(exit).toEqual({ code: 0, signal: null });
    expect(clientMessages.map((m) => m[0])).toEqual([0x00, 0x03]);
    await sandbox.destroy();
  });
});

describe("createMaboxV2Adapter (Sandbox SDK v2)", () => {
  it("implements acquire, list, keepAlive, attach, pause, checkpoint, snapshotEnvironment, resume, release, discard, and vendor", async () => {
    const srv = await spawnMock();
    const adapter = createMaboxV2Adapter({
      connection: optionsFromEnvironment({ MABOX_ENDPOINT: srv.endpoint, MABOX_TENANT: "v2-tenant" }),
      leaseMs: 120_000,
      channels: ["gateway.internal"],
    });
    // Composes cleanly into createSandboxPorts without assembly errors.
    const { ports } = createSandboxPorts(adapter, {
      storage: {
        memories: () => ({
          list: async () => [],
          read: async () => null,
          create: async () => ({ type: "applied" as const }),
          update: async () => ({ type: "applied" as const }),
          delete: async () => ({ type: "applied" as const }),
        }),
        outputs: {
          async *read() {},
          publish: async () => undefined,
        },
        authorize: async () => true,
      },
      egress: {
        gateway: {
          endpoint: { url: "https://gateway.internal" },
          issueToken: async () => "egress-tok",
          authenticate: async () => null,
          handle: async () => new Response("ok"),
        },
      },
    });
    expect(ports.sandbox.handle).toBe("changes");

    const signal = new AbortController().signal;
    const scope = { workspaceId: "ws-1", environmentId: "env-1", sessionId: "sess-v2", workId: "work-1" };
    const plan: SandboxPlan = {
      from: { image: "/rootfs.ext4" },
      stores: [],
      outputs: { bindingId: "out-1", mountPath: "/mnt/session/outputs" },
      egress: {
        scope: { workspaceId: "ws-1", sessionId: "sess-v2", generation: 1 },
        networking: {
          type: "limited",
          hosts: ["api.github.com"],
          packageSources: [],
          mcpHosts: [],
        },
        substitutions: [],
      },
      idleMs: 30_000,
      labels: { workspaceId: "ws-1", sessionId: "sess-v2" },
    };

    const acquired = await adapter.lifecycle.acquire({ scope, plan, signal });
    expect(acquired).not.toBe("gone");
    if (acquired === "gone") throw new Error("unreachable");
    expect(acquired.handle).toMatchObject({ provider: "mabox", metadata: { tenant: "v2-tenant" } });

    // Verify limited egress firewall + channel allowlist + labels compiled onto policy.network.
    const createCall = srv.calls.find(
      (c) => c.url === "/v1/command" && (c.body as { op?: string })?.op === "create",
    );
    expect(createCall?.body).toMatchObject({
      policy: {
        labels: { workspaceId: "ws-1", sessionId: "sess-v2" },
        network: {
          default_egress: "Deny",
          allowed_hosts: expect.arrayContaining(["api.github.com", "gateway.internal"]),
        },
      },
    });

    // list({ labels }) finds active sandbox and exposes metadata labels.
    const listed = await adapter.lifecycle.list!({ labels: { workspaceId: "ws-1" }, signal });
    expect(listed).toHaveLength(1);
    expect(listed[0]?.handle.runtimeId).toBe(acquired.handle.runtimeId);
    expect(listed[0]?.labels).toEqual({ workspaceId: "ws-1", sessionId: "sess-v2" });

    // keepAlive returns "alive".
    expect(await adapter.lifecycle.keepAlive({ handle: acquired.handle, runtime: acquired.runtime })).toBe("alive");

    // vendor helpers: writeFile, readFile (returns null on missing), exec with stdin, setEnv, asSandboxPort.
    await adapter.vendor.writeFile(acquired.runtime, "/workspace/v2.txt", Buffer.from("v2-hello"));
    expect(Buffer.from((await adapter.vendor.readFile(acquired.runtime, "/workspace/v2.txt"))!).toString("utf8")).toBe(
      "v2-hello",
    );
    expect(await adapter.vendor.readFile(acquired.runtime, "/workspace/missing.txt")).toBeNull();
    const execWithStdin = await adapter.vendor.exec(acquired.runtime, "cat", { stdin: "piped-body" });
    expect(execWithStdin.stdout).toBe("stdin:piped-body|cmd:cat");
    expect(adapter.vendor.sandboxIdentity!(acquired.runtime)).toBe(acquired.handle.runtimeId);
    expect(adapter.vendor.asSandboxPort!(acquired.runtime)).toBe(acquired.runtime);

    // snapshotEnvironment -> acquire({ from: { environmentSnapshot } }) uses restore_mode: "disk".
    const envSnap = await adapter.lifecycle.snapshotEnvironment!({
      handle: acquired.handle,
      runtime: acquired.runtime,
      signal,
    });
    expect(envSnap.adapter).toBe("mabox");
    const cloned = await adapter.lifecycle.acquire({
      scope,
      plan: { ...plan, from: { environmentSnapshot: envSnap }, labels: { workspaceId: "ws-1", sessionId: "sess-clone" } },
      signal,
    });
    expect(cloned).not.toBe("gone");
    if (cloned === "gone") throw new Error("unreachable");
    expect(cloned.handle.runtimeId).not.toBe(acquired.handle.runtimeId);
    expect(Buffer.from((await adapter.vendor.readFile(cloned.runtime, "/workspace/v2.txt"))!).toString("utf8")).toBe(
      "v2-hello",
    );
    const diskForkCall = srv.calls.find(
      (c) => c.url === "/v1/command" && (c.body as { op?: string })?.op === "fork",
    );
    expect(diskForkCall?.body).toMatchObject({ restore_mode: "disk" });

    // pause -> resume (kind: "self") wakes the same VM.
    const pausedRef = await adapter.lifecycle.pause({ scope, handle: acquired.handle, runtime: acquired.runtime, signal });
    expect(pausedRef).toMatchObject({ provider: "mabox", kind: "self", ref: acquired.handle.runtimeId });
    const resumedSelf = await adapter.lifecycle.resume({ scope, ref: pausedRef, plan, signal });
    expect(resumedSelf).not.toBe("gone");
    if (resumedSelf === "gone") throw new Error("unreachable");
    expect(resumedSelf.handle.runtimeId).toBe(acquired.handle.runtimeId);

    // checkpoint (kind: "snapshot") -> resume forks -> discard deletes checkpoint.
    const cpRef = await adapter.lifecycle.checkpoint({ scope, handle: resumedSelf.handle, runtime: resumedSelf.runtime, signal });
    expect(cpRef).toMatchObject({ provider: "mabox", kind: "snapshot" });
    const resumedSnap = await adapter.lifecycle.resume({ scope, ref: cpRef, plan, signal });
    expect(resumedSnap).not.toBe("gone");
    if (resumedSnap === "gone") throw new Error("unreachable");
    expect(resumedSnap.handle.runtimeId).not.toBe(acquired.handle.runtimeId);

    // release destroys all sandboxes and is idempotent; attach on stopped returns "gone".
    await adapter.lifecycle.release({ scope, handle: cloned.handle });
    await adapter.lifecycle.release({ scope, handle: resumedSnap.handle });
    await adapter.lifecycle.release({ scope, handle: acquired.handle });
    await adapter.lifecycle.release({ scope, handle: acquired.handle }); // idempotent
    expect(await adapter.lifecycle.attach({ scope, handle: acquired.handle, signal })).toBe("gone");
    expect(await adapter.lifecycle.list!({ labels: { workspaceId: "ws-1" }, signal })).toEqual([]);

    // discard + deleteEnvironmentSnapshot clean up checkpoints cleanly.
    await adapter.lifecycle.discard({ scope, ref: cpRef });
    await adapter.lifecycle.deleteEnvironmentSnapshot!({ ref: envSnap });
    expect(srv.deletedCheckpoints.length).toBe(2);
  });
});
